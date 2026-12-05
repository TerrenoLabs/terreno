/**
 * Generate a graphic and iterate on it: `bun run graphic --brief "..." [options]`.
 *
 * A director model (Gemini 4 Neon by default) turns the brief into a detailed image prompt, Nano
 * Banana 2.1 draws it, and the director critiques each image against the brief. While the critique
 * is not done and rounds remain, Nano Banana edits the last image with the critique's next edit.
 * Every round's image and a `graphic.json` log (prompts, edits, critiques) are written to the
 * output directory, so a person or an agent can look at the images and continue with `--from`.
 *
 * Options:
 * - `--brief <text>` (required): what the graphic is for and what it must show.
 * - `--from <path>`: start from an existing image instead of drawing a new one.
 * - `--feedback <text>`: the first edit to apply to `--from` (skips the director's first critique).
 * - `--rounds <n>`: most images to produce, 1 to 6, default 2.
 * - `--aspect <w:h>`: aspect ratio such as `1:1` or `16:9`. A new draw defaults to `1:1`; an edit of
 *   `--from` keeps the starting image's ratio unless `--aspect` is given.
 * - `--out <dir>`: output directory, default `.graphics/<brief slug>-<timestamp>`.
 *
 * Environment (checked before anything runs):
 * - `GEMINI_API_KEY` (required): Gemini Developer API key.
 * - `GRAPHIC_IMAGE_MODEL` (optional): image model, default `gemini-nano-banana-2.1`.
 * - `GRAPHIC_DIRECTOR_MODEL` (optional): prompt-writing and critique model, default
 *   `gemini-4-neon`. Set `gemini-4-argon` to use Argon (Google routes it to Carbon from
 *   2026-12-15).
 */
import {mkdir} from "node:fs/promises";
import path from "node:path";
import {APIError, logger} from "@terreno/api";
import {generateImage, generateText, type ImageModel, type LanguageModel, Output} from "ai";
import {DateTime} from "luxon";
import {z} from "zod";

export const DEFAULT_GRAPHIC_IMAGE_MODEL = "gemini-nano-banana-2.1";
export const DEFAULT_GRAPHIC_DIRECTOR_MODEL = "gemini-4-neon";
const DEFAULT_ROUNDS = 2;
const MAX_ROUNDS = 6;
const DEFAULT_ASPECT = "1:1";

export interface GraphicLogger {
  error: (message: string) => void;
  info: (message: string) => void;
}

export interface GraphicArgs {
  /** Unset: `1:1` for a new draw, the starting image's own ratio for a `--from` edit. */
  aspect?: `${number}:${number}`;
  brief: string;
  feedback?: string;
  from?: string;
  out?: string;
  rounds: number;
}

export interface GraphicConfig {
  apiKey: string;
  directorModelId: string;
  imageModelId: string;
}

export const critiqueSchema = z.object({
  done: z.boolean().describe("True when the image meets the brief and needs no further edit"),
  issues: z.array(z.string()).describe("Concrete problems, most important first"),
  nextEdit: z
    .string()
    .describe("One edit instruction for the image model; empty when done is true"),
  score: z.number().min(1).max(10).describe("How well the image meets the brief, 1 to 10"),
});

export type GraphicCritique = z.infer<typeof critiqueSchema>;

export interface GraphicRound {
  critique: GraphicCritique;
  file: string;
  instruction: string;
  round: number;
}

export interface GraphicResult {
  /** The ratio sent to the image model; unset when an edit kept the starting image's ratio. */
  aspect?: `${number}:${number}`;
  brief: string;
  directorModelId: string;
  imageModelId: string;
  outDir: string;
  rounds: GraphicRound[];
}

/** File writer and reader, injectable so tests never touch the disk. */
export interface GraphicFiles {
  read: (filePath: string) => Promise<Uint8Array>;
  write: (filePath: string, data: Uint8Array | string) => Promise<void>;
}

const bunFiles: GraphicFiles = {
  read: async (filePath) => new Uint8Array(await Bun.file(filePath).arrayBuffer()),
  write: async (filePath, data) => {
    await mkdir(path.dirname(filePath), {recursive: true});
    await Bun.write(filePath, data);
  },
};

const VALUE_FLAGS = ["--brief", "--from", "--feedback", "--rounds", "--aspect", "--out"];

/** Parse the CLI flags, rejecting unknown ones so a typo cannot silently change the run. */
export const parseGraphicArgs = ({argv}: {argv: string[]}): GraphicArgs => {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!VALUE_FLAGS.includes(flag)) {
      throw new APIError({status: 400, title: `Unknown argument for graphic: ${flag}`});
    }
    if (value === undefined || value.startsWith("--")) {
      throw new APIError({status: 400, title: `Missing value for ${flag}`});
    }
    values[flag] = value;
    i += 1;
  }

  const brief = values["--brief"]?.trim();
  if (!brief) {
    throw new APIError({status: 400, title: "graphic needs --brief <what the graphic is for>"});
  }
  if (values["--feedback"] && !values["--from"]) {
    throw new APIError({status: 400, title: "--feedback edits an image: pass --from <path> too"});
  }

  const rounds = values["--rounds"] ? Number(values["--rounds"]) : DEFAULT_ROUNDS;
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) {
    throw new APIError({status: 400, title: `--rounds must be 1 to ${MAX_ROUNDS}`});
  }

  const aspect = values["--aspect"];
  if (aspect !== undefined && !/^\d+:\d+$/.test(aspect)) {
    throw new APIError({status: 400, title: "--aspect must look like 1:1 or 16:9"});
  }

  return {
    aspect: aspect as `${number}:${number}` | undefined,
    brief,
    feedback: values["--feedback"]?.trim() || undefined,
    from: values["--from"],
    out: values["--out"],
    rounds,
  };
};

/** Read the configuration from `env`, failing early when the API key is missing. */
export const resolveGraphicEnv = ({
  env,
}: {
  env: Record<string, string | undefined>;
}): GraphicConfig => {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new APIError({
      status: 400,
      title: "Missing required environment variable for graphic: GEMINI_API_KEY",
    });
  }
  return {
    apiKey,
    directorModelId: env.GRAPHIC_DIRECTOR_MODEL?.trim() || DEFAULT_GRAPHIC_DIRECTOR_MODEL,
    imageModelId: env.GRAPHIC_IMAGE_MODEL?.trim() || DEFAULT_GRAPHIC_IMAGE_MODEL,
  };
};

/** Default output directory: `.graphics/<brief slug>-<timestamp>`. */
export const defaultGraphicOutDir = ({brief}: {brief: string}): string => {
  const slug = brief
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return path.join(
    ".graphics",
    `${slug || "graphic"}-${DateTime.now().toFormat("yyyyLLdd-HHmmss")}`
  );
};

const WRITE_PROMPT_SYSTEM =
  "You are an art director. Turn the brief into one detailed prompt for an image model: subject, " +
  "composition, style, palette, lighting, and any exact text to render. Reply with the prompt only.";

const CRITIQUE_SYSTEM =
  "You are an art director reviewing a generated graphic against its brief. Judge legibility, " +
  "composition, style, and any rendered text letter by letter. Set done only when nothing important " +
  "is wrong. nextEdit is one specific instruction an image model can apply to this image.";

const writeImagePrompt = async ({
  brief,
  director,
}: {
  brief: string;
  director: LanguageModel;
}): Promise<string> => {
  const {text} = await generateText({model: director, prompt: brief, system: WRITE_PROMPT_SYSTEM});
  return text.trim() || brief;
};

const critiqueImage = async ({
  brief,
  director,
  image,
  mediaType,
}: {
  brief: string;
  director: LanguageModel;
  image: Uint8Array;
  mediaType: string;
}): Promise<GraphicCritique> => {
  const {output} = await generateText({
    messages: [
      {
        content: [
          {text: `Brief: ${brief}`, type: "text"},
          {data: image, mediaType, type: "file"},
        ],
        role: "user",
      },
    ],
    model: director,
    output: Output.object({schema: critiqueSchema}),
    system: CRITIQUE_SYSTEM,
  });
  return output;
};

const EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const mediaTypeForPath = (filePath: string): string => {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  const match = Object.entries(EXTENSION_BY_MEDIA_TYPE).find(
    ([, ext]) => ext === extension || (ext === "jpg" && extension === "jpeg")
  );
  return match?.[0] ?? "image/png";
};

/**
 * Draw (or load) an image, then critique and edit it until the director says it is done or the
 * round budget is spent. Writes each image and `graphic.json` to `outDir`.
 */
export const generateGraphic = async ({
  args,
  director,
  directorModelId,
  files = bunFiles,
  imageModel,
  imageModelId,
  logger: log = logger,
  outDir,
}: {
  args: GraphicArgs;
  director: LanguageModel;
  directorModelId: string;
  files?: GraphicFiles;
  imageModel: ImageModel;
  imageModelId: string;
  logger?: GraphicLogger;
  outDir: string;
}): Promise<GraphicResult> => {
  // Sending a ratio on an edit makes Gemini redraw at that ratio, so a --from edit sends none
  // unless asked, and keeps the starting image's shape.
  const aspectRatio = args.aspect ?? (args.from ? undefined : DEFAULT_ASPECT);
  const result: GraphicResult = {
    ...(aspectRatio ? {aspect: aspectRatio} : {}),
    brief: args.brief,
    directorModelId,
    imageModelId,
    outDir,
    rounds: [],
  };

  // A starting image the director calls done needs no edit, whatever nextEdit says.
  const directorEditFor = async (input: Parameters<typeof critiqueImage>[0]): Promise<string> => {
    const critique = await critiqueImage(input);
    return critique.done ? "" : critique.nextEdit.trim();
  };

  let current: {image: Uint8Array; mediaType: string} | undefined;
  let instruction: string;
  if (args.from) {
    current = {image: await files.read(args.from), mediaType: mediaTypeForPath(args.from)};
    instruction =
      args.feedback ?? (await directorEditFor({brief: args.brief, director, ...current}));
    if (!instruction) {
      log.info("[Graphic] The director has no edit for the starting image; nothing to do.");
      await files.write(path.join(outDir, "graphic.json"), JSON.stringify(result, null, 2));
      return result;
    }
  } else {
    instruction = await writeImagePrompt({brief: args.brief, director});
  }

  for (let round = 1; round <= args.rounds; round += 1) {
    const {image} = await generateImage({
      ...(aspectRatio ? {aspectRatio} : {}),
      model: imageModel,
      prompt: current ? {images: [current.image], text: instruction} : instruction,
    });
    const mediaType = image.mediaType || "image/png";
    const file = path.join(outDir, `round-${round}.${EXTENSION_BY_MEDIA_TYPE[mediaType] ?? "png"}`);
    await files.write(file, image.uint8Array);
    current = {image: image.uint8Array, mediaType};

    const critique = await critiqueImage({brief: args.brief, director, ...current});
    result.rounds.push({critique, file, instruction, round});
    log.info(
      `[Graphic] Round ${round}: ${file} scored ${critique.score}/10` +
        (critique.issues.length > 0 ? `; issues: ${critique.issues.join("; ")}` : "")
    );

    if (critique.done || !critique.nextEdit.trim()) {
      break;
    }
    instruction = critique.nextEdit.trim();
  }

  await files.write(path.join(outDir, "graphic.json"), JSON.stringify(result, null, 2));
  return result;
};

/** The subset of @ai-sdk/google this script uses. */
interface GoogleProvider {
  (modelId: string): LanguageModel;
  image: (modelId: string) => ImageModel;
}

/** Build the director and image models on the Gemini Developer API. */
export const createGoogleModels = async ({
  config,
}: {
  config: GraphicConfig;
}): Promise<{director: LanguageModel; imageModel: ImageModel}> => {
  const {createGoogleGenerativeAI} = await import("@ai-sdk/google");
  const google = createGoogleGenerativeAI({apiKey: config.apiKey}) as unknown as GoogleProvider;
  return {director: google(config.directorModelId), imageModel: google.image(config.imageModelId)};
};

export interface GraphicCliOptions {
  argv: string[];
  director?: LanguageModel;
  env: Record<string, string | undefined>;
  files?: GraphicFiles;
  imageModel?: ImageModel;
  logger?: GraphicLogger;
}

/** The `graphic` command: returns the process exit code, logging why when it is 1. */
export const runGraphicCli = async ({
  argv,
  director,
  env,
  files,
  imageModel,
  logger: log = logger,
}: GraphicCliOptions): Promise<number> => {
  try {
    const args = parseGraphicArgs({argv});
    const config = resolveGraphicEnv({env});
    const models =
      director && imageModel ? {director, imageModel} : await createGoogleModels({config});
    const outDir = args.out ?? defaultGraphicOutDir({brief: args.brief});
    log.info(
      `[Graphic] director ${config.directorModelId}, image ${config.imageModelId}, ` +
        `up to ${args.rounds} round(s), writing to ${outDir}`
    );
    const result = await generateGraphic({
      args,
      director: models.director,
      directorModelId: config.directorModelId,
      files,
      imageModel: models.imageModel,
      imageModelId: config.imageModelId,
      logger: log,
      outDir,
    });
    const last = result.rounds.at(-1);
    if (last) {
      log.info(
        `[Graphic] Latest: ${last.file} (${last.critique.score}/10, ` +
          `${last.critique.done ? "done" : `next edit: ${last.critique.nextEdit}`})`
      );
    }
    return 0;
  } catch (error: unknown) {
    log.error(`[Graphic] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
};

if (import.meta.main) {
  process.exit(await runGraphicCli({argv: process.argv.slice(2), env: process.env}));
}
