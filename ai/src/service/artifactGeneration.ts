import {APIError, isAPIError, logger, z} from "@terreno/api";
import {svgMarkupIssues} from "@terreno/blocks";
import {generateText, type LanguageModel} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {
  ARTIFACT_NAME_COLLATION,
  ARTIFACT_NAME_MAX_LENGTH,
  ARTIFACT_NAME_TAKEN,
  Artifact,
  artifactScopeKey,
} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import type {ArtifactsOptions, ImageGenerationOptions} from "../types";
import {
  ARTIFACT_FORMATS,
  ARTIFACT_KINDS,
  type ArtifactDocument,
  type ArtifactFormat,
  type ArtifactKind,
  type ArtifactTemplateVariable,
  type ArtifactVersionDocument,
} from "../types/artifacts";
import {type ArtifactAccessUser, hasArtifactRole, resolveArtifactRole} from "./artifactAccess";
import {
  DEFAULT_MAX_REFERENCES,
  type ResolvedCharacter,
  resolveCharacters,
} from "./artifactCharacters";
import type {FileStorageService} from "./fileStorage";
import {
  generateImageFiles,
  IMAGE_OUTPUT_PROVIDER_OPTIONS,
  type ReferenceImage,
} from "./generateImageTool";
import {extractSvg, normalizeModelSvg, toStandaloneSvg} from "./normalizeModelSvg";
import {
  ARTIFACT_SVG_FALLBACK_SYSTEM_PROMPT,
  ARTIFACT_SVG_OUTPUT_INSTRUCTION,
  ARTIFACT_TEMPLATE_INSTRUCTION,
  artifactCharacterPrompt,
  artifactSvgRevisePrompt,
} from "./prompts";
import {
  declareUsedVariables,
  parseSvgTemplate,
  renderSvgTemplate,
  TemplateError,
  templateMarkupIssues,
} from "./svgTemplates";

const MAX_PROMPT_LENGTH = 4000;
/** Template SVG a caller may send; the blocks allow-list caps rendered output separately. */
const MAX_SVG_LENGTH = 100_000;
/** One template value; image values are data URLs, so this is generous. */
const MAX_VALUE_LENGTH = 1_000_000;
const MAX_CHARACTERS = 20;

const templateValuesSchema = z
  .record(z.string(), z.string().max(MAX_VALUE_LENGTH))
  .describe(
    "Values by variable name: text, hex colors, PNG/JPEG/WebP data URLs for image slots, and " +
      "character names (never image data) for character slots"
  );

/** Body of `POST /gpt/artifacts/generate`; the chat tools derive their inputs from it. */
export const generateArtifactBodySchema = z
  .object({
    appearance: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional()
      .describe("character only (required): what the character looks like"),
    characters: z
      .array(z.string().trim().min(1).max(ARTIFACT_NAME_MAX_LENGTH))
      .max(MAX_CHARACTERS)
      .optional()
      .describe("image and design: character names whose reference images and appearance to add"),
    description: z.string().trim().max(2000).optional().describe("What the artifact is for"),
    format: z
      .enum(ARTIFACT_FORMATS)
      .optional()
      .describe("design only: png (default) or svg; templates are always SVG"),
    kind: z
      .enum(ARTIFACT_KINDS)
      .describe("image (PNG), design (PNG or SVG), template (SVG with variables), or character"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(ARTIFACT_NAME_MAX_LENGTH)
      .describe("Unique per workspace (or personal library) and kind, ignoring case"),
    prompt: z
      .string()
      .min(1)
      .max(MAX_PROMPT_LENGTH)
      .optional()
      .describe("What the artifact should show; required unless svg or templateId is given"),
    svg: z
      .string()
      .min(1)
      .max(MAX_SVG_LENGTH)
      .optional()
      .describe("template only: the template SVG to store instead of drawing one"),
    templateId: z
      .string()
      .regex(/^[a-f0-9]{24}$/i)
      .optional()
      .describe("design only: render this template with values instead of drawing"),
    values: templateValuesSchema.optional(),
  })
  .strict();

/** Body of `POST /gpt/artifacts/:id/render`. */
export const renderTemplateBodySchema = z
  .object({
    description: z.string().trim().max(2000).optional().describe("What the design is for"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(ARTIFACT_NAME_MAX_LENGTH)
      .describe("Name of the new design; unique per workspace and kind, ignoring case"),
    values: templateValuesSchema.optional(),
  })
  .strict();

/** Body of `POST /gpt/artifacts/:id/revise`. */
export const reviseArtifactBodySchema = z
  .object({
    appearance: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        "character only: the whole appearance text after the change; it replaces the saved text " +
          "and guides the new picture. Omit to keep the saved text."
      ),
    prompt: z
      .string()
      .min(1)
      .max(MAX_PROMPT_LENGTH)
      .describe("How to change the current version; its image or SVG goes to the model with it"),
  })
  .strict();

const DEFAULT_MAX_GENERATIONS_PER_HOUR = 60;

const SVG_MIME_TYPE = "image/svg+xml";

/** `aiModel` of versions made without a model call. */
const NO_MODEL = {provided: "provided-svg", render: "template-render"} as const;

/** Stored as the prompt of a template whose SVG the caller gave. */
const PROVIDED_SVG_PROMPT = "SVG template provided by the caller";

/** Longest piece of a caller's value echoed in an error title. */
const MAX_ECHOED_VALUE_LENGTH = 60;

const ARTIFACT_ERRORS = {
  appearanceOnlyForCharacters: "appearance is only for characters",
  appearanceRequired: "A character needs an appearance",
  charactersNotForKind: "Characters can only be added to images and designs",
  formatOnlyForDesigns: "format is only for designs",
  generationFailed: "Image generation failed",
  limitReached: "Generation limit reached, try again later",
  noImage: "The image model returned no image",
  noSvg: "The image model returned no SVG",
  noTemplateVariables: "The template has nothing to fill in",
  notATemplate: "Only templates can be rendered",
  notConfigured: "Image generation is not configured",
  promptRequired: "A prompt is required",
  renderFailed: "The template could not be rendered",
  storeFailed: "Could not store the artifact",
  svgNotAllowed: "The model returned SVG that isn't allowed",
  svgOnlyForTemplates: "svg is only for templates",
  templateHasNoSvg: "The template has no SVG",
  templateIdOnlyForDesigns: "templateId is only for designs",
  templateNotAllowed: "Template SVG is not allowed",
  templateNotFound: "Template not found",
  unknownCharacter: (name: string): string => `Unknown character: ${truncate(name)}`,
  versionConflict: "Another revision is in progress, try again",
};

/** Attempts to claim the next version number before giving up with 409. */
const MAX_VERSION_CLAIM_ATTEMPTS = 5;

type ArtifactStorage = Pick<FileStorageService, "delete" | "download" | "storeObject">;

/** What a version holds: raster bytes, or SVG markup (stored as bytes and as text). */
interface VersionContent {
  bytes: Buffer;
  mimeType: string;
  svg?: string;
}

/** A model-made version: its content, the model that made it, and how many paid calls it took. */
interface DrawnContent {
  aiModel: string;
  content: VersionContent;
  modelCalls: number;
}

export interface GenerateArtifactInput {
  appearance?: string;
  characters?: string[];
  description?: string;
  format?: ArtifactFormat;
  kind: ArtifactKind;
  name: string;
  prompt?: string;
  svg?: string;
  templateId?: string;
  values?: Record<string, string>;
}

export interface RenderTemplateInput {
  description?: string;
  name: string;
  values?: Record<string, string>;
}

interface CallerContext {
  organizationId: mongoose.Types.ObjectId | null;
  user: ArtifactAccessUser | undefined;
  userId: mongoose.Types.ObjectId;
}

const truncate = (value: string): string =>
  value.length > MAX_ECHOED_VALUE_LENGTH ? `${value.slice(0, MAX_ECHOED_VALUE_LENGTH)}...` : value;

const isDuplicateKeyError = (error: unknown): boolean =>
  (error as {code?: number} | undefined)?.code === 11000;

const extensionFor = (mimeType: string): string => {
  if (mimeType === SVG_MIME_TYPE) {
    return "svg";
  }
  return mimeType.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
};

const modelIdOf = (model: LanguageModel): string =>
  typeof model === "string" ? model : model.modelId;

const svgContent = (svg: string): VersionContent => {
  const standalone = toStandaloneSvg(svg);
  return {bytes: Buffer.from(standalone, "utf8"), mimeType: SVG_MIME_TYPE, svg: standalone};
};

/** The access user for character and template lookups, built from the caller's id. */
const accessUser = ({
  user,
  userId,
}: Pick<CallerContext, "user" | "userId">): ArtifactAccessUser & {
  _id: mongoose.Types.ObjectId;
} => ({_id: userId, admin: user?.admin});

/**
 * Throws 429 when the user's paid model calls in the last hour plus `pendingCalls` would pass
 * `max`. Versions record their calls in `modelCalls`; renders and provided SVG record 0.
 */
const assertUnderHourlyCap = async ({
  max,
  pendingCalls = 1,
  userId,
}: {
  max: number;
  pendingCalls?: number;
  userId: mongoose.Types.ObjectId;
}): Promise<void> => {
  const since = DateTime.now().minus({hours: 1}).toJSDate();
  const [result] = await ArtifactVersion.aggregate<{calls: number}>([
    {$match: {created: {$gte: since}, createdBy: userId, deleted: false}},
    {$group: {_id: null, calls: {$sum: {$ifNull: ["$modelCalls", 1]}}}},
  ]);
  if ((result?.calls ?? 0) + pendingCalls > max) {
    throw new APIError({status: 429, title: ARTIFACT_ERRORS.limitReached});
  }
};

const hourlyMax = (options: ArtifactsOptions): number =>
  options.maxGenerationsPerHour ?? DEFAULT_MAX_GENERATIONS_PER_HOUR;

/** Throws 409 when a live artifact in the same scope and kind has the name, ignoring case. */
const assertNameFree = async ({
  kind,
  name,
  scopeKey,
}: {
  kind: ArtifactKind;
  name: string;
  scopeKey: string;
}): Promise<void> => {
  const existing = await Artifact.exists({deleted: false, kind, name, scopeKey}).collation(
    ARTIFACT_NAME_COLLATION
  );
  if (existing) {
    throw new APIError({status: 409, title: ARTIFACT_NAME_TAKEN});
  }
};

/** Removes an artifact whose first version never landed, so its name is free again. */
const discardArtifact = async (artifact: ArtifactDocument): Promise<void> => {
  try {
    await Artifact.deleteOne({_id: artifact._id});
  } catch (error) {
    logger.error("Failed to remove an artifact after its generation failed", {
      artifactId: String(artifact._id),
      error,
    });
  }
};

const resolveImageModel = ({
  imageGeneration,
  req,
}: {
  imageGeneration: ImageGenerationOptions | undefined;
  req: express.Request;
}): {model: LanguageModel; modelId: string; stylePrompt: ImageGenerationOptions["stylePrompt"]} => {
  if (!imageGeneration) {
    throw new APIError({status: 503, title: ARTIFACT_ERRORS.notConfigured});
  }
  const model = imageGeneration.model({modelId: imageGeneration.modelId, req});
  if (!model) {
    throw new APIError({status: 503, title: ARTIFACT_ERRORS.notConfigured});
  }
  return {model, modelId: imageGeneration.modelId, stylePrompt: imageGeneration.stylePrompt};
};

/** Model failures are 502; our own APIErrors (such as the cap) pass through unchanged. */
const asModelError = (error: unknown): APIError =>
  isAPIError(error)
    ? error
    : new APIError({cause: error, status: 502, title: ARTIFACT_ERRORS.generationFailed});

/**
 * Named characters (`characters` plus `@mentions` in the prompt) as reference images and a
 * prompt addendum. Any name that is not a readable character in the caller's scope is 400.
 */
const resolveNamedCharacters = async ({
  caller,
  existingReferenceCount = 0,
  fileStorageService,
  names,
  options,
  prompt,
}: {
  caller: CallerContext;
  existingReferenceCount?: number;
  fileStorageService: ArtifactStorage;
  names?: string[];
  options: ArtifactsOptions;
  prompt?: string;
}): Promise<{addendum: string; characterIds: string[]; references: ReferenceImage[]}> => {
  const resolved = await resolveCharacters({
    existingReferenceCount,
    fileStorageService,
    maxReferences: options.maxReferences ?? DEFAULT_MAX_REFERENCES,
    names,
    organizationId: caller.organizationId,
    prompt,
    user: accessUser(caller),
  });
  const [unknown] = resolved.unknown;
  if (unknown !== undefined) {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.unknownCharacter(unknown)});
  }
  return {
    addendum: resolved.promptAddendum,
    characterIds: resolved.characters.map((character) => character.artifactId),
    references: resolved.characters.map((character) => character.reference),
  };
};

const withAddendum = (prompt: string, addendum: string): string =>
  addendum ? `${prompt}\n\n${addendum}` : prompt;

/** One image-model call for a raster version; an SVG file is not a raster result. */
const drawRaster = async ({
  model,
  modelId,
  prompt,
  references,
  req,
  stylePrompt,
}: {
  model: LanguageModel;
  modelId: string;
  prompt: string;
  references: ReferenceImage[];
  req: express.Request;
  stylePrompt: ImageGenerationOptions["stylePrompt"];
}): Promise<DrawnContent> => {
  let files: {base64: string; mediaType: string}[];
  try {
    ({files} = await generateImageFiles({
      model,
      prompt,
      referenceImages: references,
      req,
      stylePrompt,
    }));
  } catch (error) {
    throw asModelError(error);
  }
  const file = files.find(
    (candidate) => candidate.mediaType.startsWith("image/") && candidate.mediaType !== SVG_MIME_TYPE
  );
  if (!file) {
    throw new APIError({status: 502, title: ARTIFACT_ERRORS.noImage});
  }
  return {
    aiModel: modelId,
    content: {bytes: Buffer.from(file.base64, "base64"), mimeType: file.mediaType},
    modelCalls: 1,
  };
};

/**
 * The request that asks the image model for SVG output (D6). We have not confirmed Nano Banana
 * 3's own parameter for SVG output, so the request asks in the prompt and keeps the image-output
 * provider options; change only this helper once the parameter is known.
 */
const svgOutputRequest = (
  prompt: string
): {prompt: string; providerOptions: typeof IMAGE_OUTPUT_PROVIDER_OPTIONS} => ({
  prompt: `${prompt}\n\n${ARTIFACT_SVG_OUTPUT_INSTRUCTION}`,
  providerOptions: IMAGE_OUTPUT_PROVIDER_OPTIONS,
});

/**
 * Draws SVG: the image model first (an `image/svg+xml` file, or SVG in its text), then at most
 * one `artifacts.svgModel` call when it returned none. Both calls count toward the hourly cap through `modelCalls`.
 */
const drawSvg = async ({
  model,
  modelId,
  options,
  prompt,
  references,
  req,
  stylePrompt,
}: {
  model: LanguageModel;
  modelId: string;
  options: ArtifactsOptions;
  prompt: string;
  references: ReferenceImage[];
  req: express.Request;
  stylePrompt: ImageGenerationOptions["stylePrompt"];
}): Promise<DrawnContent> => {
  const request = svgOutputRequest(prompt);
  let native: string | undefined;
  try {
    const result = await generateImageFiles({
      model,
      prompt: request.prompt,
      providerOptions: request.providerOptions,
      referenceImages: references,
      req,
      stylePrompt,
    });
    const file = result.files.find((candidate) => candidate.mediaType === SVG_MIME_TYPE);
    native = file ? Buffer.from(file.base64, "base64").toString("utf8") : extractSvg(result.text);
  } catch (error) {
    throw asModelError(error);
  }
  if (native) {
    return {aiModel: modelId, content: svgContent(normalizeModelSvg(native)), modelCalls: 1};
  }

  const {svgModel} = options;
  if (!svgModel) {
    throw new APIError({status: 502, title: ARTIFACT_ERRORS.noSvg});
  }
  // The cap was checked before the image-model call. The fallback finishes the same request, so
  // it is not re-checked: a 429 here would throw away the call the user already paid for. Both
  // calls still count toward the cap through the version's modelCalls.
  let fallback: string | undefined;
  try {
    const result = await generateText({
      messages: [
        {
          content: [
            {text: prompt, type: "text"},
            ...references.map((image) => ({
              image: image.bytes,
              mediaType: image.mimeType,
              type: "image" as const,
            })),
          ],
          role: "user",
        },
      ],
      model: svgModel,
      system: ARTIFACT_SVG_FALLBACK_SYSTEM_PROMPT,
    });
    fallback = extractSvg(result.text);
  } catch (error) {
    throw asModelError(error);
  }
  if (!fallback) {
    throw new APIError({status: 502, title: ARTIFACT_ERRORS.noSvg});
  }
  logger.info("Image model returned no SVG; used the SVG fallback model", {
    svgModel: modelIdOf(svgModel),
  });
  return {
    aiModel: modelIdOf(svgModel),
    content: svgContent(normalizeModelSvg(fallback)),
    modelCalls: 2,
  };
};

const issuesDetail = (issues: string[]): string => issues.join("\n");

/** A caller's template SVG: 400 with every issue when it isn't a valid, allowed template. */
const parseProvidedTemplate = (svg: string): ArtifactTemplateVariable[] => {
  const parsed = parseSvgTemplate(svg);
  if (parsed.issues.length > 0) {
    throw new APIError({
      detail: issuesDetail(parsed.issues),
      meta: {issues: parsed.issues},
      status: 400,
      title: ARTIFACT_ERRORS.templateNotAllowed,
    });
  }
  return parsed.variables;
};

/** The 502 for model SVG outside the allow-list, naming each distinct problem once. */
const svgNotAllowedError = (allIssues: string[]): APIError => {
  const issues = [...new Set(allIssues)];
  logger.warn("Model SVG failed the allow-list", {issues});
  return new APIError({
    detail: issuesDetail(issues),
    meta: {issues},
    status: 502,
    title: ARTIFACT_ERRORS.svgNotAllowed,
  });
};

/** Model-made design SVG must pass the blocks allow-list, or it is 502 and never stored. */
const assertAllowedModelSvg = (svg: string): void => {
  const issues = svgMarkupIssues(svg, "svg");
  if (issues.length > 0) {
    throw svgNotAllowedError(issues.map((issue) => `${issue.message} ${issue.fix}`));
  }
};

/**
 * The slot rule for every template a model wrote, drawn or typed in chat: slots it used but did
 * not declare are declared, and one with no slots at all is 502, because it would be a picture,
 * not a template. Other problems are left for the caller's own checks.
 */
export const withDeclaredSlots = (modelSvg: string): string => {
  const svg = declareUsedVariables(modelSvg);
  const {issues, variables} = parseSvgTemplate(svg);
  if (issues.length === 0 && variables.length === 0) {
    logger.warn("Model template SVG has no variables");
    throw new APIError({
      detail: "Declare at least one variable and use it in the drawing.",
      status: 502,
      title: ARTIFACT_ERRORS.noTemplateVariables,
    });
  }
  return svg;
};

/**
 * Model-made template SVG: unsafe markup is 502 (the model's fault, never stored); a template
 * that is merely malformed is 400 with its issues.
 */
const parseModelTemplate = (
  drawnSvg: string
): {content: VersionContent; variables: ArtifactTemplateVariable[]} => {
  const svg = withDeclaredSlots(drawnSvg);
  const unsafe = templateMarkupIssues(svg);
  if (unsafe.length > 0) {
    throw svgNotAllowedError(unsafe);
  }
  return {content: svgContent(svg), variables: parseProvidedTemplate(svg)};
};

/** Stores a version's bytes; SVG is always served as an attachment so it never renders inline. */
const storeContent = async ({
  artifactId,
  content,
  fileStorageService,
  userId,
  version,
}: {
  artifactId: mongoose.Types.ObjectId;
  content: VersionContent;
  fileStorageService: ArtifactStorage;
  userId: mongoose.Types.ObjectId;
  version: number;
}): Promise<string> => {
  const extension = extensionFor(content.mimeType);
  const gcsKey = `artifacts/${artifactId}/v${version}.${extension}`;
  await fileStorageService.storeObject({
    buffer: content.bytes,
    ...(content.mimeType === SVG_MIME_TYPE ? {contentDisposition: "attachment"} : {}),
    filename: `v${version}.${extension}`,
    gcsKey,
    mimeType: content.mimeType,
    userId,
  });
  return gcsKey;
};

const toObjectIds = (ids: string[] | undefined): mongoose.Types.ObjectId[] =>
  (ids ?? []).map((id) => new mongoose.Types.ObjectId(id));

/**
 * Saves a new artifact, runs `produce` for its first version, stores it, and records version 1.
 * Any failure after the Artifact is saved removes it again, so its name is free.
 */
const createWithFirstVersion = async ({
  fields,
  fileStorageService,
  produce,
  userId,
}: {
  fields: Partial<ArtifactDocument> & {kind: ArtifactKind; name: string};
  fileStorageService: ArtifactStorage;
  produce: () => Promise<
    DrawnContent & {characterIds?: string[]; prompt: string; sourceTemplateId?: string}
  >;
  userId: mongoose.Types.ObjectId;
}): Promise<{artifact: ArtifactDocument; version: ArtifactVersionDocument}> => {
  const artifact = new Artifact({
    _id: new mongoose.Types.ObjectId(),
    ...fields,
    ownerId: userId,
    // Org artifacts are visible to the workspace by default (Q7); personal ones stay private.
    visibility: fields.organizationId ? "workspace" : "restricted",
  });
  await artifact.save();

  let produced: Awaited<ReturnType<typeof produce>>;
  try {
    produced = await produce();
  } catch (error) {
    await discardArtifact(artifact);
    throw error;
  }

  let gcsKey: string;
  try {
    gcsKey = await storeContent({
      artifactId: artifact._id,
      content: produced.content,
      fileStorageService,
      userId,
      version: 1,
    });
  } catch (error) {
    await discardArtifact(artifact);
    throw new APIError({cause: error, status: 500, title: ARTIFACT_ERRORS.storeFailed});
  }

  try {
    const version = await ArtifactVersion.create({
      aiModel: produced.aiModel,
      artifactId: artifact._id,
      characterIds: toObjectIds(produced.characterIds),
      createdBy: userId,
      gcsKey,
      mimeType: produced.content.mimeType,
      modelCalls: produced.modelCalls,
      prompt: produced.prompt,
      ...(produced.sourceTemplateId
        ? {sourceTemplateId: new mongoose.Types.ObjectId(produced.sourceTemplateId)}
        : {}),
      ...(produced.content.svg ? {svg: produced.content.svg} : {}),
      version: 1,
    });
    artifact.currentVersionId = version._id;
    await artifact.save();
    logger.info("Generated artifact", {
      artifactId: String(artifact._id),
      kind: artifact.kind,
      model: produced.aiModel,
    });
    return {artifact, version};
  } catch (error) {
    await discardArtifact(artifact);
    await fileStorageService.delete(gcsKey).catch((deleteError: unknown) => {
      logger.warn(`Failed to delete artifact file ${gcsKey}: ${String(deleteError)}`);
    });
    throw error;
  }
};

/** Throws 400 for fields that don't belong to the requested kind. */
const assertFieldsFitKind = (input: GenerateArtifactInput): void => {
  const {kind} = input;
  if (input.svg !== undefined && kind !== "template") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.svgOnlyForTemplates});
  }
  if (input.appearance !== undefined && kind !== "character") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.appearanceOnlyForCharacters});
  }
  if (input.format !== undefined && kind !== "design") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.formatOnlyForDesigns});
  }
  if ((input.templateId !== undefined || input.values !== undefined) && kind !== "design") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.templateIdOnlyForDesigns});
  }
  if (input.characters?.length && kind !== "image" && kind !== "design") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.charactersNotForKind});
  }
  if (kind === "character" && !input.appearance) {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.appearanceRequired});
  }
};

/**
 * Creates a named artifact and its first version.
 * - `template` with `svg`: the validated SVG is stored; no model call.
 * - `template` without `svg`: the image model draws it as SVG (with the `svgModel` fallback).
 * - `design` with `templateId`: renders the template deterministically; no model call.
 * - `design` with `format: "svg"`: drawn as SVG; otherwise, like `image`, drawn as PNG.
 * - `character`: a reference image drawn from the prompt and `appearance`.
 * Image and design calls add named characters (`characters` and `@mentions`) as references.
 * Order for model kinds: validation, hourly cap, name, characters, then the Artifact (reserving
 * the name), the paid call, the allow-list check, storage, and the version.
 */
export const generateArtifact = async ({
  fileStorageService,
  imageGeneration,
  input,
  options,
  organizationId,
  req,
  user,
  userId,
}: {
  fileStorageService: ArtifactStorage;
  imageGeneration: ImageGenerationOptions | undefined;
  input: GenerateArtifactInput;
  options: ArtifactsOptions;
  organizationId: mongoose.Types.ObjectId | null;
  req: express.Request;
  user?: ArtifactAccessUser;
  userId: mongoose.Types.ObjectId;
}): Promise<{artifact: ArtifactDocument; version: ArtifactVersionDocument}> => {
  assertFieldsFitKind(input);
  const caller: CallerContext = {organizationId, user, userId};
  const name = input.name.trim();
  const scopeKey = artifactScopeKey({organizationId, ownerId: userId});
  const baseFields = {description: input.description, kind: input.kind, name, organizationId};

  if (input.kind === "design" && input.templateId) {
    const template = await Artifact.findOneOrNone({_id: input.templateId, kind: "template"});
    if (!template) {
      throw new APIError({status: 404, title: ARTIFACT_ERRORS.templateNotFound});
    }
    const role = await resolveArtifactRole({artifact: template, user: accessUser(caller)});
    if (!hasArtifactRole(role, "viewer")) {
      throw new APIError({status: 403, title: "Not allowed to use this template"});
    }
    return renderTemplateArtifact({
      caller,
      fileStorageService,
      input: {description: input.description, name, values: input.values},
      template,
    });
  }

  if (input.kind === "template" && input.svg !== undefined) {
    const svg = input.svg;
    const variables = parseProvidedTemplate(svg);
    await assertNameFree({kind: input.kind, name, scopeKey});
    return createWithFirstVersion({
      fields: {...baseFields, variables},
      fileStorageService,
      produce: async () => ({
        aiModel: NO_MODEL.provided,
        content: svgContent(svg),
        modelCalls: 0,
        prompt: input.prompt ?? PROVIDED_SVG_PROMPT,
      }),
      userId,
    });
  }

  const prompt = input.prompt;
  if (!prompt) {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.promptRequired});
  }
  const {model, modelId, stylePrompt} = resolveImageModel({imageGeneration, req});
  await assertUnderHourlyCap({max: hourlyMax(options), userId});
  await assertNameFree({kind: input.kind, name, scopeKey});

  const named =
    input.kind === "image" || input.kind === "design"
      ? await resolveNamedCharacters({
          caller,
          fileStorageService,
          names: input.characters,
          options,
          prompt,
        })
      : {addendum: "", characterIds: [], references: []};
  const isSvg = input.kind === "template" || (input.kind === "design" && input.format === "svg");
  let modelPrompt = withAddendum(prompt, named.addendum);
  if (input.kind === "template") {
    modelPrompt = `${modelPrompt}\n\n${ARTIFACT_TEMPLATE_INSTRUCTION}`;
  }
  if (input.kind === "character") {
    modelPrompt = artifactCharacterPrompt({appearance: input.appearance ?? "", prompt});
  }

  let variables: ArtifactTemplateVariable[] | undefined;
  const result = await createWithFirstVersion({
    fields: {
      ...baseFields,
      ...(input.kind === "character" ? {appearance: input.appearance} : {}),
    },
    fileStorageService,
    produce: async () => {
      const drawn = isSvg
        ? await drawSvg({
            model,
            modelId,
            options,
            prompt: modelPrompt,
            references: named.references,
            req,
            stylePrompt,
          })
        : await drawRaster({
            model,
            modelId,
            prompt: modelPrompt,
            references: named.references,
            req,
            stylePrompt,
          });
      if (drawn.content.svg !== undefined) {
        if (input.kind === "template") {
          const template = parseModelTemplate(drawn.content.svg);
          variables = template.variables;
          return {...drawn, characterIds: named.characterIds, content: template.content, prompt};
        }
        assertAllowedModelSvg(drawn.content.svg);
      }
      return {...drawn, characterIds: named.characterIds, prompt};
    },
    userId,
  });
  if (variables) {
    result.artifact.variables = variables;
    await Artifact.updateOne({_id: result.artifact._id}, {$set: {variables}});
  }
  return result;
};

/**
 * Character slots take names only: each value resolves on the server, through the same scope and
 * access rules as `@mentions`, to that character's reference image as a data URL. Anything else
 * (an unreadable name, a `data:` URL) is 400 `Unknown character: <value>`.
 */
const resolveCharacterValues = async ({
  caller,
  fileStorageService,
  values,
  variables,
}: {
  caller: CallerContext;
  fileStorageService: ArtifactStorage;
  values: Record<string, string>;
  variables: ArtifactTemplateVariable[];
}): Promise<{characterIds: string[]; resolved: Record<string, string>}> => {
  const slots = variables.flatMap((variable) => {
    const value = values[variable.name] ?? variable.default;
    return variable.kind === "character" && value !== undefined
      ? [{name: variable.name, value}]
      : [];
  });
  if (slots.length === 0) {
    return {characterIds: [], resolved: values};
  }
  const names = slots.map((slot) => slot.value.trim()).filter((value) => value.length > 0);
  const found: {characters: ResolvedCharacter[]} =
    names.length > 0
      ? await resolveCharacters({
          fileStorageService,
          // A render makes no model call, so the reference limit doesn't apply.
          maxReferences: names.length,
          names,
          organizationId: caller.organizationId,
          user: accessUser(caller),
        })
      : {characters: []};
  const byName = new Map<string, ResolvedCharacter>(
    found.characters.map((character) => [character.name.toLocaleLowerCase("en"), character])
  );
  const resolved = {...values};
  const characterIds: string[] = [];
  for (const slot of slots) {
    const character = byName.get(slot.value.trim().toLocaleLowerCase("en"));
    if (!character) {
      throw new APIError({status: 400, title: ARTIFACT_ERRORS.unknownCharacter(slot.value)});
    }
    resolved[slot.name] =
      `data:${character.reference.mimeType};base64,${character.reference.bytes.toString("base64")}`;
    if (!characterIds.includes(character.artifactId)) {
      characterIds.push(character.artifactId);
    }
  }
  return {characterIds, resolved};
};

/**
 * Renders a template into a new `design` artifact in the caller's current scope, with no model
 * call: the same template and values always give the same SVG. The caller must already be a
 * viewer of the template (the route checks it). Name uniqueness applies as for `generate`.
 */
export const renderTemplateArtifact = async ({
  caller,
  fileStorageService,
  input,
  template,
}: {
  caller: CallerContext;
  fileStorageService: ArtifactStorage;
  input: RenderTemplateInput;
  template: ArtifactDocument;
}): Promise<{artifact: ArtifactDocument; version: ArtifactVersionDocument}> => {
  if (template.kind !== "template") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.notATemplate});
  }
  const current = template.currentVersionId
    ? await ArtifactVersion.findOneOrNone({_id: template.currentVersionId})
    : null;
  if (!current?.svg) {
    throw new APIError({status: 409, title: ARTIFACT_ERRORS.templateHasNoSvg});
  }
  const variables = parseProvidedTemplate(current.svg);
  const declared = new Set(variables.map((variable) => variable.name));
  // Only declared variables are kept, so stored values never carry unrelated keys.
  const values = Object.fromEntries(
    Object.entries(input.values ?? {}).filter(([key]) => declared.has(key))
  );
  const {characterIds, resolved} = await resolveCharacterValues({
    caller,
    fileStorageService,
    values,
    variables,
  });

  let svg: string;
  try {
    ({svg} = renderSvgTemplate({svg: current.svg, values: resolved, variables}));
  } catch (error) {
    if (error instanceof TemplateError) {
      throw new APIError({
        detail: issuesDetail(error.issues),
        meta: {issues: error.issues},
        status: 400,
        title: ARTIFACT_ERRORS.renderFailed,
      });
    }
    throw error;
  }

  const name = input.name.trim();
  await assertNameFree({
    kind: "design",
    name,
    scopeKey: artifactScopeKey({organizationId: caller.organizationId, ownerId: caller.userId}),
  });
  return createWithFirstVersion({
    fields: {
      description: input.description,
      kind: "design",
      name,
      organizationId: caller.organizationId,
      sourceTemplateId: template._id,
      values: new Map(Object.entries(values)),
    },
    fileStorageService,
    produce: async () => ({
      aiModel: NO_MODEL.render,
      characterIds,
      content: svgContent(svg),
      modelCalls: 0,
      prompt: `Rendered from template ${template.name}`,
      sourceTemplateId: String(template._id),
    }),
    userId: caller.userId,
  });
};

/**
 * Claims the next version number for an artifact by inserting a hidden (`deleted: true`)
 * placeholder. The unique `{artifactId, version}` index makes concurrent claims safe: a loser
 * retries with the next number, so two revisions never share a number or a storage key.
 */
const claimNextVersion = async ({
  aiModel,
  artifactId,
  mimeType,
  prompt,
  userId,
}: {
  aiModel: string;
  artifactId: mongoose.Types.ObjectId;
  mimeType: string;
  prompt: string;
  userId: mongoose.Types.ObjectId;
}): Promise<ArtifactVersionDocument> => {
  for (let attempt = 0; attempt < MAX_VERSION_CLAIM_ATTEMPTS; attempt++) {
    // Placeholders count too, so the numbering skips numbers already claimed.
    const [latest] = await ArtifactVersion.find({artifactId, deleted: {$in: [true, false]}})
      .sort({version: -1})
      .limit(1)
      .select({version: 1});
    try {
      return await ArtifactVersion.create({
        aiModel,
        artifactId,
        createdBy: userId,
        deleted: true,
        mimeType,
        prompt,
        version: (latest?.version ?? 0) + 1,
      });
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }
  }
  throw new APIError({status: 409, title: ARTIFACT_ERRORS.versionConflict});
};

/**
 * Draws a revision of the current version, by kind:
 * - `image` and PNG `design`: the current image goes to the image model as a reference.
 * - `character`: a new reference image, with the previous one as a reference and the appearance
 *   (the new text when the caller gave one).
 * - SVG `design` and `template`: the current SVG text goes to the SVG path with the change, and
 *   the result passes the allow-list (templates also the template parser) before storage.
 */
const drawRevision = async ({
  appearance,
  artifact,
  current,
  fileStorageService,
  imageGeneration,
  options,
  prompt,
  req,
  userId,
}: {
  appearance?: string;
  artifact: ArtifactDocument;
  current: ArtifactVersionDocument;
  fileStorageService: ArtifactStorage;
  imageGeneration: ImageGenerationOptions | undefined;
  options: ArtifactsOptions;
  prompt: string;
  req: express.Request;
  userId: mongoose.Types.ObjectId;
}): Promise<DrawnContent & {variables?: ArtifactTemplateVariable[]}> => {
  const {model, modelId, stylePrompt} = resolveImageModel({imageGeneration, req});
  const isSvgRevision = artifact.kind === "template" || Boolean(current.svg);
  if (isSvgRevision && !current.svg) {
    throw new APIError({status: 409, title: "The artifact has no SVG to revise"});
  }
  if (!isSvgRevision && !current.gcsKey) {
    throw new APIError({status: 409, title: "The artifact has no image to revise"});
  }

  await assertUnderHourlyCap({max: hourlyMax(options), userId});

  if (isSvgRevision && current.svg) {
    let svgPrompt = artifactSvgRevisePrompt({change: prompt, svg: current.svg});
    if (artifact.kind === "template") {
      svgPrompt = `${svgPrompt}\n\n${ARTIFACT_TEMPLATE_INSTRUCTION}`;
    }
    const drawn = await drawSvg({
      model,
      modelId,
      options,
      prompt: svgPrompt,
      references: [],
      req,
      stylePrompt,
    });
    const svg = drawn.content.svg ?? "";
    if (artifact.kind === "template") {
      return {...drawn, ...parseModelTemplate(svg)};
    }
    assertAllowedModelSvg(svg);
    return drawn;
  }

  const referenceBytes = await fileStorageService.download(current.gcsKey ?? "");
  const rasterPrompt =
    artifact.kind === "character"
      ? artifactCharacterPrompt({appearance: appearance ?? artifact.appearance ?? "", prompt})
      : prompt;
  return drawRaster({
    model,
    modelId,
    prompt: rasterPrompt,
    references: [{bytes: referenceBytes, mimeType: current.mimeType}],
    req,
    stylePrompt,
  });
};

/**
 * Adds a version to an artifact of any kind (see `drawRevision`). Order: hourly cap, the paid
 * model call, validation, a claimed version number, storage, then the version goes live and
 * becomes current. A character's new `appearance` is saved with its version, so the text and the
 * picture agree. A failure leaves the current version as it was and stores nothing.
 */
export const reviseArtifact = async ({
  appearance,
  artifact,
  fileStorageService,
  imageGeneration,
  options,
  prompt,
  req,
  userId,
}: {
  appearance?: string;
  artifact: ArtifactDocument;
  fileStorageService: ArtifactStorage;
  imageGeneration: ImageGenerationOptions | undefined;
  options: ArtifactsOptions;
  prompt: string;
  req: express.Request;
  userId: mongoose.Types.ObjectId;
}): Promise<{artifact: ArtifactDocument; version: ArtifactVersionDocument}> => {
  if (appearance !== undefined && artifact.kind !== "character") {
    throw new APIError({status: 400, title: ARTIFACT_ERRORS.appearanceOnlyForCharacters});
  }
  const current = artifact.currentVersionId
    ? await ArtifactVersion.findOneOrNone({_id: artifact.currentVersionId})
    : null;
  if (!current) {
    throw new APIError({status: 409, title: "The artifact has no version to revise"});
  }

  const drawn = await drawRevision({
    appearance,
    artifact,
    current,
    fileStorageService,
    imageGeneration,
    options,
    prompt,
    req,
    userId,
  });

  const claimed = await claimNextVersion({
    aiModel: drawn.aiModel,
    artifactId: artifact._id,
    mimeType: drawn.content.mimeType,
    prompt,
    userId,
  });
  let gcsKey: string;
  try {
    gcsKey = await storeContent({
      artifactId: artifact._id,
      content: drawn.content,
      fileStorageService,
      userId,
      version: claimed.version,
    });
  } catch (error) {
    await ArtifactVersion.deleteOne({_id: claimed._id}).catch(() => undefined);
    throw new APIError({cause: error, status: 500, title: ARTIFACT_ERRORS.storeFailed});
  }

  try {
    claimed.gcsKey = gcsKey;
    claimed.modelCalls = drawn.modelCalls;
    if (drawn.content.svg !== undefined) {
      claimed.svg = drawn.content.svg;
    }
    claimed.deleted = false;
    await claimed.save();
    // The newest live version becomes current, so a slower, older revision never replaces it.
    const [newest] = await ArtifactVersion.find({artifactId: artifact._id})
      .sort({version: -1})
      .limit(1);
    const latest = newest ?? claimed;
    artifact.currentVersionId = latest._id;
    const update: Record<string, unknown> = {currentVersionId: latest._id};
    if (drawn.variables && latest._id.equals(claimed._id)) {
      artifact.variables = drawn.variables;
      update.variables = drawn.variables;
    }
    if (appearance !== undefined && latest._id.equals(claimed._id)) {
      artifact.appearance = appearance;
      update.appearance = appearance;
    }
    await Artifact.updateOne({_id: artifact._id}, {$set: update});
    logger.info("Revised artifact", {
      artifactId: String(artifact._id),
      kind: artifact.kind,
      model: drawn.aiModel,
      version: claimed.version,
    });
    return {artifact, version: latest};
  } catch (error) {
    await ArtifactVersion.deleteOne({_id: claimed._id}).catch(() => undefined);
    await fileStorageService.delete(gcsKey).catch((deleteError: unknown) => {
      logger.warn(`Failed to delete artifact file ${gcsKey}: ${String(deleteError)}`);
    });
    throw error;
  }
};
