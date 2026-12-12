import {
  AIService,
  addFileRoutes,
  addGptActionRoutes,
  addGptHistoryRoutes,
  addGptRoutes,
  addMcpRoutes,
  addSkillRoutes,
  configurationPromptGetter,
  createTraceId,
  createVertexProvider,
  FileStorageService,
  GptHistory,
  getMCPTools,
  getObservabilityApp,
  isVertexModelAllowed,
  listEnabledVertexModels,
  listGeminiApiModels,
  MCPService,
  normalizeVertexModelId,
  TemperaturePresets,
  type TerrenoVertexProvider,
  toHarnessTools,
  verifyVertexModelsEnabled,
} from "@terreno/ai";
import {type AnyHarnessToolDefinition, defineTool, type Harness} from "@terreno/ai/harness";
import type {ModelRouterOptions, TerrenoUserModel, User} from "@terreno/api";
import {
  APIError,
  asyncHandler,
  authenticateMiddleware,
  createOpenApiBuilder,
  logger,
  modelRouter,
  Permissions,
} from "@terreno/api";
import type {LanguageModel, Tool} from "ai";
import {tool, zodSchema} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import {Types} from "mongoose";
import {PDFDocument, rgb, StandardFonts} from "pdf-lib";
import {z} from "zod";
import {exampleUiBlocksOptions} from "../ai/hostActions";
import {createFindPhotosTool, createTodoStatsTool} from "../ai/tools";
import {getChatCredentials} from "../harness/chatCredentials";
import {AppConfiguration} from "../models/appConfiguration";
import {User as UserModel} from "../models/user";
import type {UserDocument} from "../types/models/userTypes";
import {createDemoAgentService} from "./demoAgent";
import {fileUploadsEnabledForRequest} from "./fileUploads";
import {createTodoTools, todoToolApprovals} from "./todoTools";

/** A provider that creates language models from model IDs. */
type AIProvider = (modelId: string) => LanguageModel;

type GptRouteOptions = Parameters<typeof addGptRoutes>[1];

/** The subset of @ai-sdk/google we use (loaded dynamically). */
interface GoogleModule {
  createGoogleGenerativeAI: (opts: {apiKey: string}) => AIProvider;
  google: AIProvider;
}

let aiServiceInstance: AIService | undefined;
let mcpServiceInstance: MCPService | undefined;
let fileStorageServiceInstance: FileStorageService | undefined;

export const getFileStorageService = (): FileStorageService | undefined =>
  fileStorageServiceInstance;

export const setFileStorageService = (service: FileStorageService | undefined): void => {
  fileStorageServiceInstance = service;
};

const getGoogleModule = (): GoogleModule | undefined => {
  try {
    return require("@ai-sdk/google") as GoogleModule;
  } catch {
    return undefined;
  }
};

const DEFAULT_MODEL = "gemini-3.8-flash";
/** Nano Banana Pro, the chat app's `generate_image` model on Vertex and on Gemini keys. */
const IMAGE_MODEL_ID = "gemini-3-pro-image";
/** Nano Banana 2.1, offered in the chat model picker for image replies. */
const NANO_BANANA_MODEL_ID = "gemini-nano-banana-2.1";

/**
 * Curated fallback chat models, used only when the live Google model listing cannot be retrieved
 * (no provider/API key configured, or the request failed). Kept to current Gemini 4 and 3 models,
 * plus Nano Banana for image replies, so the picker never offers retired models.
 */
const DEFAULT_CHAT_MODEL_IDS = [
  "gemini-3.8-flash",
  "gemini-4-neon",
  // Google deprecated Argon: from 2026-12-15 requests to it route to gemini-4-carbon.
  "gemini-4-argon",
  "gemini-3.5-flash-lite",
  "gemini-3.1-pro-preview",
  NANO_BANANA_MODEL_ID,
];

interface SelectableModel {
  label: string;
  value: string;
}

/** Derive a human-friendly label from a model id, e.g. "gemini-2.5-flash" -> "Gemini 2.5 Flash". */
const prettifyModelId = (id: string): string =>
  id
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");

const toSelectableModel = (id: string): SelectableModel => ({
  label: prettifyModelId(id),
  value: id,
});

/**
 * Parse the optional GOOGLE_VERTEX_ALLOWED_MODELS env var (comma-separated). When unset/empty, all
 * Vertex models are permitted (the default).
 */
const getAllowedVertexModels = (): string[] | undefined => {
  const raw = process.env.GOOGLE_VERTEX_ALLOWED_MODELS;
  if (!raw) {
    return undefined;
  }
  const models = raw
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return models.length > 0 ? models : undefined;
};

let vertexProviderInstance: TerrenoVertexProvider | undefined;

/**
 * Resolve the Vertex AI (Gemini Enterprise Agent Platform, formerly Vertex AI) provider. Uses
 * Application Default Credentials and honors an optional GOOGLE_VERTEX_ALLOWED_MODELS allow-list.
 * Only a successfully created provider is cached, so a later call can retry if config/SDK
 * become available.
 */
const getVertexProvider = (): TerrenoVertexProvider | undefined => {
  if (vertexProviderInstance) {
    return vertexProviderInstance;
  }
  vertexProviderInstance = createVertexProvider({
    allowedModels: getAllowedVertexModels(),
    location: process.env.GOOGLE_VERTEX_LOCATION,
    project: process.env.GOOGLE_VERTEX_PROJECT,
  });
  return vertexProviderInstance;
};

/** Drops the cached Vertex provider so tests can change the Vertex env vars between cases. */
export const resetVertexProviderForTests = (): void => {
  vertexProviderInstance = undefined;
};

/** Pick a default model that respects the configured allow-list. */
const resolveDefaultVertexModel = (provider: TerrenoVertexProvider): string => {
  if (provider.isModelAllowed(DEFAULT_MODEL)) {
    return DEFAULT_MODEL;
  }
  return provider.allowedModels?.[0] ?? DEFAULT_MODEL;
};

/**
 * The model a chat starts on when its prompt names none: the default the Vertex allow-list
 * permits, or the Gemini API default. The legacy `AIService` and the durable chat agent both
 * start from this, so a prompt without a model gets the same model on either engine.
 */
export const defaultChatModelId = (): string => {
  const vertexProvider = getVertexProvider();
  return vertexProvider ? resolveDefaultVertexModel(vertexProvider) : DEFAULT_MODEL;
};

/**
 * Whether `/gpt/prompt` may store a chat's model: a Gemini model id (the picker offers only Gemini
 * models, from Google's list or the curated fallback) that the Vertex allow-list, when set, names.
 * Anything else is a 400 before it is saved, so one bad pick cannot break the chat's later turns.
 */
export const isExampleChatModelAllowed = (modelId: string): boolean =>
  modelId.startsWith("gemini-") && isVertexModelAllowed(modelId, getAllowedVertexModels());

/**
 * Verify configured allow-listed Vertex models are enabled/available for the project using the
 * Gemini Enterprise Agent Platform (Vertex AI) APIs. Logs results; never throws so startup is safe.
 */
const verifyAllowedVertexModels = async (provider: TerrenoVertexProvider): Promise<void> => {
  if (!provider.allowedModels || provider.allowedModels.length === 0) {
    return;
  }
  try {
    const result = await verifyVertexModelsEnabled({
      location: provider.location,
      models: provider.allowedModels,
      project: provider.project,
    });
    if (!result.checked) {
      logger.warn(
        "Could not verify configured Vertex models against the Gemini Enterprise Agent Platform APIs (missing credentials or network)."
      );
      return;
    }
    if (result.unavailable.length > 0) {
      logger.error(
        `Configured Vertex models are not enabled/available for project ${provider.project}: ${result.unavailable.join(
          ", "
        )}`
      );
      return;
    }
    logger.info(
      `Verified ${result.available.length} configured Vertex model(s) are enabled for project ${provider.project}.`
    );
  } catch (error) {
    logger.warn(`Vertex model verification skipped: ${(error as Error).message}`);
  }
};

/**
 * List the models actually available from Google for the configured provider: the Vertex / Gemini
 * Enterprise Agent Platform enabled-models list when Vertex is configured, otherwise the Gemini
 * Developer API models list for the configured API key. Returns `undefined` when no provider/key is
 * configured or the listing could not be retrieved.
 */
const listGoogleModels = async (): Promise<string[] | undefined> => {
  const vertexProvider = getVertexProvider();
  if (vertexProvider) {
    return listEnabledVertexModels({
      location: vertexProvider.location,
      project: vertexProvider.project,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    return listGeminiApiModels({apiKey});
  }

  return undefined;
};

/**
 * Resolve the chat models to offer in the picker. The source of truth is Google's live model list.
 * When the backend configures an acceptable allow-list, it is returned (narrowed to the models
 * Google reports as available, when that list is retrievable). Otherwise the full Google model list
 * is returned. Falls back to a small curated set only when Google can't be reached.
 */
const listAvailableModels = async (): Promise<SelectableModel[]> => {
  const allowed = getAllowedVertexModels();
  const available = await listGoogleModels();

  // Backend specified an acceptable allow-list: return it, narrowed to what Google reports as
  // available when we could retrieve that list.
  if (allowed && allowed.length > 0) {
    if (available && available.length > 0) {
      const availableSet = new Set(available.map(normalizeVertexModelId));
      const filtered = allowed.filter((id) => availableSet.has(normalizeVertexModelId(id)));
      return (filtered.length > 0 ? filtered : allowed).map(toSelectableModel);
    }
    return allowed.map(toSelectableModel);
  }

  // No allow-list: expose the full list of models from Google.
  if (available && available.length > 0) {
    return available.map(toSelectableModel);
  }

  // Google listing unavailable: no Vertex project and no Gemini API key are configured, so we can't
  // ask Google which models exist. Surface a curated current set and explain how to get the full,
  // live list (which is the only way newer models like 3.x appear — they must exist for the key).
  logger.info(
    "/ai/models: no GOOGLE_VERTEX_PROJECT or GEMINI_API_KEY configured; returning the curated " +
      "fallback model set. Configure a Gemini API key or Vertex project to serve Google's live " +
      "model list."
  );
  return DEFAULT_CHAT_MODEL_IDS.map(toSelectableModel);
};

const disabledCrud = {
  create: [],
  delete: [],
  list: [],
  read: [],
  update: [],
};

/**
 * Named collection action so GET `/ai/models` is registered through modelRouter,
 * not `router.get`.
 */
export const aiModelsRouter = modelRouter("/ai", GptHistory, {
  collectionActions: {
    models: {
      handler: async () => {
        const models = await listAvailableModels();
        return {models};
      },
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
      summary: "List selectable AI chat models",
      tag: "ai",
    },
  },
  permissions: disabledCrud,
});

/** Replaces the cached server AIService; `undefined` makes the next call re-read the environment. */
export const setAiService = (service: AIService | undefined): void => {
  aiServiceInstance = service;
};

export const getAiService = (): AIService | undefined => {
  if (aiServiceInstance) {
    return aiServiceInstance;
  }

  // Prefer Vertex AI / Gemini Enterprise Agent Platform (uses Application Default Credentials)
  const vertexProvider = getVertexProvider();
  if (vertexProvider) {
    aiServiceInstance = new AIService({
      model: vertexProvider.languageModel(defaultChatModelId()),
    });
    return aiServiceInstance;
  }

  // Fall back to Gemini API key
  const google = getGoogleModule();
  if (!google) {
    return undefined;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return undefined;
  }

  const provider = google.createGoogleGenerativeAI({apiKey});
  aiServiceInstance = new AIService({
    model: provider(defaultChatModelId()),
  });
  return aiServiceInstance;
};

/** Create a LanguageModel on the server side (Vertex AI / Gemini Enterprise Agent Platform or Gemini API key). Returns undefined if no provider is configured (falls through to demo mode). Throws if the requested model is not in the configured allow-list. */
export const createServerModel = (modelId?: string) => {
  const vertexProvider = getVertexProvider();
  if (vertexProvider) {
    return vertexProvider.languageModel(modelId ?? resolveDefaultVertexModel(vertexProvider));
  }

  const google = getGoogleModule();
  const apiKey = process.env.GEMINI_API_KEY;
  if (google && apiKey) {
    const provider = google.createGoogleGenerativeAI({apiKey});
    return provider(modelId ?? DEFAULT_MODEL);
  }

  return undefined;
};

/** Create a LanguageModel from a per-request API key (always uses Gemini API). */
export const createModelFromKey = (apiKey: string, modelId?: string) => {
  const google = getGoogleModule();
  if (!google) {
    throw new APIError({status: 500, title: "Missing @ai-sdk/google dependency."});
  }
  const provider = google.createGoogleGenerativeAI({apiKey});
  return provider(modelId ?? DEFAULT_MODEL);
};

const getMcpService = (): MCPService | undefined => {
  if (mcpServiceInstance) {
    return mcpServiceInstance;
  }

  const mcpUrl = process.env.MCP_SERVER_URL;
  if (!mcpUrl) {
    return undefined;
  }

  mcpServiceInstance = new MCPService([
    {
      name: "default",
      transport: {type: "sse", url: mcpUrl},
    },
  ]);

  // Connect asynchronously - don't block startup
  void mcpServiceInstance.connect();
  return mcpServiceInstance;
};

const initFileStorageService = (): FileStorageService | undefined => {
  if (fileStorageServiceInstance) {
    return fileStorageServiceInstance;
  }

  const gcsBucket = process.env.GCS_BUCKET;
  if (!gcsBucket) {
    return undefined;
  }

  fileStorageServiceInstance = new FileStorageService({bucketName: gcsBucket});
  return fileStorageServiceInstance;
};

const PDF_PAGE_WIDTH = 612;
const PDF_PAGE_HEIGHT = 792;
const PDF_MARGIN = 72;
const PDF_CONTENT_WIDTH = PDF_PAGE_WIDTH - 2 * PDF_MARGIN;
const PDF_FONT_SIZE = 12;
const PDF_TITLE_SIZE = 24;
const PDF_HEADING_SIZE = 16;
const PDF_LINE_HEIGHT = PDF_FONT_SIZE * 1.5;

const generatePdfBytes = async ({
  title,
  content,
  author,
}: {
  title: string;
  content: string;
  author?: string;
}): Promise<Uint8Array> => {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(title);
  if (author) {
    pdfDoc.setAuthor(author);
  }

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  let page = pdfDoc.addPage([PDF_PAGE_WIDTH, PDF_PAGE_HEIGHT]);
  let y = PDF_PAGE_HEIGHT - PDF_MARGIN;

  const ensureSpace = (needed: number): void => {
    if (y - needed < PDF_MARGIN) {
      page = pdfDoc.addPage([PDF_PAGE_WIDTH, PDF_PAGE_HEIGHT]);
      y = PDF_PAGE_HEIGHT - PDF_MARGIN;
    }
  };

  const drawWrappedText = (
    text: string,
    textFont: typeof font,
    fontSize: number,
    lineHeight: number
  ): void => {
    const words = text.split(" ");
    let line = "";

    for (const word of words) {
      const testLine = line ? `${line} ${word}` : word;
      const width = textFont.widthOfTextAtSize(testLine, fontSize);

      if (width > PDF_CONTENT_WIDTH && line) {
        ensureSpace(lineHeight);
        page.drawText(line, {
          color: rgb(0, 0, 0),
          font: textFont,
          size: fontSize,
          x: PDF_MARGIN,
          y,
        });
        y -= lineHeight;
        line = word;
      } else {
        line = testLine;
      }
    }

    if (line) {
      ensureSpace(lineHeight);
      page.drawText(line, {color: rgb(0, 0, 0), font: textFont, size: fontSize, x: PDF_MARGIN, y});
      y -= lineHeight;
    }
  };

  // Title
  ensureSpace(PDF_TITLE_SIZE + PDF_LINE_HEIGHT);
  const titleWidth = boldFont.widthOfTextAtSize(title, PDF_TITLE_SIZE);
  page.drawText(title, {
    color: rgb(0, 0, 0),
    font: boldFont,
    size: PDF_TITLE_SIZE,
    x: Math.max(PDF_MARGIN, (PDF_PAGE_WIDTH - titleWidth) / 2),
    y,
  });
  y -= PDF_TITLE_SIZE + PDF_LINE_HEIGHT;

  // Content - split by double newlines for paragraphs
  const paragraphs = content.split("\n");
  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      y -= PDF_LINE_HEIGHT * 0.5;
      continue;
    }

    // Detect markdown-style headings
    if (trimmed.startsWith("## ")) {
      y -= PDF_LINE_HEIGHT * 0.5;
      ensureSpace(PDF_HEADING_SIZE + PDF_LINE_HEIGHT);
      drawWrappedText(trimmed.slice(3), boldFont, PDF_HEADING_SIZE, PDF_HEADING_SIZE * 1.4);
      y -= PDF_LINE_HEIGHT * 0.3;
      continue;
    }
    if (trimmed.startsWith("# ")) {
      y -= PDF_LINE_HEIGHT * 0.5;
      ensureSpace(PDF_TITLE_SIZE + PDF_LINE_HEIGHT);
      drawWrappedText(trimmed.slice(2), boldFont, PDF_TITLE_SIZE * 0.8, PDF_TITLE_SIZE);
      y -= PDF_LINE_HEIGHT * 0.3;
      continue;
    }

    // Bullet points
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      ensureSpace(PDF_LINE_HEIGHT);
      page.drawText("•", {color: rgb(0, 0, 0), font, size: PDF_FONT_SIZE, x: PDF_MARGIN, y});
      const bulletText = trimmed.slice(2);
      const savedY = y;
      const bulletIndent = 15;
      const origWidth = PDF_CONTENT_WIDTH;
      // Draw indented text manually
      const bulletWords = bulletText.split(" ");
      let line = "";
      for (const word of bulletWords) {
        const testLine = line ? `${line} ${word}` : word;
        const width = font.widthOfTextAtSize(testLine, PDF_FONT_SIZE);
        if (width > origWidth - bulletIndent && line) {
          ensureSpace(PDF_LINE_HEIGHT);
          page.drawText(line, {
            color: rgb(0, 0, 0),
            font,
            size: PDF_FONT_SIZE,
            x: PDF_MARGIN + bulletIndent,
            y,
          });
          y -= PDF_LINE_HEIGHT;
          line = word;
        } else {
          line = testLine;
        }
      }
      if (line) {
        if (y === savedY) {
          // First line of bullet, draw next to bullet character
          page.drawText(line, {
            color: rgb(0, 0, 0),
            font,
            size: PDF_FONT_SIZE,
            x: PDF_MARGIN + bulletIndent,
            y,
          });
          y -= PDF_LINE_HEIGHT;
        } else {
          ensureSpace(PDF_LINE_HEIGHT);
          page.drawText(line, {
            color: rgb(0, 0, 0),
            font,
            size: PDF_FONT_SIZE,
            x: PDF_MARGIN + bulletIndent,
            y,
          });
          y -= PDF_LINE_HEIGHT;
        }
      }
      continue;
    }

    drawWrappedText(trimmed, font, PDF_FONT_SIZE, PDF_LINE_HEIGHT);
    y -= PDF_LINE_HEIGHT * 0.3;
  }

  return pdfDoc.save();
};

/**
 * The Nano Banana model for one chat turn: the chat's `x-ai-api-key` (bring-your-own-key users
 * keep image generation), else Vertex when the image model is allow-listed, else
 * `GEMINI_API_KEY`. `undefined` leaves `generate_image` out of the turn.
 */
export const resolveImageModel = ({
  apiKey,
  modelId,
  req,
}: {
  apiKey?: string;
  modelId: string;
  req?: express.Request;
}): LanguageModel | undefined => {
  // A durable chat turn has no request; it passes the chat's held key instead.
  const requestApiKey = apiKey ?? req?.header("x-ai-api-key");
  if (requestApiKey) {
    return createModelFromKey(requestApiKey, modelId);
  }
  const vertexProvider = getVertexProvider();
  if (vertexProvider?.isModelAllowed(modelId)) {
    return vertexProvider.languageModel(modelId);
  }
  const serverApiKey = process.env.GEMINI_API_KEY;
  return serverApiKey ? createModelFromKey(serverApiKey, modelId) : undefined;
};

const GENERATE_PDF_DESCRIPTION =
  "Generate a PDF document. ONLY use this tool when the user explicitly asks to create or generate a PDF file. Do NOT use for regular text questions. Use markdown-style formatting in content: # for main headings, ## for subheadings, - for bullet points, and blank lines between paragraphs.";

const createPerRequestTools = (req: express.Request): Record<string, Tool> => {
  const user = req.user as UserDocument | undefined;
  const tools: Record<string, Tool> = {
    ...getMCPTools(req.user as User | undefined),
    ...createTodoTools({userId: user?._id}),
    ...createTodoStatsTool({
      historyId: typeof req.body?.historyId === "string" ? req.body.historyId : undefined,
      userId: user?._id,
    }),
    ...createFindPhotosTool(),
  };

  const apiKey = req.headers["x-ai-api-key"] as string | undefined;
  tools.generate_joke = createJokeGeneratorTool({
    apiKey,
    sessionId: req.header("x-ai-session-id"),
    userId: user?._id,
  });

  return tools;
};

/**
 * The per-user chat tools for a chat on the durable engine. A turn can resume on another
 * process, so they are built from the chat owner (loaded by id), never from an HTTP request. They
 * match the legacy per-request tools: the owner's MCP tools (admin-only ones for an admin), the
 * todo tools, and `generate_joke` with the key, sensitivity and session of the turn that made each
 * call.
 */
export const createConversationTools = async ({
  historyId,
  sessionIdOf,
  userId,
}: {
  historyId: string;
  sessionIdOf: (toolCallId: string) => Promise<string | undefined>;
  userId: string;
}): Promise<ReadonlyArray<AnyHarnessToolDefinition>> => {
  // Read through the framework's user-model type, as the MCP server loads its caller, so the
  // MCP tools get the owner's whole document as the `User` they check permissions on.
  const users: TerrenoUserModel = UserModel;
  const owner: User | null = await users.findById(userId);
  return [
    ...toHarnessTools(
      {
        ...(owner ? getMCPTools(owner) : {}),
        ...createTodoTools({userId}),
        ...createTodoStatsTool({historyId, userId}),
        ...createFindPhotosTool(),
      },
      {isApprovalEnabled: true}
    ),
    createConversationJokeTool({sessionIdOf, userId}),
  ];
};

/** What `generate_joke` takes, the same on both engines. */
const jokeParameters = z.object({
  style: z
    .string()
    .optional()
    .describe("Style of joke: witty, pun, dad joke, dark, absurdist, etc."),
  topic: z.string().describe("What the joke should be about"),
});

const JOKE_DESCRIPTION =
  "Generate a joke about any topic. Uses the joke-generator observability prompt when it exists, otherwise a built-in prompt.";

/**
 * `generate_joke` for a durable chat: a harness tool, so each call reads what the harness binds
 * to the turn that made it from its `HarnessToolApi`: the turn's key (`api.apiKey`, set when the
 * chat runs on the caller's pasted `x-ai-api-key`, so the server's credentials are never used for
 * it) and whether the chat is sensitive (`api.sensitive`, passed on to the model call). The turn's
 * session (`x-ai-session-id`) comes from `sessionIdOf`.
 */
export const createConversationJokeTool = ({
  buildJokeTool = createJokeGeneratorTool,
  sessionIdOf,
  userId,
}: {
  buildJokeTool?: typeof createJokeGeneratorTool;
  sessionIdOf?: (toolCallId: string) => Promise<string | undefined>;
  userId: string;
}): AnyHarnessToolDefinition =>
  defineTool({
    description: JOKE_DESCRIPTION,
    execute: async (input: z.infer<typeof jokeParameters>, api) => {
      const sessionId = await sessionIdOf?.(api.toolCallId);
      const run = buildJokeTool({
        ...(api.apiKey ? {apiKey: api.apiKey} : {}),
        ...(api.sensitive ? {sensitive: true} : {}),
        ...(sessionId ? {sessionId} : {}),
        userId: new Types.ObjectId(userId),
      }) as Tool<z.infer<typeof jokeParameters>, unknown>;
      return run.execute?.(input, {
        abortSignal: api.signal,
        messages: await api.loadMessages(),
        toolCallId: api.toolCallId,
      });
    },
    name: "generate_joke",
    parameters: jokeParameters,
  }) as unknown as AnyHarnessToolDefinition;

const pdfTool = tool({
  description: GENERATE_PDF_DESCRIPTION,
  execute: async ({title, content, author}: {title: string; content: string; author?: string}) => {
    const pdfBytes = await generatePdfBytes({author, content, title});
    const base64 = Buffer.from(pdfBytes).toString("base64");
    const sanitizedTitle = title.replace(/[^a-zA-Z0-9-_ ]/g, "").replace(/\s+/g, "_");
    const sizeKb = Math.round(pdfBytes.length / 1024);
    return {
      description: `Generated PDF document: "${title}" (${sizeKb}KB)`,
      fileData: `data:application/pdf;base64,${base64}`,
      filename: `${sanitizedTitle}.pdf`,
      mimeType: "application/pdf",
    };
  },
  inputSchema: zodSchema(
    z.object({
      author: z.string().optional().describe("Author name for PDF metadata"),
      content: z
        .string()
        .describe(
          "The document content. Use # for headings, ## for subheadings, - for bullet points, and blank lines between paragraphs."
        ),
      title: z.string().describe("Title displayed at the top of the PDF"),
    })
  ),
});
// toModelOutput is an internal AI SDK property for tool output → model message conversion
(pdfTool as Record<string, unknown>).toModelOutput = ({
  output,
}: {
  output: Record<string, unknown>;
}) => [{text: (output.description as string) ?? "PDF generated.", type: "text"}];

const JOKE_FALLBACK_SYSTEM_PROMPT =
  "You are a witty comedian. Tell a short, clever joke in 1-3 sentences. Be funny and concise.";
const EXAMPLE_SUMMARIZE_PROMPT_NAME = "example-summarize";

const JOKE_PROMPT_NAME = "joke-generator";

/**
 * Joke tool that reads the production `joke-generator` registry prompt, so its calls show up as
 * traces for that prompt. Falls back to a built-in prompt when the registry has no version.
 */
export const createJokeGeneratorTool = ({
  aiService,
  apiKey,
  sensitive,
  sessionId,
  userId,
}: {
  aiService?: AIService;
  /** The caller's key: when set, the joke runs on it and never on the server's credentials. */
  apiKey?: string;
  /** The chat is sensitive: the joke's model call keeps its prompt and reply out of traces. */
  sensitive?: boolean;
  sessionId?: string;
  userId?: UserDocument["_id"];
}): Tool => {
  return tool({
    description: JOKE_DESCRIPTION,
    execute: async ({topic, style}: {topic: string; style?: string}) => {
      const svc =
        aiService ?? (apiKey ? new AIService({model: createModelFromKey(apiKey)}) : getAiService());
      if (!svc) {
        return {joke: `Why did the developer quit? Because they couldn't find their ${topic}!`};
      }
      const registered = await getObservabilityApp()?.promptRegistry?.get({
        label: "production",
        name: JOKE_PROMPT_NAME,
      });
      const joke = await svc.generateText({
        prompt: `Tell me a ${style ?? "witty"} joke about: ${topic}`,
        sessionId,
        ...(sensitive ? {sensitive: true} : {}),
        temperature: 1.2,
        userId,
        ...(registered
          ? {promptLabel: "production", promptName: JOKE_PROMPT_NAME}
          : {systemPrompt: JOKE_FALLBACK_SYSTEM_PROMPT}),
      });
      return {joke: joke.trim()};
    },
    inputSchema: zodSchema(jokeParameters),
  }) as Tool;
};

// Sample tools for demo purposes
const getDemoTools = (): Record<string, Tool> => {
  const tools: Record<string, Tool> = {
    generate_pdf: pdfTool,
    get_current_time: tool({
      description: "Get the current date and time",
      execute: async ({timezone}: {timezone?: string}) => {
        const now = DateTime.now().setZone(timezone ?? "UTC");
        if (!now.isValid) {
          throw new APIError({status: 400, title: `Invalid timezone: ${timezone}`});
        }
        return {
          time: now.setLocale("en-US").toLocaleString(DateTime.DATETIME_FULL_WITH_SECONDS),
          timezone: timezone ?? "UTC",
        };
      },
      inputSchema: zodSchema(
        z.object({
          timezone: z.string().optional().describe("IANA timezone name (e.g., America/New_York)"),
        })
      ),
    }),
  };
  return tools;
};

export const addAiRoutes = (
  router: express.Router,
  // noExplicitAny: ModelRouterOptions generic varies per downstream caller
  // biome-ignore lint/suspicious/noExplicitAny: ModelRouterOptions generic varies per downstream caller
  options?: Partial<ModelRouterOptions<any>>,
  {harness}: {harness?: Harness} = {}
): void => {
  const aiService = getAiService();
  const mcpService = getMcpService();
  const fileStorageService = initFileStorageService();

  // Verify any configured Vertex model allow-list is enabled/available via the Google APIs.
  const vertexProvider = getVertexProvider();
  if (vertexProvider) {
    void verifyAllowedVertexModels(vertexProvider);
  }

  router.post("/ai/example-summarize", [
    authenticateMiddleware(),
    createOpenApiBuilder(options ?? {})
      .withTags(["ai", "observability"])
      .withSummary("Run the seeded observability summarization prompt")
      .withRequestBody({
        text: {type: "string"},
      })
      .withResponse(200, {
        data: {
          properties: {
            output: {type: "string"},
            traceId: {
              description: "Trace id of this run, for POST /ai/observability/traces/{id}/feedback",
              type: "string",
            },
          },
          type: "object",
        },
      })
      .build(),
    asyncHandler(async (req, res) => {
      const requestApiKey = req.header("x-ai-api-key");
      // Without a server model or the user's key, the scripted demo model keeps the
      // summarize → trace → feedback loop runnable (as chat does).
      const effectiveAiService =
        aiService ??
        (requestApiKey
          ? new AIService({model: createModelFromKey(requestApiKey)})
          : createDemoAgentService());
      const text = (req.body as {text?: string}).text?.trim();
      if (!text) {
        throw new APIError({status: 400, title: "text is required"});
      }
      const traceId = createTraceId();
      const output = await effectiveAiService.generateText({
        prompt: text,
        promptLabel: "production",
        promptName: EXAMPLE_SUMMARIZE_PROMPT_NAME,
        sessionId: req.header("x-ai-session-id"),
        temperature: TemperaturePresets.LOW,
        traceId,
        userId: req.user?._id,
      });
      return res.json({data: {output, traceId}});
    }),
  ]);

  if (!aiService) {
    logger.info(
      "No AI model configured (GEMINI_API_KEY or GOOGLE_VERTEX_PROJECT); chat uses the scripted " +
        "Terreno demo agent unless a request sends x-ai-api-key."
    );
  }

  const chat: GptRouteOptions = {
    aiService: aiService ?? createDemoAgentService(),
    asks: {approvals: todoToolApprovals},
    createModelFn: createModelFromKey,
    ...(harness
      ? {
          conversationCredentials: getChatCredentials(),
          createConversationTools,
          harness,
        }
      : {
          createRequestTools:
            createPerRequestTools as unknown as GptRouteOptions["createRequestTools"],
        }),
    createServerModelFn: createServerModel,
    defaultSystemPrompt: configurationPromptGetter(AppConfiguration, "ai.systemPrompt"),
    isModelAllowed: isExampleChatModelAllowed,
    ...(fileStorageService ? {fileStorageService} : {}),
    demoMode: !aiService,
    fileUploadsEnabled: fileUploadsEnabledForRequest,
    imageGeneration: {
      model: resolveImageModel,
      modelId: IMAGE_MODEL_ID,
      stylePrompt: configurationPromptGetter(AppConfiguration, "ai.imageStylePrompt"),
    },
    maxSteps: 5,
    mcpService,
    openApiOptions: options,
    skills: true,
    systemPromptName: "chat-assistant",
    toolChoice: "auto",
    tools: getDemoTools() as unknown as GptRouteOptions["tools"],
    // The deterministic chat model answers in plain text, which block validation would "repair"
    // through the scripted demo agent; its runs leave blocks off.
    uiBlocks: process.env.CHAT_DEMO_MODEL === "true" ? undefined : exampleUiBlocksOptions,
  };
  addGptHistoryRoutes(router, {...options, chat});
  addGptRoutes(router, chat);
  if (!chat.uiBlocks) {
    // The demo model's turns write no blocks, but a block document already stored in a chat
    // (seeded, or from a real model) still runs its callbacks.
    addGptActionRoutes(router, {...chat, uiBlocks: exampleUiBlocksOptions});
  }
  // A getter, like the file routes, so skill files follow GCS configured at runtime.
  addSkillRoutes(router, {fileStorageService: initFileStorageService, openApiOptions: options});
  // Always mounted so the routes are in OpenAPI and pick up GCS configured at runtime from
  // Profile settings; they answer 503 until storage is configured.
  addFileRoutes(router, {
    fileStorageService: initFileStorageService,
    fileUploadsEnabled: fileUploadsEnabledForRequest,
    gcsBucket: process.env.GCS_BUCKET ?? "",
    openApiOptions: options,
  });

  if (mcpService) {
    addMcpRoutes(router, {mcpService, openApiOptions: options});
  }
};
