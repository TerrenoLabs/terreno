import {
  isAPIError,
  logger,
  orgContextMiddleware,
  type ResolvedOrgContext,
  runWithOrgContext,
  z,
} from "@terreno/api";
import {type Tool, tool, zodSchema} from "ai";
import type express from "express";
import mongoose from "mongoose";

import {Artifact} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import type {ArtifactsOptions, ImageGenerationOptions} from "../types";
import {
  ARTIFACT_KINDS,
  type ArtifactDocument,
  type ArtifactKind,
  type ArtifactVersionDocument,
} from "../types/artifacts";
import {
  type ArtifactAccessUser,
  artifactListFilter,
  hasArtifactRole,
  resolveArtifactRole,
} from "./artifactAccess";
import {
  type GenerateArtifactInput,
  generateArtifact,
  generateArtifactBodySchema,
  renderTemplateArtifact,
  renderTemplateBodySchema,
  reviseArtifact,
  reviseArtifactBodySchema,
} from "./artifactGeneration";
import type {FileStorageService} from "./fileStorage";
import {IMAGE_LIMIT_REACHED_ERROR, type TurnImageBudget} from "./generateImageTool";
import {normalizeModelSvg} from "./normalizeModelSvg";
import {
  CHARACTER_APPEARANCE_INSTRUCTION,
  CREATE_ARTIFACT_TOOL_DESCRIPTION,
  CREATE_CHARACTER_TOOL_DESCRIPTION,
  LIST_ARTIFACTS_TOOL_DESCRIPTION,
  RENDER_TEMPLATE_TOOL_DESCRIPTION,
  REVISE_ARTIFACT_TOOL_DESCRIPTION,
  TEMPLATE_DRAW_FAILED_INSTRUCTION,
} from "./prompts";
import {declareUsedVariables, parseSvgTemplate} from "./svgTemplates";

const ARTIFACT_TOOL_NAMES = {
  create: "create_artifact",
  createCharacter: "create_character",
  list: "list_artifacts",
  render: "render_template",
  revise: "revise_artifact",
} as const;

const MAX_LISTED_ARTIFACTS = 50;
const MAX_QUERY_LENGTH = 100;
/** Enough for several SVG issues without flooding the model's context. */
const MAX_ERROR_DETAIL_LENGTH = 2000;
/** A bad drawing (502) or a malformed template (400); a taken name or a limit needs other handling. */
const TEMPLATE_DRAW_FAILED_STATUSES = new Set([400, 502]);

const TOOL_ERRORS = {
  appearanceNeeded: "Pass appearance to revise a character",
  cantEdit: (name: string): string => `You can't edit ${name}`,
  failed: "The artifact tool failed",
  noTemplateVariables: "The template has nothing to fill in",
  notFound: "Artifact not found",
  templateNotFound: "Template not found",
};

const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/i);

// Each input mirrors its route body (`artifactGeneration.ts`), so the tools and routes agree.
const listInputSchema = z
  .object({
    kind: z.enum(ARTIFACT_KINDS).optional().describe("Only artifacts of this kind"),
    query: z
      .string()
      .trim()
      .min(1)
      .max(MAX_QUERY_LENGTH)
      .optional()
      .describe("Only artifacts whose name contains this text, ignoring case"),
  })
  .strict();

const createInputSchema = generateArtifactBodySchema
  .omit({appearance: true})
  .extend({
    kind: z
      .enum(["image", "design", "template"])
      .describe(
        "image (PNG), design (PNG, SVG with format svg, or a render of templateId), or template " +
          "(SVG with variables); use create_character for characters"
      ),
  })
  .strict();

const reviseInputSchema = reviseArtifactBodySchema
  .extend({
    artifactId: objectIdSchema.describe("The _id of the artifact to revise"),
  })
  .strict();

const renderInputSchema = renderTemplateBodySchema
  .extend({
    templateId: objectIdSchema.describe("The _id of the template to render"),
  })
  .strict();

const characterInputSchema = generateArtifactBodySchema
  .pick({description: true, name: true})
  .extend({
    appearance: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .describe("What the character looks like; added to every image that names it"),
    prompt: z
      .string()
      .min(1)
      .max(4000)
      .describe("What the reference image should show, such as a pose and setting"),
  })
  .strict();

type ListInput = z.infer<typeof listInputSchema>;
type CreateInput = z.infer<typeof createInputSchema>;
type ReviseInput = z.infer<typeof reviseInputSchema>;
type RenderInput = z.infer<typeof renderInputSchema>;
type CharacterInput = z.infer<typeof characterInputSchema>;

/** What the model sees for an artifact; no URL, so tool rows in history never hold one. */
interface ToolArtifact {
  _id: string;
  kind: ArtifactKind;
  name: string;
  version: number;
}

interface ToolError {
  error: string;
  /** Why the call failed, when the route gives reasons the model can act on. */
  detail?: string;
  /** The character's saved appearance text, for the model to edit. */
  appearance?: string;
  /** What to do next, when another call can still save the artifact. */
  nextStep?: string;
}

type ToolResult = {artifact: ToolArtifact} | ToolError;

/** An artifact a tool made or changed, for the SSE event and the reply's content part. */
export interface ArtifactToolEvent {
  artifactId: string;
  /** Signed URL, valid for an hour; sent to the client, never stored. */
  displayUrl?: string;
  kind: ArtifactKind;
  name: string;
  versionId: string;
}

/**
 * Middleware that reads `X-Organization-Id` on a chat route when artifacts use organizations
 * (D8), so the artifact tools work in that workspace. Empty otherwise: the header is ignored.
 */
export const artifactChatOrgMiddleware = (
  artifacts: ArtifactsOptions | undefined
): express.RequestHandler[] =>
  artifacts?.organizations ? [orgContextMiddleware({required: false})] : [];

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A failed call is a result the model can read, never an error thrown into the turn. */
const toErrorResult = (error: unknown, toolName: string): ToolError => {
  if (isAPIError(error)) {
    return {
      error: error.title,
      ...(error.detail ? {detail: error.detail.slice(0, MAX_ERROR_DETAIL_LENGTH)} : {}),
    };
  }
  logger.error("Artifact tool failed; returning an error result so the turn can finish", {
    error,
    toolName,
  });
  return {error: TOOL_ERRORS.failed};
};

/** Whether a create call reaches the image model; provided SVG and template renders do not. */
const drawsImage = (input: GenerateArtifactInput): boolean =>
  !(input.kind === "template" && input.svg !== undefined) &&
  !(input.kind === "design" && input.templateId !== undefined);

/**
 * The artifact chat tools for one turn. They call the same service functions and
 * `resolveArtifactRole` checks as the `/gpt/artifacts` routes, in the turn's org context.
 * Image-producing calls take from the turn's shared image budget; the hourly cap applies as on
 * the routes. `onArtifact` is called once per artifact made or changed.
 */
export const createArtifactTools = ({
  artifacts,
  budget,
  fileStorageService,
  imageGeneration,
  onArtifact,
  orgContext,
  req,
  user,
  userId,
}: {
  artifacts: ArtifactsOptions;
  budget: TurnImageBudget;
  fileStorageService: FileStorageService;
  imageGeneration: ImageGenerationOptions | undefined;
  onArtifact: (event: ArtifactToolEvent) => void;
  orgContext: ResolvedOrgContext;
  req: express.Request;
  user: ArtifactAccessUser | undefined;
  userId: mongoose.Types.ObjectId;
}): Record<string, Tool> => {
  const organizationId = orgContext.organization?._id ?? null;

  const announce = async ({
    artifact,
    version,
  }: {
    artifact: ArtifactDocument;
    version: ArtifactVersionDocument;
  }): Promise<ToolResult> => {
    let displayUrl: string | undefined;
    if (version.gcsKey) {
      try {
        displayUrl = await fileStorageService.getSignedUrl(version.gcsKey);
      } catch (error) {
        logger.warn("Failed to sign an artifact URL for the chat", {
          error,
          versionId: String(version._id),
        });
      }
    }
    onArtifact({
      artifactId: String(artifact._id),
      ...(displayUrl ? {displayUrl} : {}),
      kind: artifact.kind,
      name: artifact.name,
      versionId: String(version._id),
    });
    return {
      artifact: {
        _id: String(artifact._id),
        kind: artifact.kind,
        name: artifact.name,
        version: version.version,
      },
    };
  };

  const create = async (input: GenerateArtifactInput, toolName: string): Promise<ToolResult> => {
    // Claimed before any await, so parallel calls in one step cannot all pass the limit.
    if (drawsImage(input) && !budget.take()) {
      return {error: IMAGE_LIMIT_REACHED_ERROR};
    }
    // The chat model wrote this SVG, so it gets the same tidying and slot check as a drawn one.
    const svg =
      input.svg === undefined ? undefined : declareUsedVariables(normalizeModelSvg(input.svg));
    if (input.kind === "template" && svg !== undefined) {
      const {issues, variables} = parseSvgTemplate(svg);
      if (issues.length === 0 && variables.length === 0) {
        return {
          error: TOOL_ERRORS.noTemplateVariables,
          nextStep: TEMPLATE_DRAW_FAILED_INSTRUCTION,
        };
      }
    }
    try {
      return await announce(
        await generateArtifact({
          fileStorageService,
          imageGeneration,
          input: svg === undefined ? input : {...input, svg},
          options: artifacts,
          organizationId,
          req,
          user,
          userId,
        })
      );
    } catch (error) {
      const result = toErrorResult(error, toolName);
      const canWriteTemplate =
        input.kind === "template" &&
        isAPIError(error) &&
        TEMPLATE_DRAW_FAILED_STATUSES.has(error.status);
      return canWriteTemplate ? {...result, nextStep: TEMPLATE_DRAW_FAILED_INSTRUCTION} : result;
    }
  };

  const listArtifacts = async ({kind, query}: ListInput): Promise<unknown> => {
    try {
      const filter = runWithOrgContext(orgContext, () => artifactListFilter(user));
      if (!filter) {
        return {artifacts: []};
      }
      const docs = await Artifact.find({
        ...filter,
        ...(kind ? {kind} : {}),
        ...(query ? {name: {$options: "i", $regex: escapeRegex(query)}} : {}),
      })
        .sort({created: -1})
        .limit(MAX_LISTED_ARTIFACTS);
      const versionIds = docs.flatMap((doc) =>
        doc.currentVersionId ? [doc.currentVersionId] : []
      );
      const versions = versionIds.length
        ? await ArtifactVersion.find({_id: {$in: versionIds}}).select({version: 1})
        : [];
      const versionById = new Map(versions.map((version) => [String(version._id), version]));
      return {
        artifacts: docs.map((doc) => ({
          _id: String(doc._id),
          ...(doc.appearance ? {appearance: doc.appearance} : {}),
          description: doc.description ?? "",
          kind: doc.kind,
          name: doc.name,
          version: doc.currentVersionId
            ? (versionById.get(String(doc.currentVersionId))?.version ?? null)
            : null,
        })),
      };
    } catch (error) {
      return toErrorResult(error, ARTIFACT_TOOL_NAMES.list);
    }
  };

  const revise = async ({appearance, artifactId, prompt}: ReviseInput): Promise<ToolResult> => {
    try {
      const artifact = await Artifact.findOneOrNone({_id: new mongoose.Types.ObjectId(artifactId)});
      const role = artifact ? await resolveArtifactRole({artifact, user}) : "none";
      if (!artifact || role === "none") {
        return {error: TOOL_ERRORS.notFound};
      }
      if (!hasArtifactRole(role, "editor")) {
        return {error: TOOL_ERRORS.cantEdit(artifact.name)};
      }
      // Asked for before anything is drawn, so a new look never leaves the old text behind.
      const isCharacter = artifact.kind === "character";
      if (isCharacter && !appearance) {
        return {
          appearance: artifact.appearance ?? "",
          error: TOOL_ERRORS.appearanceNeeded,
          nextStep: CHARACTER_APPEARANCE_INSTRUCTION,
        };
      }
      if (!budget.take()) {
        return {error: IMAGE_LIMIT_REACHED_ERROR};
      }
      return await announce(
        await reviseArtifact({
          appearance: isCharacter ? appearance : undefined,
          artifact,
          fileStorageService,
          imageGeneration,
          options: artifacts,
          prompt,
          req,
          userId,
        })
      );
    } catch (error) {
      return toErrorResult(error, ARTIFACT_TOOL_NAMES.revise);
    }
  };

  const render = async ({templateId, ...input}: RenderInput): Promise<ToolResult> => {
    try {
      const template = await Artifact.findOneOrNone({
        _id: new mongoose.Types.ObjectId(templateId),
      });
      const role = template ? await resolveArtifactRole({artifact: template, user}) : "none";
      if (!template || !hasArtifactRole(role, "viewer")) {
        return {error: TOOL_ERRORS.templateNotFound};
      }
      return await announce(
        await renderTemplateArtifact({
          caller: {organizationId, user, userId},
          fileStorageService,
          input,
          template,
        })
      );
    } catch (error) {
      return toErrorResult(error, ARTIFACT_TOOL_NAMES.render);
    }
  };

  return {
    [ARTIFACT_TOOL_NAMES.list]: tool({
      description: LIST_ARTIFACTS_TOOL_DESCRIPTION,
      execute: listArtifacts,
      inputSchema: zodSchema(listInputSchema),
    }),
    [ARTIFACT_TOOL_NAMES.create]: tool({
      description: CREATE_ARTIFACT_TOOL_DESCRIPTION,
      execute: (input: CreateInput) => create(input, ARTIFACT_TOOL_NAMES.create),
      inputSchema: zodSchema(createInputSchema),
    }),
    [ARTIFACT_TOOL_NAMES.revise]: tool({
      description: REVISE_ARTIFACT_TOOL_DESCRIPTION,
      execute: revise,
      inputSchema: zodSchema(reviseInputSchema),
    }),
    [ARTIFACT_TOOL_NAMES.render]: tool({
      description: RENDER_TEMPLATE_TOOL_DESCRIPTION,
      execute: render,
      inputSchema: zodSchema(renderInputSchema),
    }),
    [ARTIFACT_TOOL_NAMES.createCharacter]: tool({
      description: CREATE_CHARACTER_TOOL_DESCRIPTION,
      execute: (input: CharacterInput) =>
        create({...input, kind: "character"}, ARTIFACT_TOOL_NAMES.createCharacter),
      inputSchema: zodSchema(characterInputSchema),
    }),
  };
};
