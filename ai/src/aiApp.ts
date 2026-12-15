import {logger, type TerrenoPlugin} from "@terreno/api";
import type {LanguageModel, Tool} from "ai";
import type express from "express";

import {addAiRequestsExplorerRoutes} from "./routes/aiRequestsExplorer";
import {addArtifactRoutes} from "./routes/artifacts";
import {addFileRoutes} from "./routes/files";
import {addGptRoutes} from "./routes/gpt";
import {addGptHistoryRoutes} from "./routes/gptHistories";
import {addMcpRoutes} from "./routes/mcp";
import {addProjectRoutes} from "./routes/projects";
import {addSkillRoutes} from "./routes/skills";
import type {AIService} from "./service/aiService";
import {seedBuiltInSkills} from "./service/builtInSkills";
import type {FileStorageService} from "./service/fileStorage";
import type {MCPService} from "./service/mcpService";
import type {
  ArtifactsOptions,
  AsksOptions,
  DefaultSystemPrompt,
  ImageGenerationOptions,
} from "./types";

export interface AiAppOptions {
  /** Pre-configured AIService instance. Optional when using per-request keys or demo mode. */
  aiService?: AIService;
  /**
   * Mount the `/gpt/artifacts` library (named, versioned images stored in GCS). Needs
   * `fileStorageService` and `gcsBucket`, and `imageGeneration` to generate. Off by default.
   */
  artifacts?: ArtifactsOptions;
  /**
   * Let the model ask the user typed questions in chat. Passed through to `addGptRoutes`, and adds
   * the headless `pendingAsks` and `turn` actions to `/gpt/histories`.
   */
  asks?: boolean | AsksOptions;
  /**
   * Skill folders (each a `SKILL.md` with a frontmatter `version`, plus reference files) seeded as
   * global built-in skills on register. Seeding runs in the background; failures are logged.
   */
  builtInSkills?: string[];
  /** Factory function to create a LanguageModel from a per-request API key (sent via x-ai-api-key header). */
  createModelFn?: (apiKey: string, modelId?: string) => LanguageModel;
  /** Factory function to create a LanguageModel on the server side without a per-request key (e.g. Vertex AI with ADC). Returns undefined if no provider is configured. */
  createServerModelFn?: (modelId?: string) => LanguageModel | undefined;
  /**
   * App-wide default system prompt, put first in every chat turn. Pass a string, or a function
   * such as `configurationPromptGetter(AppConfig, "ai.systemPrompt")` to read it per turn.
   */
  defaultSystemPrompt?: DefaultSystemPrompt;
  /** Not read: the routes send a canned demo reply whenever no AI service resolves. */
  demoMode?: boolean;
  /** File storage service for handling file uploads to GCS. */
  fileStorageService?: FileStorageService;
  /** GCS bucket name for file uploads. Required alongside fileStorageService. */
  gcsBucket?: string;
  /**
   * When `false` or the function returns `false`, file uploads and chat attachments are rejected.
   * Omit or pass `true` to leave uploads enabled whenever storage is configured.
   */
  fileUploadsEnabled?: import("./service/fileUploadsGate").FileUploadsEnabled;
  /**
   * Adds the built-in `generate_image` tool to tool-capable chat turns. Passed through to
   * `addGptRoutes`. Off by default.
   */
  imageGeneration?: ImageGenerationOptions;
  /** Maximum number of tool-calling steps per chat request. Defaults to 5 when tools are present. */
  maxSteps?: number;
  /** MCP service for connecting to external tool servers. */
  mcpService?: MCPService;
  /**
   * OpenAPI options passed through to route builders for spec generation. Defaults to the
   * OpenAPI instance TerrenoApp passes to `register`.
   */
  openApiOptions?: Record<string, unknown>;
  /**
   * Mount the `/gpt/projects` routes, which register the `Project` model. Defaults to `true`;
   * pass `false` when the app owns a model named `Project`.
   */
  projects?: boolean;
  /**
   * Mount the `/gpt/skills` routes and offer the user's enabled skills in chat (a `## Skills`
   * catalog, the `load_skill` tool, and `/name` activation). Off by default.
   */
  skills?: boolean;
  /** Tool choice strategy for chat requests. Defaults to "auto" when tools are present. */
  toolChoice?: "auto" | "none" | "required";
  /** Cheap model ID used for generating conversation titles (e.g. "gemini-3.5-flash-lite"). Falls back to the main model if not set. */
  titleModelId?: string;
  /** Tool definitions available to the AI model during chat. */
  tools?: Record<string, Tool>;
}

/**
 * TerrenoPlugin that mounts all AI routes (GPT chat, history, file uploads, MCP, admin explorer).
 *
 * Supports three modes of operation:
 * - **Configured**: Pass an `aiService` for server-wide AI access
 * - **Per-request keys**: Pass a `createModelFn` so clients can supply their own API key via `x-ai-api-key` header
 * - **Demo mode**: When neither service nor per-request key is available, returns a canned response
 *
 * @example
 * ```typescript
 * import {AiApp, AIService} from "@terreno/ai";
 * import {google} from "@ai-sdk/google";
 *
 * const aiService = new AIService({model: google("gemini-3.8-flash")});
 * new AiApp({aiService, tools: myTools}).register(app);
 * ```
 *
 * @example
 * ```typescript
 * // Per-request keys only (no server-side API key needed); requests without a key get the canned demo reply
 * new AiApp({
 *   createModelFn: (key) => google("gemini-3.8-flash", {apiKey: key}),
 *   demoMode: true,
 * }).register(app);
 * ```
 */
export class AiApp implements TerrenoPlugin {
  private options: AiAppOptions;

  constructor(options: AiAppOptions) {
    this.options = options;
  }

  register(app: express.Application, openApi?: unknown): void {
    const router = app;
    const {
      aiService,
      artifacts,
      asks,
      builtInSkills,
      createModelFn,
      createServerModelFn,
      defaultSystemPrompt,
      demoMode,
      fileStorageService,
      fileUploadsEnabled,
      gcsBucket,
      imageGeneration,
      maxSteps,
      mcpService,
      projects,
      skills,
      titleModelId,
      toolChoice,
      tools,
    } = this.options;

    const openApiOptions = this.options.openApiOptions ?? (openApi ? {openApi} : undefined);
    const hasFileRoutes = Boolean(fileStorageService && gcsBucket);
    const chat = {
      aiService,
      // The artifact chat tools are offered only when the artifact routes are mounted too.
      artifacts: hasFileRoutes ? artifacts : undefined,
      asks,
      createModelFn,
      createServerModelFn,
      defaultSystemPrompt,
      demoMode,
      // Attachments are only uploaded when the file routes are mounted too
      fileStorageService: hasFileRoutes ? fileStorageService : undefined,
      fileUploadsEnabled,
      imageGeneration,
      maxSteps,
      mcpService,
      openApiOptions,
      skills,
      titleModelId,
      toolChoice,
      tools,
    };
    addGptHistoryRoutes(router, {chat, openApiOptions});
    addGptRoutes(router, chat);
    addAiRequestsExplorerRoutes(router, {openApiOptions});
    if (projects !== false) {
      addProjectRoutes(router, {openApiOptions});
    }
    if (skills) {
      addSkillRoutes(router, {
        fileStorageService: hasFileRoutes ? fileStorageService : undefined,
        openApiOptions,
      });
    }

    if (builtInSkills?.length) {
      // register is synchronous, so seeding runs in the background and never crashes the app.
      seedBuiltInSkills({
        dirs: builtInSkills,
        fileStorageService: hasFileRoutes ? fileStorageService : undefined,
      })
        .then((result) => {
          logger.info("Built-in skills seeded", result);
        })
        .catch((error: unknown) => {
          logger.error(`Failed to seed built-in skills: ${String(error)}`);
        });
    }

    if (fileStorageService && gcsBucket) {
      addFileRoutes(router, {
        fileStorageService,
        fileUploadsEnabled,
        gcsBucket,
        ...(typeof asks === "object" && asks.maxFileSizeBytes !== undefined
          ? {maxFileSize: asks.maxFileSizeBytes}
          : {}),
        openApiOptions,
      });
    }

    if (artifacts && fileStorageService && gcsBucket) {
      addArtifactRoutes(router, {
        artifacts,
        fileStorageService,
        imageGeneration,
        openApiOptions,
      });
    } else if (artifacts) {
      logger.warn("AiApp artifacts needs fileStorageService and gcsBucket; routes not mounted");
    }

    if (mcpService) {
      addMcpRoutes(router, {mcpService, openApiOptions});
    }
  }
}
