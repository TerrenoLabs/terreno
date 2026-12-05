import {describe, expect, it} from "bun:test";
import {mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {MockImageModelV3, MockLanguageModelV3} from "ai/test";

import {
  createGoogleModels,
  DEFAULT_GRAPHIC_DIRECTOR_MODEL,
  DEFAULT_GRAPHIC_IMAGE_MODEL,
  defaultGraphicOutDir,
  type GraphicCritique,
  type GraphicFiles,
  type GraphicLogger,
  generateGraphic,
  parseGraphicArgs,
  resolveGraphicEnv,
  runGraphicCli,
} from "./generateGraphic";

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

interface ImageCall {
  hasInputImage: boolean;
  prompt: string;
}

const createFakeImageModel = (): {
  aspects: (string | undefined)[];
  calls: ImageCall[];
  model: MockImageModelV3;
} => {
  const calls: ImageCall[] = [];
  const aspects: (string | undefined)[] = [];
  const model = new MockImageModelV3({
    doGenerate: async ({aspectRatio, files, prompt}) => {
      calls.push({hasInputImage: Boolean(files && files.length > 0), prompt: prompt ?? ""});
      aspects.push(aspectRatio);
      return {
        images: [PNG_BYTES],
        response: {headers: {}, modelId: DEFAULT_GRAPHIC_IMAGE_MODEL, timestamp: new Date()},
        warnings: [],
      };
    },
    modelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
  });
  return {aspects, calls, model};
};

/** A director that writes one prompt, then returns the given critiques in order. */
const createFakeDirector = ({
  critiques,
  prompt = "A detailed prompt",
}: {
  critiques: GraphicCritique[];
  prompt?: string;
}): {calls: number; model: MockLanguageModelV3} => {
  const state = {calls: 0, critiqueIndex: 0};
  const model = new MockLanguageModelV3({
    doGenerate: async ({responseFormat}) => {
      state.calls += 1;
      const isCritique = responseFormat?.type === "json";
      const text = isCritique
        ? JSON.stringify(critiques[Math.min(state.critiqueIndex++, critiques.length - 1)])
        : prompt;
      return {
        content: [{text, type: "text"}],
        finishReason: {raw: "stop", unified: "stop"},
        usage: {
          inputTokens: {cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1},
          outputTokens: {reasoning: 0, text: 1, total: 1},
        },
        warnings: [],
      };
    },
    modelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
  });
  return {
    get calls(): number {
      return state.calls;
    },
    model,
  };
};

const createFakeFiles = (
  existing: Record<string, Uint8Array> = {}
): {files: GraphicFiles; written: Record<string, Uint8Array | string>} => {
  const written: Record<string, Uint8Array | string> = {};
  return {
    files: {
      read: async (filePath) => {
        const data = existing[filePath];
        if (!data) {
          throw new Error(`No such file: ${filePath}`);
        }
        return data;
      },
      write: async (filePath, data) => {
        written[filePath] = data;
      },
    },
    written,
  };
};

const silentLogger = (): GraphicLogger & {errors: string[]; infos: string[]} => {
  const errors: string[] = [];
  const infos: string[] = [];
  return {
    error: (message) => errors.push(message),
    errors,
    info: (message) => infos.push(message),
    infos,
  };
};

const notDone = (nextEdit: string): GraphicCritique => ({
  done: false,
  issues: ["Text is misspelled"],
  nextEdit,
  score: 5,
});
const done: GraphicCritique = {done: true, issues: [], nextEdit: "", score: 9};

describe("parseGraphicArgs", () => {
  it("applies defaults when only a brief is given", () => {
    expect(parseGraphicArgs({argv: ["--brief", "App icon"]})).toEqual({
      aspect: undefined,
      brief: "App icon",
      feedback: undefined,
      from: undefined,
      out: undefined,
      rounds: 2,
    });
  });

  it("requires a brief", () => {
    expect(() => parseGraphicArgs({argv: []})).toThrow("--brief");
  });

  it("rejects unknown flags and missing values", () => {
    expect(() => parseGraphicArgs({argv: ["--brief", "x", "--colour", "red"]})).toThrow(
      "Unknown argument"
    );
    expect(() => parseGraphicArgs({argv: ["--brief"]})).toThrow("Missing value");
  });

  it("rejects out-of-range rounds and malformed aspect ratios", () => {
    expect(() => parseGraphicArgs({argv: ["--brief", "x", "--rounds", "0"]})).toThrow("--rounds");
    expect(() => parseGraphicArgs({argv: ["--brief", "x", "--rounds", "7"]})).toThrow("--rounds");
    expect(() => parseGraphicArgs({argv: ["--brief", "x", "--aspect", "wide"]})).toThrow(
      "--aspect"
    );
  });

  it("requires --from when --feedback is given", () => {
    expect(() => parseGraphicArgs({argv: ["--brief", "x", "--feedback", "bigger"]})).toThrow(
      "--from"
    );
  });
});

describe("resolveGraphicEnv", () => {
  it("defaults to Gemini 4 Neon and Nano Banana 2.1", () => {
    expect(resolveGraphicEnv({env: {GEMINI_API_KEY: "key"}})).toEqual({
      apiKey: "key",
      directorModelId: "gemini-4-neon",
      imageModelId: "gemini-nano-banana-2.1",
    });
  });

  it("lets the environment pick Argon and another image model", () => {
    const config = resolveGraphicEnv({
      env: {
        GEMINI_API_KEY: "key",
        GRAPHIC_DIRECTOR_MODEL: "gemini-4-argon",
        GRAPHIC_IMAGE_MODEL: "gemini-3-pro-image",
      },
    });
    expect(config.directorModelId).toBe("gemini-4-argon");
    expect(config.imageModelId).toBe("gemini-3-pro-image");
  });

  it("fails without GEMINI_API_KEY", () => {
    expect(() => resolveGraphicEnv({env: {}})).toThrow("GEMINI_API_KEY");
  });
});

describe("generateGraphic", () => {
  it("draws from the director's prompt, then edits the last image with each critique", async () => {
    const image = createFakeImageModel();
    const director = createFakeDirector({
      critiques: [notDone("Fix the spelling of Terreno"), done],
      prompt: "A teal mountain logo reading Terreno",
    });
    const {files, written} = createFakeFiles();

    const result = await generateGraphic({
      args: {aspect: "1:1", brief: "Logo", rounds: 3},
      director: director.model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.calls).toEqual([
      {hasInputImage: false, prompt: "A teal mountain logo reading Terreno"},
      {hasInputImage: true, prompt: "Fix the spelling of Terreno"},
    ]);
    expect(result.rounds.map((round) => round.file)).toEqual([
      "out/round-1.png",
      "out/round-2.png",
    ]);
    expect(result.rounds[1].critique.done).toBe(true);
    expect(Object.keys(written).sort()).toEqual([
      "out/graphic.json",
      "out/round-1.png",
      "out/round-2.png",
    ]);
    const log = JSON.parse(written["out/graphic.json"] as string);
    expect(log.directorModelId).toBe("gemini-4-neon");
    expect(log.imageModelId).toBe("gemini-nano-banana-2.1");
  });

  it("stops at the round budget even when the director wants more", async () => {
    const image = createFakeImageModel();
    const director = createFakeDirector({critiques: [notDone("Again")]});
    const {files} = createFakeFiles();

    const result = await generateGraphic({
      args: {aspect: "16:9", brief: "Banner", rounds: 2},
      director: director.model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.calls).toHaveLength(2);
    expect(result.rounds).toHaveLength(2);
  });

  it("applies human feedback to a starting image without asking the director first", async () => {
    const image = createFakeImageModel();
    const director = createFakeDirector({critiques: [done]});
    const {files} = createFakeFiles({"start.png": PNG_BYTES});

    await generateGraphic({
      args: {
        aspect: "1:1",
        brief: "Icon",
        feedback: "Make the sky purple",
        from: "start.png",
        rounds: 2,
      },
      director: director.model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.calls).toEqual([{hasInputImage: true, prompt: "Make the sky purple"}]);
    // One call: the critique of the edited image. No prompt writing, no starting critique.
    expect(director.calls).toBe(1);
  });

  it("applies the director's edit to a starting image when there is no feedback", async () => {
    const image = createFakeImageModel();
    const fixSky: GraphicCritique = {
      done: false,
      issues: ["Sky is grey"],
      nextEdit: "Make the sky blue",
      score: 5,
    };
    const director = createFakeDirector({critiques: [fixSky, done]});
    const {files} = createFakeFiles({"start.png": PNG_BYTES});

    await generateGraphic({
      args: {aspect: "1:1", brief: "Icon", from: "start.png", rounds: 2},
      director: director.model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.calls).toEqual([{hasInputImage: true, prompt: "Make the sky blue"}]);
    // The starting critique, then the critique of the edited image.
    expect(director.calls).toBe(2);
  });

  it("skips the edit when the director calls the starting image done", async () => {
    const image = createFakeImageModel();
    const doneWithEdit: GraphicCritique = {...done, nextEdit: "Maybe add a sun"};
    const director = createFakeDirector({critiques: [doneWithEdit]});
    const {files} = createFakeFiles({"start.png": PNG_BYTES});

    const result = await generateGraphic({
      args: {aspect: "1:1", brief: "Icon", from: "start.png", rounds: 2},
      director: director.model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.calls).toHaveLength(0);
    expect(result.rounds).toHaveLength(0);
  });

  it("keeps the starting image's ratio on an edit unless --aspect is given", async () => {
    const run = async (aspect?: "16:9"): Promise<(string | undefined)[]> => {
      const image = createFakeImageModel();
      const {files, written} = createFakeFiles({"start.png": PNG_BYTES});
      await generateGraphic({
        args: {aspect, brief: "Banner", feedback: "Bolder", from: "start.png", rounds: 2},
        director: createFakeDirector({critiques: [{...done, done: false, nextEdit: "More"}, done]})
          .model,
        directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
        files,
        imageModel: image.model,
        imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
        logger: silentLogger(),
        outDir: "out",
      });
      const log = JSON.parse(written["out/graphic.json"] as string) as {aspect?: string};
      return [...image.aspects, log.aspect];
    };

    expect(await run()).toEqual([undefined, undefined, undefined]);
    expect(await run("16:9")).toEqual(["16:9", "16:9", "16:9"]);
  });

  it("draws a new graphic square when no --aspect is given", async () => {
    const image = createFakeImageModel();
    const {files} = createFakeFiles();
    const result = await generateGraphic({
      args: {brief: "Icon", rounds: 1},
      director: createFakeDirector({critiques: [done]}).model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.aspects).toEqual(["1:1"]);
    expect(result.aspect).toBe("1:1");
  });

  it("does nothing when the director has no edit for the starting image", async () => {
    const image = createFakeImageModel();
    const director = createFakeDirector({critiques: [done]});
    const {files, written} = createFakeFiles({"start.png": PNG_BYTES});

    const result = await generateGraphic({
      args: {aspect: "1:1", brief: "Icon", from: "start.png", rounds: 2},
      director: director.model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      files,
      imageModel: image.model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir: "out",
    });

    expect(image.calls).toHaveLength(0);
    expect(result.rounds).toHaveLength(0);
    expect(Object.keys(written)).toEqual(["out/graphic.json"]);
  });
});

describe("runGraphicCli", () => {
  it("returns 0 after a run with injected models", async () => {
    const logger = silentLogger();
    const {files} = createFakeFiles();
    const code = await runGraphicCli({
      argv: ["--brief", "Splash", "--rounds", "1", "--out", "out"],
      director: createFakeDirector({critiques: [done]}).model,
      env: {GEMINI_API_KEY: "key"},
      files,
      imageModel: createFakeImageModel().model,
      logger,
    });
    expect(code).toBe(0);
    expect(logger.infos.some((line) => line.includes("out/round-1.png"))).toBe(true);
  });

  it("returns 1 and logs why when the key is missing", async () => {
    const logger = silentLogger();
    const code = await runGraphicCli({argv: ["--brief", "Splash"], env: {}, logger});
    expect(code).toBe(1);
    expect(logger.errors[0]).toContain("GEMINI_API_KEY");
  });
});

describe("defaultGraphicOutDir", () => {
  it("slugs the brief under .graphics with a timestamp", () => {
    expect(defaultGraphicOutDir({brief: "App Icon: Teal!"})).toMatch(
      /^\.graphics\/app-icon-teal-\d{8}-\d{6}$/
    );
  });

  it("falls back to 'graphic' when the brief has no letters or digits", () => {
    expect(defaultGraphicOutDir({brief: "!!!"})).toMatch(/^\.graphics\/graphic-\d{8}-\d{6}$/);
  });
});

describe("createGoogleModels", () => {
  it("builds the director and image models from the configured ids", async () => {
    const {director, imageModel} = await createGoogleModels({
      config: {
        apiKey: "key",
        directorModelId: "gemini-4-argon",
        imageModelId: "gemini-nano-banana-2.1",
      },
    });
    expect((director as {modelId: string}).modelId).toBe("gemini-4-argon");
    expect((imageModel as {modelId: string}).modelId).toBe("gemini-nano-banana-2.1");
  });
});

describe("generateGraphic on disk", () => {
  it("reads a JPEG starting image and writes rounds and the log to a new directory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "graphic-test-"));
    const from = path.join(dir, "start.jpeg");
    await writeFile(from, PNG_BYTES);
    const outDir = path.join(dir, "nested", "out");

    const result = await generateGraphic({
      args: {aspect: "1:1", brief: "Icon", feedback: "Bolder", from, rounds: 1},
      director: createFakeDirector({critiques: [done]}).model,
      directorModelId: DEFAULT_GRAPHIC_DIRECTOR_MODEL,
      imageModel: createFakeImageModel().model,
      imageModelId: DEFAULT_GRAPHIC_IMAGE_MODEL,
      logger: silentLogger(),
      outDir,
    });

    expect(new Uint8Array(await readFile(result.rounds[0].file))).toEqual(PNG_BYTES);
    const log = JSON.parse(await readFile(path.join(outDir, "graphic.json"), "utf8"));
    expect(log.rounds).toHaveLength(1);
  });
});
