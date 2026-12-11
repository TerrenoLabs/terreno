import {
  type AskValidationError,
  askResponseSchema,
  type Block,
  type BlockAction,
  type BlocksDocument,
  parseBlocksPartial,
} from "@terreno/blocks";
import {DateTime} from "luxon";
import React, {memo, useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  Image as RNImage,
  ScrollView,
  type ScrollViewInstance,
  type TextInputInstance,
  type TextInstance,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";

import {AttachmentPreview} from "./AttachmentPreview";
import {AskCard} from "./asks/AskCard";
import type {AskFilesResolver} from "./asks/askFileRefs";
import type {AskSubmitHandler, ChatAsk} from "./asks/askTypes";
import {Box} from "./Box";
import {Button} from "./Button";
import {BlocksView} from "./blocks/BlocksView";
import type {BlocksViewProps} from "./Common";
import {DropdownMenuItem} from "./DropdownMenuItem";
import {DropdownPanel} from "./DropdownPanel";
import {FeedbackCommentField} from "./FeedbackCommentField";
import type {SelectedFile} from "./FilePickerButton";
import {FilePickerButton} from "./FilePickerButton";
import {FormContainer} from "./FormContainer";
import {Heading} from "./Heading";
import {Icon} from "./Icon";
import {IconButton} from "./IconButton";
import {LabeledCheckBox} from "./LabeledCheckBox";
import {MarkdownView} from "./MarkdownView";
import {Modal} from "./Modal";
import {isSupportedDesktopWidth} from "./ResponsiveBreakpoint";
import {SelectField} from "./SelectField";
import {Spinner} from "./Spinner";
import {Text} from "./Text";
import {TextArea} from "./TextArea";
import {TextField} from "./TextField";

// ============================================================
// Content Part Types (mirroring backend types for rendering)
// ============================================================

export interface TextContentPart {
  type: "text";
  text: string;
}

export interface ImageContentPart {
  type: "image";
  url: string;
  mimeType?: string;
}

export interface FileContentPart {
  type: "file";
  url: string;
  filename?: string;
  mimeType: string;
  /** The file can no longer be downloaded (its stored bytes expired); it shows as expired. */
  expired?: boolean;
}

export type MessageContentPart = TextContentPart | ImageContentPart | FileContentPart;

// ============================================================
// Tool Call Types
// ============================================================

export interface ToolCallInfo {
  args: Record<string, unknown>;
  toolCallId: string;
  toolName: string;
}

export interface ToolResultInfo {
  result: unknown;
  toolCallId: string;
  toolName: string;
}

/** What `toolLabel` receives. `result` is set once the call's `tool-result` message arrives. */
export interface ToolLabelInput {
  args: Record<string, unknown>;
  result?: unknown;
  toolName: string;
}

// ============================================================
// Message Types
// ============================================================

export interface BlockChatEvent {
  action: BlockAction;
  blockId: string;
  elementId: string;
  messageId: string;
}

/** What `onBlockCallback` returns. `replace: "block"` swaps that block. `text` appends a message. */
export interface BlockCallbackResult {
  blocks?: Block | BlocksDocument;
  replace?: "block";
  text?: string;
}

export interface GPTChatMessage {
  /**
   * Set on a `tool-call` message when the tool call is an agent ask. The chat renders an `AskCard`
   * instead of the tool call, and hides the ask's `tool-result` message.
   */
  ask?: ChatAsk;
  /** Subtle caption under a block reply, such as "3 components". */
  blockNote?: string;
  content: string;
  /** Stable id for block actions. Falls back to the message index. */
  id?: string;
  /**
   * Set on an assistant message whose reply was stopped before it finished (Send now). The chat
   * shows a "Stopped" caption under the partial reply, even when it has no text.
   */
  isInterrupted?: boolean;
  /**
   * Set on a row the server has not saved yet, such as the reply of a stream that dropped and
   * could not resume. It shows no rating or comment controls: a rating names a saved row.
   */
  isUnsaved?: boolean;
  contentParts?: MessageContentPart[];
  rating?: "up" | "down";
  /** A comment already sent with `rating`; shows the sent state instead of the comment field. */
  ratingComment?: string;
  role: "user" | "assistant" | "system" | "tool-call" | "tool-result";
  toolCall?: ToolCallInfo;
  toolResult?: ToolResultInfo;
}

export interface GPTChatHistory {
  id: string;
  prompts: GPTChatMessage[];
  title?: string;
  updated?: string;
}

export interface MCPServerStatus {
  connected: boolean;
  name: string;
}

export interface MCPToolDetail {
  name: string;
  description?: string;
  /**
   * JSON Schema for the arguments the assistant passes. The tools list reads `properties`,
   * `required`, and each property's `type` and `description`.
   */
  inputSchema?: Record<string, unknown>;
}

export interface GPTChatProps {
  /** Errors for the last answer to each ask, keyed by tool call id, such as a 400's `fields`. */
  askErrors?: Record<string, AskValidationError[]>;
  attachments?: SelectedFile[];
  availableModels?: Array<{label: string; value: string}>;
  /**
   * Changes whenever the host opens another chat or starts a new one by its own means (a chat
   * picker outside the sidebar). A change drops the queue, so what was typed in one chat is never
   * sent in the chat the user opened. A new chat getting its first id is not such a change.
   */
  chatSession?: number | string;
  currentHistoryId?: string;
  currentMessages: GPTChatMessage[];
  geminiApiKey?: string;
  histories: GPTChatHistory[];
  /** Callback names the host will run. A callback outside this list is disabled. */
  hostActions?: readonly string[];
  /**
   * Whether the latest assistant row is a reply still being written, so its copy and rating
   * controls wait until it finishes. Defaults to `isStreaming`. Pass `false` while the host
   * prepares a prompt whose reply has not started, so the last saved reply keeps its controls.
   */
  isReplyStreaming?: boolean;
  isStreaming?: boolean;
  /**
   * True when the last turn ended in an error. Messages queued during that turn are held instead
   * of sent when the reply ends, until the user presses Send.
   */
  lastTurnFailed?: boolean;
  /** Available MCP tools to display in the tools panel. */
  mcpTools?: MCPToolDetail[];
  mcpServers?: MCPServerStatus[];
  /**
   * Called when the user answers a pending ask. The pressed control shows a loading state until
   * the returned promise settles. Without it, asks are shown but cannot be answered.
   */
  onAskSubmit?: AskSubmitHandler;
  /** `open` and `select`. `reply` calls `onSubmit`. `callback` calls `onBlockCallback`. */
  onBlockAction?: (event: BlockChatEvent) => void;
  /** Runs a callback button. The button stays loading until the promise settles. */
  onBlockCallback?: (
    event: BlockChatEvent
  ) => BlockCallbackResult | Promise<BlockCallbackResult | undefined> | undefined;
  onAttachFiles?: (files: SelectedFile[]) => void;
  onCreateHistory: () => void;
  onDeleteHistory: (id: string) => void;
  onGeminiApiKeyChange?: (key: string) => void;
  onMemoryEdit?: (memory: string) => void;
  onModelChange?: (modelId: string) => void;
  onRateFeedback?: (promptIndex: number, rating: "up" | "down" | null) => void;
  /**
   * Called with a free-text comment on a rated assistant message. When set, a comment field
   * appears under the rating buttons of every rated assistant message.
   */
  onRateComment?: (promptIndex: number, comment: string) => void | Promise<void>;
  /** Called after a passive action on an assistant message, such as a successful copy. */
  onMessageSignal?: (promptIndex: number, signal: "copied") => void;
  onRemoveAttachment?: (index: number) => void;
  onSelectHistory: (id: string) => void;
  /**
   * Stops the running reply and sends `prompt` (everything queued, then the composer text, joined
   * by a blank line) as the next turn. When set, a "Send now" button shows during a reply and
   * beside a held queue. Without it, messages typed during a reply only queue.
   */
  onSendNow?: (prompt: string) => void;
  onSubmit: (prompt: string) => void;
  onUpdateTitle?: (id: string, title: string) => void;
  /**
   * Turns the files picked for a `files` ask into the answer's refs: uploads (`{fileId}`) or data
   * URLs (`{url}`). Defaults to data URLs. Throw to keep the ask open.
   */
  resolveAskFiles?: AskFilesResolver;
  /** Loads a `ref` dataset while `uiBlocks` is on. */
  resolveDataset?: BlocksViewProps["resolveDataset"];
  /** Turns a `file:` image id into a URL while `uiBlocks` is on. */
  resolveImage?: BlocksViewProps["resolveImage"];
  selectedModel?: string;
  /**
   * Renders the history sidebar (model selector, toolbar, new chat, and the history list).
   * Defaults to true. Pass false on narrow layouts so the chat panel takes the full width; the
   * host then owns history navigation and those sidebar controls.
   */
  showHistory?: boolean;
  /**
   * Optional consumer-owned character for an empty chat. Terreno does not ship a
   * default mascot — pass an image, icon, Lottie view, or any React node. Hidden
   * once `currentMessages` is non-empty.
   */
  mascot?: React.ReactNode;
  suggestedPrompts?: string[];
  systemMemory?: string;
  testID?: string;
  /**
   * Assistant messages are whole-reply documents. A streaming message renders each finished
   * top-level block and a spinner for the block still arriving.
   */
  uiBlocks?: boolean;
  /** Renders `html` blocks in a sandboxed frame. Off until the host turns it on. */
  allowHtml?: boolean;
  /** Hostnames allowed on https image sources. Empty rejects every https image. */
  imageHosts?: readonly string[];
  /**
   * Text for a tool call row, such as "Used skill house-style". Return `undefined` to keep the
   * default tool name.
   */
  toolLabel?: (toolCall: ToolLabelInput) => string | undefined;
}

// ============================================================
// Small helper components to replace ternaries
// ============================================================

const ExpandableContent = ({
  children,
  isExpanded,
}: {
  children: React.ReactNode;
  isExpanded: boolean;
}): React.ReactElement | null => {
  if (!isExpanded) {
    return null;
  }
  return <>{children}</>;
};

/** Cap on an expanded tool call so a large result scrolls instead of stretching the transcript. */
const TOOL_BODY_MAX_HEIGHT = 240;

const formatToolPayload = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

interface ToolArgument {
  description?: string;
  name: string;
  required: boolean;
  type: string;
}

const argumentsFromSchema = (schema: Record<string, unknown> | undefined): ToolArgument[] => {
  if (!schema) {
    return [];
  }
  const properties = schema.properties;
  if (!properties || typeof properties !== "object") {
    return [];
  }
  const requiredNames = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === "string")
    : [];
  const required = new Set(requiredNames);
  return Object.entries(properties as Record<string, unknown>).map(([name, value]) => {
    const property = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    const type = typeof property.type === "string" ? property.type : "value";
    const description = typeof property.description === "string" ? property.description : undefined;
    return {description, name, required: required.has(name), type};
  });
};

const ToolPayloadText = ({value}: {value: unknown}): React.ReactElement => {
  return (
    <Text color="secondaryDark" size="sm">
      {formatToolPayload(value)}
    </Text>
  );
};

/** The `error` string of a tool result, such as `{error: "Image limit reached"}`. */
const getToolResultError = (result: unknown): string | undefined => {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const {error} = result as {error?: unknown};
  return typeof error === "string" ? error : undefined;
};

/**
 * One disclosure for a tool invocation. The call and its result share the row, and the body
 * scrolls inside a fixed height so a large payload does not stretch the transcript.
 */
const ToolTurnRow = ({
  files,
  toolCall,
  toolLabel,
  toolResult,
}: {
  /** The files a tool sent (downloads), from its result row, shown under the tool's line. */
  files?: {messageIndex: number; parts?: MessageContentPart[]};
  toolCall?: ToolCallInfo;
  toolLabel?: GPTChatProps["toolLabel"];
  toolResult?: ToolResultInfo;
}): React.ReactElement => {
  const [isExpanded, setIsExpanded] = useState(false);
  const name = toolCall?.toolName || toolResult?.toolName || "tool";
  const toolId = toolCall?.toolCallId || toolResult?.toolCallId || name;
  const isRunning = Boolean(toolCall) && !toolResult;
  const labelInput: ToolLabelInput = toolResult
    ? {args: toolCall?.args ?? {}, result: toolResult.result, toolName: name}
    : {args: toolCall?.args ?? {}, toolName: name};
  const customLabel = toolLabel?.(labelInput) || undefined;
  const label = customLabel || (isRunning ? `Running ${name}` : name);
  const error = toolResult ? getToolResultError(toolResult.result) : undefined;

  const handleToggle = useCallback((): void => {
    setIsExpanded((current) => !current);
  }, []);

  return (
    <Box testID={`gpt-tool-${toolId}`} width="100%">
      <Box
        accessibilityHint="Show or hide what this tool was given and what it returned"
        accessibilityLabel={customLabel ?? `Tool: ${name}`}
        alignItems="center"
        direction="row"
        gap={2}
        onClick={handleToggle}
        paddingY={1}
      >
        <Icon iconName={isExpanded ? "chevron-down" : "chevron-right"} size="xs" />
        <Text color="secondaryDark" size="sm" testID={`gpt-tool-call-${name}`}>
          {label}
        </Text>
      </Box>
      {files ? (
        <ContentPartsPreview
          hasContent={false}
          messageIndex={files.messageIndex}
          parts={files.parts}
        />
      ) : null}
      {error ? (
        <Box marginTop={1}>
          <Text color="error" size="sm" testID={`gpt-tool-call-error-${name}`}>
            {error}
          </Text>
        </Box>
      ) : null}
      {isExpanded ? (
        <Box color="neutralLight" marginBottom={1} rounding="md">
          <ScrollView
            nestedScrollEnabled
            style={{maxHeight: TOOL_BODY_MAX_HEIGHT}}
            testID={`gpt-tool-body-${toolId}`}
          >
            <Box gap={2} padding={2}>
              {toolCall ? (
                <Box gap={1}>
                  <Text bold color="secondaryDark" size="sm">
                    Input
                  </Text>
                  <ToolPayloadText value={toolCall.args} />
                </Box>
              ) : null}
              {toolResult ? (
                <Box gap={1}>
                  <Text bold color="secondaryDark" size="sm">
                    Result
                  </Text>
                  <ToolPayloadText value={toolResult.result} />
                </Box>
              ) : (
                <Text color="secondaryDark" size="sm">
                  Waiting for a result.
                </Text>
              )}
            </Box>
          </ScrollView>
        </Box>
      ) : null}
    </Box>
  );
};

const handleDownloadFile = (url: string, filename: string): void => {
  if (typeof window === "undefined") {
    return;
  }
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const getImageFilename = (part: ImageContentPart): string => {
  const extension = IMAGE_EXTENSIONS[part.mimeType ?? ""] ?? "png";
  return `image-${DateTime.now().toMillis()}.${extension}`;
};

// Browsers reliably accept only PNG on the clipboard, so other formats are redrawn as PNG.
const convertBlobToPng = async (blob: Blob): Promise<Blob> => {
  if (blob.type === "image/png") {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("PNG conversion failed"))));
  });
};

/** Copies the image itself (not a text placeholder) to the clipboard. */
const copyImageToClipboard = async (part: ImageContentPart): Promise<void> => {
  if (Platform.OS === "web") {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      console.warn("Copying images is not supported in this browser");
      return;
    }
    const response = await fetch(part.url);
    const png = await convertBlobToPng(await response.blob());
    await navigator.clipboard.write([new ClipboardItem({"image/png": png})]);
    return;
  }
  const Clipboard = await import("expo-clipboard");
  const base64 = part.url.startsWith("data:") ? part.url.split(",")[1] : undefined;
  if (base64) {
    await Clipboard.setImageAsync(base64);
  } else {
    await Clipboard.setStringAsync(part.url);
  }
};

const MessageContentParts = ({
  messageIndex,
  parts,
}: {
  messageIndex: number;
  parts: Array<{index: number; part: MessageContentPart}>;
}): React.ReactElement => {
  return (
    <Box gap={2}>
      {parts.map(({index, part}) => {
        if (part.type === "image") {
          return (
            <RNImage
              key={`content-${index}`}
              resizeMode="contain"
              source={{uri: part.url}}
              style={{borderRadius: 12, height: 320, maxWidth: "100%", width: "100%"}}
              testID={`gpt-message-image-${messageIndex}-${index}`}
            />
          );
        }
        if (part.type === "file") {
          const hasDownloadableUrl =
            !part.expired && (part.url?.startsWith("data:") || part.url?.startsWith("http"));
          const filename = part.filename ?? "File";
          const isPdf = part.mimeType === "application/pdf";
          const iconName = isPdf ? "file-pdf" : "file";

          if (hasDownloadableUrl) {
            return (
              <Box
                accessibilityHint="Download this file"
                accessibilityLabel={`File: ${filename}`}
                alignItems="center"
                border="default"
                direction="row"
                gap={1}
                key={`content-${index}`}
                onClick={() => handleDownloadFile(part.url, filename)}
                padding={2}
                rounding="md"
                testID={`gpt-message-file-${messageIndex}-${index}`}
              >
                <Icon iconName={iconName} size="sm" />
                <Text size="sm">{filename}</Text>
                <Icon iconName="download" size="xs" />
              </Box>
            );
          }

          return (
            <Box
              accessibilityLabel={
                part.expired ? `File: ${filename}, download expired` : `File: ${filename}`
              }
              alignItems="center"
              border="default"
              direction="row"
              gap={1}
              key={`content-${index}`}
              padding={2}
              rounding="md"
              testID={`gpt-message-file-${messageIndex}-${index}`}
            >
              <Icon iconName={iconName} size="sm" />
              <Text size="sm">{filename}</Text>
              {part.expired ? (
                <Text
                  color="secondaryLight"
                  size="sm"
                  testID={`gpt-message-file-expired-${messageIndex}-${index}`}
                >
                  Download expired
                </Text>
              ) : null}
            </Box>
          );
        }
        return null;
      })}
    </Box>
  );
};

const MCPServerList = ({servers}: {servers: MCPServerStatus[]}): React.ReactElement => {
  return (
    <Box border="default" marginTop={1} padding={2} position="absolute" rounding="md">
      {servers.map((server) => (
        <Box alignItems="center" direction="row" gap={1} key={server.name} padding={1}>
          <Box
            color={server.connected ? "success" : "error"}
            height={6}
            rounding="circle"
            width={6}
          />
          <Text size="sm">{server.name}</Text>
        </Box>
      ))}
    </Box>
  );
};

const MCPStatusIndicator = ({servers}: {servers: MCPServerStatus[]}): React.ReactElement => {
  const [showList, setShowList] = useState(false);
  const connectedCount = servers.filter((s) => s.connected).length;

  return (
    <Box>
      <Box
        accessibilityHint="Show MCP server list"
        accessibilityLabel="MCP server status"
        alignItems="center"
        direction="row"
        gap={1}
        onClick={() => setShowList(!showList)}
      >
        <Box
          color={connectedCount > 0 ? "success" : "error"}
          height={8}
          rounding="circle"
          width={8}
        />
        <Text color="secondaryDark" size="sm">
          {connectedCount}/{servers.length} MCP
        </Text>
      </Box>
      <ExpandableContent isExpanded={showList}>
        <MCPServerList servers={servers} />
      </ExpandableContent>
    </Box>
  );
};

const SidebarModelSelector = ({
  availableModels,
  onModelChange,
  selectedModel,
}: {
  availableModels?: Array<{label: string; value: string}>;
  onModelChange?: (modelId: string) => void;
  selectedModel?: string;
}): React.ReactElement | null => {
  if (!availableModels || availableModels.length === 0 || !onModelChange) {
    return null;
  }
  return (
    <Box marginBottom={2}>
      <SelectField
        onChange={onModelChange}
        options={availableModels}
        requireValue
        value={selectedModel ?? availableModels[0]?.value ?? ""}
      />
    </Box>
  );
};

const SidebarToolbarButtons = ({
  mcpServers,
  onGeminiApiKeyChange,
  onMemoryEdit,
  handleOpenApiKeyModal,
  systemMemory,
}: {
  handleOpenApiKeyModal: () => void;
  mcpServers?: MCPServerStatus[];
  onGeminiApiKeyChange?: (key: string) => void;
  onMemoryEdit?: (memory: string) => void;
  systemMemory?: string;
}): React.ReactElement => {
  return (
    <>
      <MCPServersButton servers={mcpServers} />
      <ApiKeyButton
        handleOpenApiKeyModal={handleOpenApiKeyModal}
        onGeminiApiKeyChange={onGeminiApiKeyChange}
      />
      <MemoryButton onMemoryEdit={onMemoryEdit} systemMemory={systemMemory} />
    </>
  );
};

const MCPServersButton = ({servers}: {servers?: MCPServerStatus[]}): React.ReactElement | null => {
  if (!servers || servers.length === 0) {
    return null;
  }
  return <MCPStatusIndicator servers={servers} />;
};

const ApiKeyButton = ({
  handleOpenApiKeyModal,
  onGeminiApiKeyChange,
}: {
  handleOpenApiKeyModal: () => void;
  onGeminiApiKeyChange?: (key: string) => void;
}): React.ReactElement | null => {
  if (!onGeminiApiKeyChange) {
    return null;
  }
  return (
    <IconButton
      accessibilityLabel="Set Gemini API key"
      iconName="key"
      onClick={handleOpenApiKeyModal}
      testID="gpt-api-key-button"
    />
  );
};

const MemoryButton = ({
  onMemoryEdit,
  systemMemory,
}: {
  onMemoryEdit?: (memory: string) => void;
  systemMemory?: string;
}): React.ReactElement | null => {
  if (!onMemoryEdit) {
    return null;
  }
  return (
    <IconButton
      accessibilityLabel="Edit system memory"
      iconName="gear"
      onClick={() => onMemoryEdit(systemMemory ?? "")}
      testID="gpt-memory-button"
    />
  );
};

const HistoryItemTitle = ({
  currentHistoryId,
  editingHistoryId,
  editingTitle,
  handleFinishRename,
  history,
  setEditingTitle,
}: {
  currentHistoryId?: string;
  editingHistoryId: string | null;
  editingTitle: string;
  handleFinishRename: () => void;
  history: GPTChatHistory;
  setEditingTitle: (title: string) => void;
}): React.ReactElement => {
  if (editingHistoryId === history.id) {
    return (
      <Box flex="grow" marginRight={1}>
        <TextField
          onBlur={handleFinishRename}
          onChange={setEditingTitle}
          onEnter={handleFinishRename}
          testID={`gpt-rename-input-${history.id}`}
          value={editingTitle}
        />
      </Box>
    );
  }
  return (
    <Box flex="grow" minWidth={0}>
      <Text color={history.id === currentHistoryId ? "inverted" : "primary"} size="sm" truncate>
        {history.title ?? "New Chat"}
      </Text>
    </Box>
  );
};

const HistoryItemActions = ({
  editingHistoryId,
  handleFinishRename,
  handleStartRename,
  history,
  isSelected,
  onDeleteHistory,
  onUpdateTitle,
}: {
  editingHistoryId: string | null;
  handleFinishRename: () => void;
  handleStartRename: (id: string, title: string) => void;
  history: GPTChatHistory;
  isSelected: boolean;
  onDeleteHistory: (id: string) => void;
  onUpdateTitle?: (id: string, title: string) => void;
}): React.ReactElement => {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const title = history.title ?? "New Chat";

  const handleRename = useCallback((): void => {
    setIsMenuOpen(false);
    handleStartRename(history.id, history.title ?? "");
  }, [handleStartRename, history.id, history.title]);

  const handleDelete = useCallback((): void => {
    setIsMenuOpen(false);
    onDeleteHistory(history.id);
  }, [history.id, onDeleteHistory]);

  if (editingHistoryId === history.id) {
    return (
      <IconButton
        accessibilityLabel="Save title"
        iconName="check"
        onClick={handleFinishRename}
        testID={`gpt-rename-save-${history.id}`}
      />
    );
  }

  return (
    <DropdownPanel
      align="auto"
      isOpen={isMenuOpen}
      onOpenChange={setIsMenuOpen}
      renderTrigger={({toggle}) => (
        <IconButton
          accessibilityLabel={`Chat actions: ${title}`}
          iconName="ellipsis-vertical"
          onClick={toggle}
          testID={`gpt-history-menu-${history.id}`}
          variant={isSelected ? "primary" : "ghost"}
        />
      )}
      showActionButtons={false}
      testID={`gpt-history-menu-panel-${history.id}`}
      width={180}
    >
      <Box gap={1}>
        {onUpdateTitle ? (
          <DropdownMenuItem
            accessibilityLabel={`Rename chat: ${title}`}
            iconName="pen-to-square"
            label="Rename"
            onClick={handleRename}
            testID={`gpt-rename-history-${history.id}`}
          />
        ) : null}
        <DropdownMenuItem
          accessibilityLabel={`Delete chat: ${title}`}
          color="error"
          iconName="trash-can"
          label="Delete"
          onClick={handleDelete}
          testID={`gpt-delete-history-${history.id}`}
        />
      </Box>
    </DropdownPanel>
  );
};

const ContentPartsPreview = ({
  hasContent,
  messageIndex,
  parts,
}: {
  hasContent: boolean;
  messageIndex: number;
  parts?: MessageContentPart[];
}): React.ReactElement | null => {
  // Keeps each part's index in the message so testIDs match `contentParts` positions.
  const nonTextParts = parts
    ?.map((part, index) => ({index, part}))
    .filter(({part}) => part.type !== "text");
  if (!nonTextParts || nonTextParts.length === 0) {
    return null;
  }
  return (
    <Box marginBottom={hasContent ? 2 : 0}>
      <MessageContentParts messageIndex={messageIndex} parts={nonTextParts} />
    </Box>
  );
};

const replacementBlock = (blocks: Block | BlocksDocument): Block | undefined => {
  if ("type" in blocks) {
    return blocks;
  }
  return blocks.blocks[0];
};

const documentFromPartial = (partial: ReturnType<typeof parseBlocksPartial>): BlocksDocument => {
  const doc = {v: 1} as BlocksDocument;
  if (partial.datasets !== undefined) {
    doc.datasets = partial.datasets as BlocksDocument["datasets"];
  }
  doc.blocks = partial.blocks as Block[];
  return doc;
};

/** Starts a block document can have: its `v` key, a markdown fence, or a YAML marker. */
const DOCUMENT_STARTS = ["v:", "```", "---"];

/**
 * Whether a reply still streaming can turn out to be a block document. One that cannot (a
 * plain-text reply) is shown as text while it streams, as it is once it finishes.
 */
const canBecomeDocument = (content: string): boolean => {
  const start = content.trimStart();
  return (
    start === "" ||
    DOCUMENT_STARTS.some((prefix) => prefix.startsWith(start) || start.startsWith(prefix))
  );
};

const AssistantBlocks = ({
  allowHtml,
  content,
  hostActions,
  imageHosts,
  isPartial,
  messageId,
  onBlockEvent,
  overrides,
  pendingElementIds,
  resolveDataset,
  resolveImage,
}: {
  allowHtml?: boolean;
  content: string;
  hostActions?: readonly string[];
  imageHosts?: readonly string[];
  isPartial: boolean;
  messageId: string;
  onBlockEvent: (event: BlockChatEvent) => void;
  overrides?: Record<string, Block>;
  pendingElementIds?: readonly string[];
  resolveDataset?: BlocksViewProps["resolveDataset"];
  resolveImage?: BlocksViewProps["resolveImage"];
}): React.ReactElement => {
  if (isPartial && !canBecomeDocument(content)) {
    // The same markdown a finished plain-text reply falls back to.
    return (
      <Box testID={`gpt-blocks-${messageId}`}>
        <MarkdownView>{content}</MarkdownView>
      </Box>
    );
  }
  if (isPartial) {
    const partial = parseBlocksPartial(content);
    return (
      <Box gap={2} testID={`gpt-blocks-${messageId}`}>
        {partial.blocks.length > 0 ? (
          <BlocksView
            allowHtml={allowHtml}
            document={documentFromPartial(partial)}
            hostActions={hostActions}
            imageHosts={imageHosts}
            onAction={(event) =>
              onBlockEvent({
                action: event.action,
                blockId: event.blockId,
                elementId: event.elementId,
                messageId,
              })
            }
            overrides={overrides}
            pendingElementIds={pendingElementIds}
            resolveDataset={resolveDataset}
            resolveImage={resolveImage}
            streaming
          />
        ) : null}
        {partial.pending ? (
          <Box testID="gpt-blocks-pending">
            <Spinner size="sm" />
          </Box>
        ) : null}
      </Box>
    );
  }
  return (
    <BlocksView
      allowHtml={allowHtml}
      document={content}
      hostActions={hostActions}
      imageHosts={imageHosts}
      onAction={(event) =>
        onBlockEvent({
          action: event.action,
          blockId: event.blockId,
          elementId: event.elementId,
          messageId,
        })
      }
      overrides={overrides}
      pendingElementIds={pendingElementIds}
      resolveDataset={resolveDataset}
      resolveImage={resolveImage}
      testID={`gpt-blocks-${messageId}`}
    />
  );
};

const MessageText = ({
  allowHtml,
  content,
  hostActions,
  imageHosts,
  isPartial,
  messageId,
  onBlockEvent,
  overrides,
  pendingElementIds,
  resolveDataset,
  resolveImage,
  role,
  uiBlocks,
}: {
  allowHtml?: boolean;
  content: string;
  hostActions?: readonly string[];
  imageHosts?: readonly string[];
  isPartial: boolean;
  messageId: string;
  onBlockEvent: (event: BlockChatEvent) => void;
  overrides?: Record<string, Block>;
  pendingElementIds?: readonly string[];
  resolveDataset?: BlocksViewProps["resolveDataset"];
  resolveImage?: BlocksViewProps["resolveImage"];
  role: string;
  uiBlocks: boolean;
}): React.ReactElement => {
  if (role === "assistant" && uiBlocks) {
    return (
      <AssistantBlocks
        allowHtml={allowHtml}
        content={content}
        hostActions={hostActions}
        imageHosts={imageHosts}
        isPartial={isPartial}
        messageId={messageId}
        onBlockEvent={onBlockEvent}
        overrides={overrides}
        pendingElementIds={pendingElementIds}
        resolveDataset={resolveDataset}
        resolveImage={resolveImage}
      />
    );
  }
  if (role === "assistant") {
    return <MarkdownView>{content}</MarkdownView>;
  }
  return <Text color={role === "user" ? "primary" : "secondaryDark"}>{content}</Text>;
};

const RatingButtons = ({
  index,
  onRateFeedback,
  rating,
}: {
  index: number;
  onRateFeedback?: (promptIndex: number, rating: "up" | "down" | null) => void;
  rating?: "up" | "down";
}): React.ReactElement | null => {
  if (!onRateFeedback) {
    return null;
  }
  return (
    <>
      <IconButton
        accessibilityLabel="Thumbs up"
        iconName="thumbs-up"
        onClick={() => onRateFeedback(index, rating === "up" ? null : "up")}
        testID={`gpt-rate-up-${index}`}
        variant={rating === "up" ? "primary" : "muted"}
      />
      <IconButton
        accessibilityLabel="Thumbs down"
        iconName="thumbs-down"
        onClick={() => onRateFeedback(index, rating === "down" ? null : "down")}
        testID={`gpt-rate-down-${index}`}
        variant={rating === "down" ? "primary" : "muted"}
      />
    </>
  );
};

const firstImagePart = (message: GPTChatMessage): ImageContentPart | undefined => {
  return message.contentParts?.find((part): part is ImageContentPart => part.type === "image");
};

const AssistantActions = ({
  handleCopyMessage,
  index,
  message,
  onRateComment,
  onRateFeedback,
}: {
  handleCopyMessage: (message: GPTChatMessage, index: number) => void;
  index: number;
  message: GPTChatMessage;
  onRateComment?: (promptIndex: number, comment: string) => void | Promise<void>;
  onRateFeedback?: (promptIndex: number, rating: "up" | "down" | null) => void;
}): React.ReactElement | null => {
  const image = firstImagePart(message);
  const hasText = message.content.trim().length > 0;
  const showCopy = hasText || Boolean(image);

  const handleDownload = useCallback((): void => {
    if (!image) {
      return;
    }
    handleDownloadFile(image.url, getImageFilename(image));
  }, [image]);

  if (message.role !== "assistant" || (!showCopy && !onRateFeedback)) {
    return null;
  }
  const showComment = Boolean(onRateFeedback && onRateComment && message.rating);
  return (
    <Box gap={2} marginTop={2} testID={`gpt-message-actions-${index}`}>
      <Box alignItems="center" direction="row" gap={1}>
        {showCopy ? (
          <IconButton
            accessibilityLabel={image && !hasText ? "Copy image" : "Copy message"}
            iconName="copy"
            onClick={() => handleCopyMessage(message, index)}
            testID={`gpt-copy-msg-${index}`}
            variant="muted"
          />
        ) : null}
        {image && Platform.OS === "web" ? (
          <IconButton
            accessibilityLabel="Download image"
            iconName="download"
            onClick={handleDownload}
            testID={`gpt-download-image-${index}`}
            variant="muted"
          />
        ) : null}
        <RatingButtons index={index} onRateFeedback={onRateFeedback} rating={message.rating} />
      </Box>
      {showComment && onRateComment ? (
        // Keyed by rating so a changed vote starts a fresh comment.
        <FeedbackCommentField
          key={message.rating}
          onSubmit={(comment) => onRateComment(index, comment)}
          sentComment={message.ratingComment}
          testID={`gpt-rating-comment-${index}`}
        />
      ) : null}
    </Box>
  );
};

const EmptyChatHero = ({
  handleSuggestedPrompt,
  isStreaming,
  mascot,
  suggestedPrompts,
  viewportHeight,
}: {
  handleSuggestedPrompt: (prompt: string) => void;
  isStreaming: boolean;
  mascot?: React.ReactNode;
  suggestedPrompts?: string[];
  viewportHeight: number;
}): React.ReactElement | null => {
  const hasSuggestedPrompts = Boolean(suggestedPrompts && suggestedPrompts.length > 0);
  if (!mascot && !hasSuggestedPrompts && !isStreaming) {
    return null;
  }
  return (
    <Box
      alignItems="center"
      flex="grow"
      justifyContent="center"
      padding={4}
      testID="gpt-empty-state"
      {...(viewportHeight > 0 ? {minHeight: viewportHeight} : {})}
    >
      <Box alignItems="center" gap={5} maxWidth={640} width="100%">
        {mascot ? (
          <Box alignItems="center" testID="gpt-mascot">
            {mascot}
          </Box>
        ) : null}
        {hasSuggestedPrompts ? (
          <Box alignItems="center" gap={3} width="100%">
            <Text color="secondaryDark" size="sm">
              Try asking...
            </Text>
            <Box direction="row" gap={2} justifyContent="center" wrap={true}>
              {suggestedPrompts?.map((prompt) => (
                <Box
                  accessibilityHint="Send this suggested prompt"
                  accessibilityLabel={prompt}
                  border="default"
                  key={prompt}
                  onClick={() => handleSuggestedPrompt(prompt)}
                  paddingX={3}
                  paddingY={2}
                  rounding="lg"
                >
                  <Text size="sm">{prompt}</Text>
                </Box>
              ))}
            </Box>
          </Box>
        ) : null}
      </Box>
      <StreamingIndicator isStreaming={isStreaming} />
    </Box>
  );
};

/**
 * Moves focus to a pending ask when it appears, so keyboard and screen reader users land on it.
 * On web the ask's group takes keyboard focus. On native, screen reader focus goes to the ask's
 * question, because it only lands on an accessible element and the group is not one. A raw
 * `View` because `Box` does not expose its native view to a ref.
 */
const AskFocusTarget = ({
  label,
  renderCard,
}: {
  label: string;
  renderCard: (promptRef: React.RefObject<TextInstance | null>) => React.ReactElement;
}): React.ReactElement => {
  const viewRef = useRef<ViewInstance>(null);
  const promptRef = useRef<TextInstance>(null);

  // Focus the ask once, when it mounts; later renders of the same ask leave focus alone.
  useEffect(() => {
    if (Platform.OS === "web") {
      (viewRef.current as unknown as HTMLElement | null)?.focus?.({preventScroll: true});
      return;
    }
    const node = promptRef.current ? findNodeHandle(promptRef.current) : null;
    if (node) {
      AccessibilityInfo.setAccessibilityFocus(node);
    }
  }, []);

  return (
    <View aria-label={label} ref={viewRef} role="group" tabIndex={-1}>
      {renderCard(promptRef)}
    </View>
  );
};

/** The ask's answer, taken from its own `tool-result` message when the host did not set `response`. */
const withStoredResponse = (ask: ChatAsk, result: GPTChatMessage | undefined): ChatAsk => {
  if (ask.response || !result?.toolResult) {
    return ask;
  }
  const stored = askResponseSchema.safeParse(result.toolResult.result);
  return stored.success ? {...ask, response: stored.data} : ask;
};

const AskTranscriptItem = ({
  ask,
  chatId,
  errors,
  onAskSubmit,
  resolveAskFiles,
}: {
  ask: ChatAsk;
  /** The chat the ask belongs to; the card is keyed by it, so it never outlives its chat. */
  chatId?: string;
  errors?: AskValidationError[];
  onAskSubmit?: AskSubmitHandler;
  resolveAskFiles?: AskFilesResolver;
}): React.ReactElement => {
  const {occurrence, turnTaskId} = ask;
  // Every answer names the ask this card showed (chat, turn, call and occurrence), however long
  // it took to prepare, so the host can refuse one whose ask is no longer pending.
  const handleSubmit = useMemo(
    (): AskSubmitHandler | undefined =>
      onAskSubmit
        ? (submission) =>
            onAskSubmit({
              ...submission,
              ...(chatId !== undefined ? {historyId: chatId} : {}),
              ...(turnTaskId !== undefined ? {turnTaskId} : {}),
              ...(occurrence !== undefined ? {occurrence} : {}),
            })
        : undefined,
    [chatId, occurrence, onAskSubmit, turnTaskId]
  );
  const renderCard = (promptRef?: React.Ref<TextInstance>): React.ReactElement => (
    <AskCard
      ask={ask}
      errors={errors}
      onSubmit={handleSubmit}
      promptRef={promptRef}
      resolveAskFiles={resolveAskFiles}
      testID={`gpt-ask-${ask.toolCallId}`}
    />
  );
  if (ask.status !== "pending") {
    return <Box alignItems="start">{renderCard()}</Box>;
  }
  return (
    <Box maxWidth="80%" width="100%">
      <AskFocusTarget
        label={ask.input?.title ?? "Question from the assistant"}
        renderCard={renderCard}
      />
    </Box>
  );
};

interface ChatMessageRowProps {
  allowHtml?: boolean;
  handleCopyMessage: (message: GPTChatMessage, index: number) => void;
  hostActions?: readonly string[];
  imageHosts?: readonly string[];
  /** True for the latest assistant row of the reply still being written: it renders partial. */
  isLive: boolean;
  /**
   * True for every assistant row of the reply still being written, including text a tool split
   * off it: its copy and rating controls wait until the reply is done.
   */
  isReplyLive: boolean;
  message: GPTChatMessage;
  messageId: string;
  onBlockEvent: (event: BlockChatEvent) => void;
  onRateComment?: (promptIndex: number, comment: string) => void | Promise<void>;
  onRateFeedback?: (promptIndex: number, rating: "up" | "down" | null) => void;
  overrides?: Record<string, Block>;
  pendingElementIds?: readonly string[];
  /** Position in the rendered transcript; names content-part testIDs for appended messages. */
  rowIndex: number;
  resolveDataset?: BlocksViewProps["resolveDataset"];
  resolveImage?: BlocksViewProps["resolveImage"];
  /** Index in `currentMessages`, or -1 for a message appended by a block callback. */
  sourceIndex: number;
  uiBlocks: boolean;
}

// Memoized so a streaming reply or a composer keystroke re-renders only the message that changed.
const ChatMessageRow = memo(
  ({
    allowHtml,
    handleCopyMessage,
    hostActions,
    imageHosts,
    isLive,
    isReplyLive,
    message,
    messageId,
    onBlockEvent,
    onRateComment,
    onRateFeedback,
    overrides,
    pendingElementIds,
    resolveDataset,
    resolveImage,
    rowIndex,
    sourceIndex,
    uiBlocks,
  }: ChatMessageRowProps): React.ReactElement | null => {
    const isUser = message.role === "user";
    const hasBody =
      Boolean(message.content.trim()) ||
      Boolean(message.contentParts?.length) ||
      Boolean(message.blockNote) ||
      (message.role === "assistant" && Boolean(message.isInterrupted)) ||
      (uiBlocks && isLive && message.role === "assistant");
    if (!hasBody) {
      return null;
    }
    const body = (
      <>
        <ContentPartsPreview
          hasContent={Boolean(message.content)}
          messageIndex={sourceIndex >= 0 ? sourceIndex : rowIndex}
          parts={message.contentParts}
        />
        {message.content || (uiBlocks && isLive && message.role === "assistant") ? (
          <MessageText
            allowHtml={allowHtml}
            content={message.content}
            hostActions={hostActions}
            imageHosts={imageHosts}
            isPartial={isLive}
            messageId={messageId}
            onBlockEvent={onBlockEvent}
            overrides={overrides}
            pendingElementIds={pendingElementIds}
            resolveDataset={resolveDataset}
            resolveImage={resolveImage}
            role={message.role}
            uiBlocks={uiBlocks}
          />
        ) : null}
        {message.blockNote ? (
          <Text color="secondaryLight" size="sm" testID={`gpt-block-note-${messageId}`}>
            {message.blockNote}
          </Text>
        ) : null}
        {message.role === "assistant" && message.isInterrupted ? (
          <Text color="secondaryLight" size="sm" testID={`gpt-message-stopped-${sourceIndex}`}>
            Stopped
          </Text>
        ) : null}
        {isReplyLive ? null : (
          <AssistantActions
            handleCopyMessage={handleCopyMessage}
            index={sourceIndex}
            message={message}
            onRateComment={onRateComment}
            onRateFeedback={onRateFeedback}
          />
        )}
      </>
    );
    if (isUser) {
      return (
        <Box alignItems="end" testID={`gpt-message-user-${rowIndex}`} width="100%">
          <Box color="neutralLight" maxWidth="80%" paddingX={3} paddingY={2} rounding="xl">
            {body}
          </Box>
        </Box>
      );
    }
    return (
      <Box testID={`gpt-message-${message.role}-${rowIndex}`} width="100%">
        {body}
      </Box>
    );
  }
);
ChatMessageRow.displayName = "ChatMessageRow";

/** Each tool call row paired with its own result row, by position in the transcript. */
interface ToolRowPairs {
  /** The call row index a result row answers. */
  callOfResult: Map<number, number>;
  /** The result row index that answers a call row. */
  resultOfCall: Map<number, number>;
}

/**
 * Pairs every tool call (an ask or a host tool) with the first result after it that has its call
 * id. A provider can reuse a call id in a later call, so a result never pairs past the next call
 * that reuses the id, and the call id alone never identifies a call.
 */
const pairToolRows = (messages: GPTChatMessage[]): ToolRowPairs => {
  const callOfResult = new Map<number, number>();
  const resultOfCall = new Map<number, number>();
  const openCallById = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.role === "tool-call") {
      const id = message.ask?.toolCallId ?? message.toolCall?.toolCallId;
      if (id !== undefined) {
        openCallById.set(id, index);
      }
      return;
    }
    const id = message.role === "tool-result" ? message.toolResult?.toolCallId : undefined;
    if (id === undefined) {
      return;
    }
    const callIndex = openCallById.get(id);
    if (callIndex === undefined) {
      return;
    }
    openCallById.delete(id);
    callOfResult.set(index, callIndex);
    resultOfCall.set(callIndex, index);
  });
  return {callOfResult, resultOfCall};
};

/**
 * The assistant rows of the reply still being written, the one source of which replies are live.
 * The reply runs from its turn's last boundary (a user message, or an ask that was answered or
 * cancelled, since its answer starts the next reply) to the end, whatever tool rows or pending
 * ask follow its text. Every assistant row in it waits for its copy and rating controls; the
 * latest renders partial, so a draft document does not validate as a finished message.
 */
const liveReplyRows = ({
  isReplyLive,
  messages,
  pairs,
}: {
  isReplyLive: boolean;
  messages: GPTChatMessage[];
  pairs: ToolRowPairs;
}): {latest: number; rows: Set<number>} => {
  const rows = new Set<number>();
  if (!isReplyLive) {
    return {latest: -1, rows};
  }
  const isResolvedAskRow = (message: GPTChatMessage | undefined): boolean =>
    message?.role === "tool-call" && message.ask !== undefined && message.ask.status !== "pending";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const isResolvedAsk = isResolvedAskRow(message);
    // Only the result paired with a resolved ask's own call ends the reply: a later tool may
    // reuse the provider call id of an earlier ask.
    const callIndex = pairs.callOfResult.get(index);
    const isResolvedAskResult = callIndex !== undefined && isResolvedAskRow(messages[callIndex]);
    if (!message || message.role === "user" || isResolvedAsk || isResolvedAskResult) {
      break;
    }
    if (message.role === "assistant") {
      rows.add(index);
    }
  }
  return {latest: rows.size > 0 ? Math.max(...rows) : -1, rows};
};

interface MessageListProps {
  allowHtml?: boolean;
  appendedByMessage: Record<string, GPTChatMessage[]>;
  askErrors?: Record<string, AskValidationError[]>;
  blockOverrides: Record<string, Record<string, Block>>;
  /** The open chat, for asks that do not name theirs. */
  chatId?: string;
  currentMessages: GPTChatMessage[];
  handleCopyMessage: (message: GPTChatMessage, index: number) => void;
  hostActions?: readonly string[];
  imageHosts?: readonly string[];
  isStreaming: boolean;
  onAskSubmit?: AskSubmitHandler;
  onBlockEvent: (event: BlockChatEvent) => void;
  onRateComment?: (promptIndex: number, comment: string) => void | Promise<void>;
  onRateFeedback?: (promptIndex: number, rating: "up" | "down" | null) => void;
  pendingElements: Record<string, readonly string[]>;
  resolveAskFiles?: AskFilesResolver;
  resolveDataset?: BlocksViewProps["resolveDataset"];
  resolveImage?: BlocksViewProps["resolveImage"];
  toolLabel?: GPTChatProps["toolLabel"];
  uiBlocks: boolean;
}

// Memoized so composer keystrokes and sidebar state do not re-render the transcript.
const MessageList = memo(
  ({
    allowHtml,
    appendedByMessage,
    askErrors,
    blockOverrides,
    chatId,
    currentMessages,
    handleCopyMessage,
    hostActions,
    imageHosts,
    isStreaming,
    onAskSubmit,
    onBlockEvent,
    onRateComment,
    onRateFeedback,
    pendingElements,
    resolveAskFiles,
    resolveDataset,
    resolveImage,
    toolLabel,
    uiBlocks,
  }: MessageListProps): React.ReactElement => {
    const pairs = pairToolRows(currentMessages);
    // Asks with no result paired to their row: an unpaired result with that id is the ask's own
    // answer (a host that trims or reorders rows). An approved tool's result, which follows an
    // ask that already has its answer, still shows.
    const unansweredAskIds = new Set(
      currentMessages.flatMap((message, index) =>
        message.ask && !pairs.resultOfCall.has(index) ? [message.ask.toolCallId] : []
      )
    );
    const resultOf = (callIndex: number): GPTChatMessage | undefined => {
      const resultIndex = pairs.resultOfCall.get(callIndex);
      return resultIndex === undefined ? undefined : currentMessages[resultIndex];
    };

    const live = liveReplyRows({isReplyLive: isStreaming, messages: currentMessages, pairs});
    const rows = currentMessages.flatMap((message, sourceIndex) => {
      const messageKey = message.id ?? `msg-${sourceIndex}`;
      const extras = appendedByMessage[messageKey] ?? [];
      return [
        {message, messageKey, sourceIndex},
        ...extras.map((extra) => ({
          message: extra,
          messageKey: extra.id ?? `${messageKey}-extra`,
          sourceIndex: -1 as const,
        })),
      ];
    });

    return (
      <>
        {rows.map(({message, messageKey, sourceIndex}, index) => {
          if (message.role === "tool-call" && message.ask) {
            const askChatId = message.ask.historyId ?? chatId;
            return (
              <AskTranscriptItem
                ask={withStoredResponse(message.ask, resultOf(sourceIndex))}
                chatId={askChatId}
                errors={askErrors?.[message.ask.toolCallId]}
                // Keyed by chat, asking turn, call and row: another chat's ask, or a later ask that
                // reuses the call id at the same row, must not keep this card's state.
                key={`ask-${askChatId ?? ""}-${message.ask.turnTaskId ?? ""}-${message.ask.toolCallId}-${sourceIndex}`}
                onAskSubmit={onAskSubmit}
                resolveAskFiles={resolveAskFiles}
              />
            );
          }
          if (message.role === "tool-call" && message.toolCall) {
            const resultIndex = pairs.resultOfCall.get(sourceIndex);
            return (
              <ToolTurnRow
                files={
                  resultIndex === undefined
                    ? undefined
                    : {messageIndex: resultIndex, parts: currentMessages[resultIndex]?.contentParts}
                }
                key={`msg-${index}`}
                toolCall={message.toolCall}
                toolLabel={toolLabel}
                toolResult={resultOf(sourceIndex)?.toolResult}
              />
            );
          }
          if (message.role === "tool-result" && message.toolResult) {
            // A paired result shows on its call's row, and an ask's result is its card's summary
            // even when no call row before it pairs it.
            if (
              pairs.callOfResult.has(sourceIndex) ||
              unansweredAskIds.has(message.toolResult.toolCallId)
            ) {
              return null;
            }
            return (
              <ToolTurnRow
                files={{messageIndex: sourceIndex, parts: message.contentParts}}
                key={`msg-${index}`}
                toolLabel={toolLabel}
                toolResult={message.toolResult}
              />
            );
          }

          return (
            <ChatMessageRow
              allowHtml={allowHtml}
              handleCopyMessage={handleCopyMessage}
              hostActions={hostActions}
              imageHosts={imageHosts}
              isLive={sourceIndex >= 0 && sourceIndex === live.latest}
              isReplyLive={sourceIndex >= 0 && live.rows.has(sourceIndex)}
              key={messageKey}
              message={message}
              messageId={messageKey}
              onBlockEvent={onBlockEvent}
              onRateComment={sourceIndex >= 0 && !message.isUnsaved ? onRateComment : undefined}
              onRateFeedback={sourceIndex >= 0 && !message.isUnsaved ? onRateFeedback : undefined}
              overrides={blockOverrides[messageKey]}
              pendingElementIds={pendingElements[messageKey]}
              resolveDataset={resolveDataset}
              resolveImage={resolveImage}
              rowIndex={index}
              sourceIndex={sourceIndex}
              uiBlocks={uiBlocks}
            />
          );
        })}
      </>
    );
  }
);
MessageList.displayName = "MessageList";

const StreamingIndicator = ({isStreaming}: {isStreaming: boolean}): React.ReactElement | null => {
  if (!isStreaming) {
    return null;
  }
  return (
    <Box alignItems="start" padding={2} testID="gpt-streaming-indicator">
      <Spinner size="sm" />
    </Box>
  );
};

const ScrollToBottomButton = ({
  isScrolledUp,
  scrollToBottom,
}: {
  isScrolledUp: boolean;
  scrollToBottom: () => void;
}): React.ReactElement | null => {
  if (!isScrolledUp) {
    return null;
  }
  return (
    <Box alignItems="center" marginBottom={2}>
      <Button
        iconName="arrow-down"
        onClick={scrollToBottom}
        text="Scroll to bottom"
        variant="outline"
      />
    </Box>
  );
};

const AttachmentSection = ({
  attachments,
  onRemoveAttachment,
}: {
  attachments: SelectedFile[];
  onRemoveAttachment?: (index: number) => void;
}): React.ReactElement | null => {
  if (attachments.length === 0 || !onRemoveAttachment) {
    return null;
  }
  return <AttachmentPreview attachments={attachments} onRemove={onRemoveAttachment} />;
};

const AttachButton = ({
  handleFilesSelected,
  isStreaming,
  onAttachFiles,
}: {
  handleFilesSelected: (files: SelectedFile[]) => void;
  isStreaming: boolean;
  onAttachFiles?: (files: SelectedFile[]) => void;
}): React.ReactElement | null => {
  if (!onAttachFiles) {
    return null;
  }
  return (
    <FilePickerButton
      disabled={isStreaming}
      onFilesSelected={handleFilesSelected}
      testID="gpt-attach-button"
    />
  );
};

const TOOLS_LIST_INTRO =
  "The assistant can call these tools while it answers. You don't run them yourself.";

/** Tallest the tool list grows on a large screen. */
const TOOLS_LIST_MAX_HEIGHT = 640;

/**
 * Estimated height of the Modal's title, close control, padding, and margins, measured in the
 * demo. The list cap is the window height minus this, so raise it if the Modal chrome grows.
 */
const TOOLS_MODAL_CHROME = 220;

const ToolsModal = ({
  isVisible,
  mcpTools,
  onDismiss,
}: {
  isVisible: boolean;
  mcpTools: MCPToolDetail[];
  onDismiss: () => void;
}): React.ReactElement => {
  const [showArguments, setShowArguments] = useState(false);
  const {height: windowHeight} = useWindowDimensions();
  const listMaxHeight = Math.min(
    TOOLS_LIST_MAX_HEIGHT,
    Math.max(160, windowHeight - TOOLS_MODAL_CHROME)
  );

  const handleToggleArguments = useCallback((checked: boolean): void => {
    setShowArguments(checked);
  }, []);

  const handleDismiss = useCallback((): void => {
    setShowArguments(false);
    onDismiss();
  }, [onDismiss]);

  return (
    <Modal onDismiss={handleDismiss} size="lg" title="Tools" visible={isVisible}>
      <ScrollView style={{maxHeight: listMaxHeight}} testID="gpt-tools-scroll">
        <Box gap={3} padding={3} testID="gpt-tools-list">
          <Text color="secondaryDark" size="sm">
            {TOOLS_LIST_INTRO}
          </Text>
          {mcpTools.length > 0 ? (
            <LabeledCheckBox
              checked={showArguments}
              label="Show arguments"
              onChange={handleToggleArguments}
              testID="gpt-tools-arguments-toggle"
            />
          ) : null}
          {mcpTools.length === 0 ? (
            <Text color="secondaryDark" size="sm">
              No tools are available in this chat.
            </Text>
          ) : (
            mcpTools.map((tool) => {
              const toolArguments = argumentsFromSchema(tool.inputSchema);
              return (
                <Box gap={1} key={tool.name} testID={`gpt-tool-detail-${tool.name}`}>
                  <Text bold>{tool.name}</Text>
                  <Text color="secondaryDark" size="sm">
                    {tool.description ?? "No description provided."}
                  </Text>
                  {showArguments ? (
                    <>
                      <Text bold color="secondaryDark" size="sm">
                        Arguments
                      </Text>
                      {toolArguments.length === 0 ? (
                        <Text color="secondaryDark" size="sm">
                          None. The assistant calls it with an empty input.
                        </Text>
                      ) : (
                        toolArguments.map((toolArgument) => (
                          <Box gap={1} key={toolArgument.name}>
                            <Text size="sm">
                              {`${toolArgument.name} (${toolArgument.type}) · ${toolArgument.required ? "required" : "optional"}`}
                            </Text>
                            {toolArgument.description ? (
                              <Text color="secondaryDark" size="sm">
                                {toolArgument.description}
                              </Text>
                            ) : null}
                          </Box>
                        ))
                      )}
                    </>
                  ) : null}
                </Box>
              );
            })
          )}
        </Box>
      </ScrollView>
    </Modal>
  );
};

const ApiKeyModal = ({
  apiKeyDraft,
  handleSaveApiKey,
  isVisible,
  onDismiss,
  onGeminiApiKeyChange,
  setApiKeyDraft,
}: {
  apiKeyDraft: string;
  handleSaveApiKey: () => void;
  isVisible: boolean;
  onDismiss: () => void;
  onGeminiApiKeyChange?: (key: string) => void;
  setApiKeyDraft: (key: string) => void;
}): React.ReactElement | null => {
  if (!onGeminiApiKeyChange) {
    return null;
  }
  return (
    <Modal
      onDismiss={onDismiss}
      primaryButtonOnClick={handleSaveApiKey}
      primaryButtonText="Save"
      secondaryButtonOnClick={onDismiss}
      secondaryButtonText="Cancel"
      size="sm"
      subtitle="Provide your own Gemini API key for AI requests."
      title="Gemini API Key"
      visible={isVisible}
    >
      {/* A form keeps the browser from warning about a password field outside one. */}
      <FormContainer onSubmit={handleSaveApiKey} padding={2}>
        <TextField
          accessibilityLabel="Gemini API key"
          autoComplete="off"
          onChange={setApiKeyDraft}
          onEnter={handleSaveApiKey}
          placeholder="Enter Gemini API key..."
          returnKeyType="done"
          testID="gpt-api-key-input"
          type="password"
          value={apiKeyDraft}
        />
      </FormContainer>
    </Modal>
  );
};

interface HistorySidebarProps {
  availableModels?: Array<{label: string; value: string}>;
  currentHistoryId?: string;
  editingHistoryId: string | null;
  editingTitle: string;
  handleFinishRename: () => void;
  handleOpenApiKeyModal: () => void;
  handleStartRename: (id: string, title: string) => void;
  histories: GPTChatHistory[];
  mcpServers?: MCPServerStatus[];
  onCreateHistory: () => void;
  onDeleteHistory: (id: string) => void;
  onGeminiApiKeyChange?: (key: string) => void;
  onMemoryEdit?: (memory: string) => void;
  onModelChange?: (modelId: string) => void;
  onSelectHistory: (id: string) => void;
  onUpdateTitle?: (id: string, title: string) => void;
  selectedModel?: string;
  setEditingTitle: (title: string) => void;
  systemMemory?: string;
}

// Memoized so composer keystrokes and transcript updates do not re-render every history row.
const HistorySidebar = memo(
  ({
    availableModels,
    currentHistoryId,
    editingHistoryId,
    editingTitle,
    handleFinishRename,
    handleOpenApiKeyModal,
    handleStartRename,
    histories,
    mcpServers,
    onCreateHistory,
    onDeleteHistory,
    onGeminiApiKeyChange,
    onMemoryEdit,
    onModelChange,
    onSelectHistory,
    onUpdateTitle,
    selectedModel,
    setEditingTitle,
    systemMemory,
  }: HistorySidebarProps): React.ReactElement => {
    return (
      <Box
        border="default"
        color="base"
        minWidth={250}
        overflow="scrollY"
        padding={3}
        testID="gpt-history-sidebar"
        width="30%"
      >
        <SidebarModelSelector
          availableModels={availableModels}
          onModelChange={onModelChange}
          selectedModel={selectedModel}
        />

        <Box alignItems="center" direction="row" justifyContent="between" marginBottom={3}>
          <Heading size="sm">Chats</Heading>
          <Box direction="row" gap={1}>
            <SidebarToolbarButtons
              handleOpenApiKeyModal={handleOpenApiKeyModal}
              mcpServers={mcpServers}
              onGeminiApiKeyChange={onGeminiApiKeyChange}
              onMemoryEdit={onMemoryEdit}
              systemMemory={systemMemory}
            />
            <IconButton
              accessibilityLabel="New chat"
              iconName="plus"
              onClick={onCreateHistory}
              testID="gpt-new-chat-button"
            />
          </Box>
        </Box>

        {histories.map((history) => (
          <Box
            accessibilityHint="Opens this chat history"
            accessibilityLabel={`Select chat: ${history.title ?? "New Chat"}`}
            alignItems="center"
            color={history.id === currentHistoryId ? "primary" : undefined}
            direction="row"
            justifyContent="between"
            key={history.id}
            marginBottom={1}
            onClick={() => onSelectHistory(history.id)}
            padding={2}
            rounding="md"
            testID={`gpt-history-${history.id}`}
          >
            <HistoryItemTitle
              currentHistoryId={currentHistoryId}
              editingHistoryId={editingHistoryId}
              editingTitle={editingTitle}
              handleFinishRename={handleFinishRename}
              history={history}
              setEditingTitle={setEditingTitle}
            />
            <Box marginLeft={1}>
              <HistoryItemActions
                editingHistoryId={editingHistoryId}
                handleFinishRename={handleFinishRename}
                handleStartRename={handleStartRename}
                history={history}
                isSelected={history.id === currentHistoryId}
                onDeleteHistory={onDeleteHistory}
                onUpdateTitle={onUpdateTitle}
              />
            </Box>
          </Box>
        ))}
      </Box>
    );
  }
);
HistorySidebar.displayName = "HistorySidebar";

// ============================================================
// Main Component
// ============================================================

/** Pixels of content below the viewport before "Scroll to bottom" appears. */
const SCROLL_TO_BOTTOM_THRESHOLD = 100;
/** Separator between queued messages when they go out as one prompt. */
const QUEUE_SEPARATOR = "\n\n";

type QueueHoldReason = "ask" | "error";

const QUEUE_HOLD_TEXT: Record<QueueHoldReason, string> = {
  ask: "Waiting for your answer above.",
  error: "The last reply failed.",
};

const queueHoldText = (reason: QueueHoldReason, canSendNow: boolean): string =>
  `${QUEUE_HOLD_TEXT[reason]} ${canSendNow ? "Send now" : "Press Send"} to send anyway.`;

const hasPendingAsk = (messages: GPTChatMessage[]): boolean =>
  messages.some((message) => message.ask?.status === "pending");

const MessageQueue = ({
  canSendNow,
  holdReason,
  onRemove,
  queue,
}: {
  canSendNow: boolean;
  holdReason: QueueHoldReason | null;
  onRemove: (index: number) => void;
  queue: string[];
}): React.ReactElement | null => {
  if (queue.length === 0) {
    return null;
  }
  return (
    <Box gap={1} marginBottom={2}>
      <Box border="default" gap={1} padding={2} rounding="md" testID="gpt-queue">
        <Text color="secondaryDark" size="sm">
          Queued — sends when the reply finishes
        </Text>
        {queue.map((item, index) => (
          <Box
            alignItems="center"
            direction="row"
            gap={2}
            justifyContent="between"
            key={`queue-${index}`}
          >
            <Box flex="grow">
              <Text size="sm" testID={`gpt-queue-item-${index}`}>
                {item}
              </Text>
            </Box>
            <IconButton
              accessibilityLabel="Remove queued message"
              iconName="xmark"
              onClick={() => onRemove(index)}
              testID={`gpt-queue-remove-${index}`}
              variant="muted"
            />
          </Box>
        ))}
      </Box>
      {holdReason ? (
        <Text color="secondaryDark" size="sm" testID="gpt-queue-held">
          {queueHoldText(holdReason, canSendNow)}
        </Text>
      ) : null}
    </Box>
  );
};
/** Height the composer grows to before its text scrolls. */
const COMPOSER_MAX_HEIGHT = 200;

export const GPTChat = ({
  askErrors,
  attachments = [],
  availableModels,
  chatSession,
  currentHistoryId,
  currentMessages,
  geminiApiKey,
  histories,
  hostActions,
  isReplyStreaming,
  isStreaming = false,
  lastTurnFailed = false,
  mcpTools,
  mcpServers,
  onAskSubmit,
  onBlockAction,
  onBlockCallback,
  onAttachFiles,
  onCreateHistory,
  onDeleteHistory,
  onGeminiApiKeyChange,
  onMemoryEdit,
  onMessageSignal,
  onModelChange,
  onRateComment,
  onRateFeedback,
  onRemoveAttachment,
  onSelectHistory,
  onSendNow,
  onSubmit,
  onUpdateTitle,
  resolveAskFiles,
  resolveDataset,
  resolveImage,
  selectedModel,
  showHistory = true,
  mascot,
  suggestedPrompts,
  systemMemory,
  testID,
  uiBlocks = false,
  allowHtml = false,
  imageHosts,
  toolLabel,
}: GPTChatProps): React.ReactElement => {
  const [inputValue, setInputValue] = useState("");
  const [editingHistoryId, setEditingHistoryId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const scrollViewRef = useRef<ScrollViewInstance>(null);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const contentHeightRef = useRef(0);
  const scrollOffsetRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [isApiKeyModalVisible, setIsApiKeyModalVisible] = useState(false);
  const [isToolsModalVisible, setIsToolsModalVisible] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState(geminiApiKey ?? "");
  const [blockOverrides, setBlockOverrides] = useState<Record<string, Record<string, Block>>>({});
  const [pendingElements, setPendingElements] = useState<Record<string, string[]>>({});
  const [appendedByMessage, setAppendedByMessage] = useState<Record<string, GPTChatMessage[]>>({});
  const [queue, setQueue] = useState<string[]>([]);
  const [queueHoldReason, setQueueHoldReason] = useState<QueueHoldReason | null>(null);
  const [blockHistoryId, setBlockHistoryId] = useState(currentHistoryId);
  const historyIdRef = useRef(currentHistoryId);
  historyIdRef.current = currentHistoryId;
  // Set when a prompt went out for a chat that has no id yet: the id that appears next is that
  // chat's own, even when sync already lists it in the sidebar.
  const sentFirstPromptRef = useRef(false);
  const submit = useCallback(
    (text: string): void => {
      if (historyIdRef.current === undefined) {
        sentFirstPromptRef.current = true;
      }
      onSubmit(text);
    },
    [onSubmit]
  );
  // The host opened another chat by its own means: what was queued stays with the chat it was
  // typed in, and the next id is not this chat's first.
  const [seenChatSession, setSeenChatSession] = useState(chatSession);
  if (seenChatSession !== chatSession) {
    setSeenChatSession(chatSession);
    sentFirstPromptRef.current = false;
    setQueue([]);
    setQueueHoldReason(null);
  }
  if (blockHistoryId !== currentHistoryId) {
    setBlockHistoryId(currentHistoryId);
    setBlockOverrides({});
    setPendingElements({});
    setAppendedByMessage({});
    // A new chat getting its first id is the same conversation: keep what the user queued. An id
    // already in the list is another chat the user opened, so the queue stays with the new chat.
    const isFirstIdOfNewChat =
      blockHistoryId === undefined &&
      (sentFirstPromptRef.current || !histories.some((history) => history.id === currentHistoryId));
    sentFirstPromptRef.current = false;
    if (!isFirstIdOfNewChat) {
      setQueue([]);
      setQueueHoldReason(null);
    }
  }

  const clearQueue = useCallback((): void => {
    setQueue([]);
    setQueueHoldReason(null);
  }, []);

  const enqueue = useCallback((text: string): void => {
    setQueue((current) => [...current, text]);
  }, []);

  const handleRemoveQueued = useCallback(
    (index: number): void => {
      const next = queue.filter((_item, itemIndex) => itemIndex !== index);
      setQueue(next);
      if (next.length === 0) {
        setQueueHoldReason(null);
      }
    },
    [queue]
  );

  const handleCreateHistory = useCallback((): void => {
    clearQueue();
    sentFirstPromptRef.current = false;
    onCreateHistory();
  }, [clearQueue, onCreateHistory]);

  // What was queued belongs to the chat it was typed in, not the one the user opens.
  const handleSelectHistory = useCallback(
    (id: string): void => {
      if (id !== currentHistoryId) {
        clearQueue();
        sentFirstPromptRef.current = false;
      }
      onSelectHistory(id);
    },
    [clearQueue, currentHistoryId, onSelectHistory]
  );

  // When a reply ends, send everything queued during it as one prompt, unless the turn ended
  // waiting on an ask or failed; then hold the queue until the user sends it explicitly.
  const wasStreamingRef = useRef(isStreaming);
  useEffect(() => {
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = isStreaming;
    if (!wasStreaming || isStreaming || queue.length === 0 || queueHoldReason) {
      return;
    }
    if (hasPendingAsk(currentMessages)) {
      setQueueHoldReason("ask");
      return;
    }
    if (lastTurnFailed) {
      setQueueHoldReason("error");
      return;
    }
    clearQueue();
    submit(queue.join(QUEUE_SEPARATOR));
  }, [clearQueue, currentMessages, isStreaming, lastTurnFailed, submit, queue, queueHoldReason]);

  const runBlockCallback = useCallback(
    async (event: BlockChatEvent): Promise<void> => {
      setPendingElements((current) => ({
        ...current,
        [event.messageId]: [...(current[event.messageId] ?? []), event.elementId],
      }));
      const historyAtStart = historyIdRef.current;
      try {
        const result = await onBlockCallback?.(event);
        if (historyIdRef.current !== historyAtStart) {
          return;
        }
        if (result?.text) {
          const text = result.text;
          setAppendedByMessage((current) => {
            const existing = current[event.messageId] ?? [];
            return {
              ...current,
              [event.messageId]: [
                ...existing,
                {
                  content: text,
                  id: `block-text-${event.messageId}-${event.elementId}-${existing.length}`,
                  role: "assistant",
                },
              ],
            };
          });
        }
        if (result?.replace === "block" && result.blocks !== undefined) {
          const block = replacementBlock(result.blocks);
          if (block !== undefined) {
            setBlockOverrides((current) => ({
              ...current,
              [event.messageId]: {...(current[event.messageId] ?? {}), [event.blockId]: block},
            }));
          }
        }
      } finally {
        setPendingElements((current) => ({
          ...current,
          [event.messageId]: (current[event.messageId] ?? []).filter(
            (id) => id !== event.elementId
          ),
        }));
      }
    },
    [onBlockCallback]
  );

  const handleBlockEvent = useCallback(
    (event: BlockChatEvent): void => {
      if (event.action.kind === "reply") {
        if (isStreaming) {
          enqueue(event.action.text);
          return;
        }
        submit(event.action.text);
        return;
      }
      if (event.action.kind === "callback") {
        void runBlockCallback(event);
        return;
      }
      onBlockAction?.(event);
    },
    [enqueue, isStreaming, onBlockAction, submit, runBlockCallback]
  );

  const handleSubmit = useCallback((): void => {
    const trimmed = inputValue.trim();
    if (isStreaming) {
      if (!trimmed) {
        return;
      }
      enqueue(trimmed);
      setInputValue("");
      return;
    }
    const prompt = [...queue, trimmed].filter(Boolean).join(QUEUE_SEPARATOR);
    if (!prompt) {
      return;
    }
    setIsScrolledUp(false);
    clearQueue();
    submit(prompt);
    setInputValue("");
  }, [clearQueue, enqueue, inputValue, isStreaming, submit, queue]);

  const handleSendNow = useCallback((): void => {
    const prompt = [...queue, inputValue.trim()].filter(Boolean).join(QUEUE_SEPARATOR);
    if (!prompt || !onSendNow) {
      return;
    }
    setIsScrolledUp(false);
    clearQueue();
    setInputValue("");
    onSendNow(prompt);
  }, [clearQueue, inputValue, onSendNow, queue]);

  const isSendNowVisible = Boolean(onSendNow) && (isStreaming || queueHoldReason !== null);
  // A new chat has no id until its first reply starts, and the server can only stop a turn it can
  // find by id, so Send now waits for the id rather than starting a second conversation.
  const isSendNowBlocked = isStreaming && !currentHistoryId;
  const {width: windowWidth} = useWindowDimensions();
  // Below the desktop floor, Send now and Queue beside the input leave it no room to type, so
  // they move to their own row under it.
  const hasActionRow = isSendNowVisible && !isSupportedDesktopWidth({width: windowWidth});
  const composerActions = (
    <>
      {isSendNowVisible ? (
        <Box justifyContent="center" testID="gpt-composer-send-now">
          <Button
            disabled={(!inputValue.trim() && queue.length === 0) || isSendNowBlocked}
            iconName="forward"
            onClick={handleSendNow}
            testID="gpt-send-now"
            text="Send now"
            variant="outline"
          />
        </Box>
      ) : null}
      <Box justifyContent="center" testID="gpt-composer-send">
        <Button
          disabled={!inputValue.trim() && (isStreaming || queue.length === 0)}
          iconName="paper-plane"
          onClick={handleSubmit}
          testID="gpt-submit"
          text={isStreaming ? "Queue" : "Send"}
        />
      </Box>
    </>
  );

  // On web: Enter sends, Shift+Enter inserts a new line
  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;
  // Attach keydown listener directly to the textarea element for reliable Enter-to-send.
  // Tracked in state (not a ref) so the effect re-runs when the textarea remounts.
  const [inputElement, setInputElement] = useState<HTMLElement | null>(null);

  // On React Native Web the TextInput ref is the underlying DOM element.
  const handleInputRef = useCallback((ref: TextInputInstance | null) => {
    setInputElement(ref as unknown as HTMLElement | null);
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web") {
      return;
    }
    const el = inputElement;
    if (!el) {
      return;
    }
    const handler = (e: Event) => {
      const ke = e as KeyboardEvent;
      if (ke.key !== "Enter") {
        return;
      }
      if (ke.shiftKey || ke.metaKey) {
        return;
      }
      e.preventDefault();
      handleSubmitRef.current();
    };
    el.addEventListener("keydown", handler);
    return () => el.removeEventListener("keydown", handler);
  }, [inputElement]);

  // Image-only replies have no meaningful text, so copy the image instead of a placeholder.
  // Signals "copied" only after the clipboard write succeeds, and only for stored messages.
  const handleCopyMessage = useCallback(
    async (message: GPTChatMessage, index: number) => {
      const signalCopied = (): void => {
        if (index >= 0) {
          onMessageSignal?.(index, "copied");
        }
      };
      const firstImage = message.contentParts?.find(
        (part): part is ImageContentPart => part.type === "image"
      );
      if (firstImage && !message.content.trim()) {
        try {
          await copyImageToClipboard(firstImage);
          signalCopied();
        } catch (error) {
          console.warn("Failed to copy image", error);
        }
        return;
      }
      try {
        const Clipboard = await import("expo-clipboard");
        await Clipboard.setStringAsync(message.content);
        signalCopied();
      } catch (error) {
        console.warn("Failed to copy message", error);
      }
    },
    [onMessageSignal]
  );

  const scrollToBottom = useCallback(() => {
    scrollViewRef.current?.scrollToEnd({animated: true});
    setIsScrolledUp(false);
  }, []);

  const handleFilesSelected = useCallback(
    (files: SelectedFile[]) => {
      onAttachFiles?.(files);
    },
    [onAttachFiles]
  );

  const handleScroll = useCallback((offsetY: number) => {
    scrollOffsetRef.current = offsetY;
    const distanceFromBottom = contentHeightRef.current - offsetY - viewportHeightRef.current;
    setIsScrolledUp(distanceFromBottom > SCROLL_TO_BOTTOM_THRESHOLD);
  }, []);

  // Growing content (a streaming reply) must not count as the user scrolling up, but content
  // that shrinks to fit the viewport (switching to a short or empty chat) clears the flag.
  const handleContentLayout = useCallback(
    (event: {nativeEvent: {layout: {height: number; width: number; x: number; y: number}}}) => {
      contentHeightRef.current = event.nativeEvent.layout.height;
      if (contentHeightRef.current <= viewportHeightRef.current + SCROLL_TO_BOTTOM_THRESHOLD) {
        setIsScrolledUp(false);
      }
    },
    []
  );

  const handleViewportLayout = useCallback(
    (event: {nativeEvent: {layout: {height: number; width: number; x: number; y: number}}}) => {
      const nextHeight = event.nativeEvent.layout.height;
      viewportHeightRef.current = nextHeight;
      setViewportHeight(nextHeight);
    },
    []
  );

  const [scrollTrigger, setScrollTrigger] = useState(0);
  const prevMessagesRef = useRef(currentMessages);

  if (
    currentMessages !== prevMessagesRef.current &&
    (currentMessages.length !== prevMessagesRef.current.length ||
      currentMessages[currentMessages.length - 1]?.content !==
        prevMessagesRef.current[prevMessagesRef.current.length - 1]?.content)
  ) {
    prevMessagesRef.current = currentMessages;
    setScrollTrigger((prev) => prev + 1);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: scrollTrigger is intentionally used to trigger scroll on message changes
  useEffect(() => {
    if (!isScrolledUp) {
      scrollToBottom();
    }
  }, [scrollTrigger, isScrolledUp, scrollToBottom]);

  const handleStartRename = useCallback((id: string, currentTitle: string) => {
    renameSavedRef.current = false;
    setEditingHistoryId(id);
    setEditingTitle(currentTitle || "");
  }, []);

  const renameSavedRef = useRef(false);

  const handleFinishRename = useCallback(() => {
    if (renameSavedRef.current) {
      return;
    }
    renameSavedRef.current = true;
    if (editingHistoryId && editingTitle.trim()) {
      onUpdateTitle?.(editingHistoryId, editingTitle.trim());
    }
    setEditingHistoryId(null);
    setEditingTitle("");
  }, [editingHistoryId, editingTitle, onUpdateTitle]);

  const handleSuggestedPrompt = useCallback(
    (prompt: string) => {
      if (isStreaming) {
        enqueue(prompt);
        return;
      }
      submit(prompt);
    },
    [enqueue, isStreaming, submit]
  );

  const handleOpenApiKeyModal = useCallback(() => {
    setApiKeyDraft(geminiApiKey ?? "");
    setIsApiKeyModalVisible(true);
  }, [geminiApiKey]);

  const handleSaveApiKey = useCallback(() => {
    onGeminiApiKeyChange?.(apiKeyDraft);
    setIsApiKeyModalVisible(false);
  }, [apiKeyDraft, onGeminiApiKeyChange]);

  const isEmptyChat = currentMessages.length === 0;

  return (
    <Box direction="row" flex="grow" testID={testID}>
      {/* Sidebar */}
      {showHistory && (
        <HistorySidebar
          availableModels={availableModels}
          currentHistoryId={currentHistoryId}
          editingHistoryId={editingHistoryId}
          editingTitle={editingTitle}
          handleFinishRename={handleFinishRename}
          handleOpenApiKeyModal={handleOpenApiKeyModal}
          handleStartRename={handleStartRename}
          histories={histories}
          mcpServers={mcpServers}
          onCreateHistory={handleCreateHistory}
          onDeleteHistory={onDeleteHistory}
          onGeminiApiKeyChange={onGeminiApiKeyChange}
          onMemoryEdit={onMemoryEdit}
          onModelChange={onModelChange}
          onSelectHistory={handleSelectHistory}
          onUpdateTitle={onUpdateTitle}
          selectedModel={selectedModel}
          setEditingTitle={setEditingTitle}
          systemMemory={systemMemory}
        />
      )}

      {/* Chat Panel */}
      <Box alignItems="center" direction="column" flex="grow" padding={4}>
        <Box direction="column" flex="grow" maxWidth={760} width="100%">
          {/* Messages */}
          <Box flex="grow" marginBottom={3} onLayout={handleViewportLayout} testID="gpt-viewport">
            <Box
              flex="grow"
              gap={5}
              onScroll={handleScroll}
              scroll={true}
              scrollRef={scrollViewRef}
            >
              <Box flex="grow" gap={5} onLayout={handleContentLayout} testID="gpt-messages">
                {isEmptyChat ? (
                  <EmptyChatHero
                    handleSuggestedPrompt={handleSuggestedPrompt}
                    isStreaming={isStreaming}
                    mascot={mascot}
                    suggestedPrompts={suggestedPrompts}
                    viewportHeight={viewportHeight}
                  />
                ) : (
                  <>
                    <MessageList
                      allowHtml={allowHtml}
                      appendedByMessage={appendedByMessage}
                      askErrors={askErrors}
                      blockOverrides={blockOverrides}
                      chatId={currentHistoryId}
                      currentMessages={currentMessages}
                      handleCopyMessage={handleCopyMessage}
                      hostActions={hostActions}
                      imageHosts={imageHosts}
                      isStreaming={isReplyStreaming ?? isStreaming}
                      onAskSubmit={onAskSubmit}
                      onBlockEvent={handleBlockEvent}
                      onRateComment={onRateComment}
                      onRateFeedback={onRateFeedback}
                      pendingElements={pendingElements}
                      resolveAskFiles={resolveAskFiles}
                      resolveDataset={resolveDataset}
                      resolveImage={resolveImage}
                      toolLabel={toolLabel}
                      uiBlocks={uiBlocks}
                    />
                    <StreamingIndicator
                      isStreaming={
                        isStreaming &&
                        !(
                          uiBlocks &&
                          currentMessages[currentMessages.length - 1]?.role === "assistant"
                        )
                      }
                    />
                  </>
                )}
              </Box>
            </Box>
          </Box>

          <ScrollToBottomButton
            isScrolledUp={isScrolledUp && !isEmptyChat}
            scrollToBottom={scrollToBottom}
          />
          <AttachmentSection attachments={attachments} onRemoveAttachment={onRemoveAttachment} />
          <MessageQueue
            canSendNow={Boolean(onSendNow)}
            holdReason={queueHoldReason}
            onRemove={handleRemoveQueued}
            queue={queue}
          />

          {/* Input */}
          <Box direction="row" gap={2} testID="gpt-composer">
            {onAttachFiles ? (
              <Box justifyContent="center" testID="gpt-composer-attach">
                <AttachButton
                  handleFilesSelected={handleFilesSelected}
                  isStreaming={isStreaming}
                  onAttachFiles={onAttachFiles}
                />
              </Box>
            ) : null}
            {mcpTools && mcpTools.length > 0 ? (
              <Box justifyContent="center" testID="gpt-composer-tools">
                <Button
                  accessibilityLabel="Show available tools"
                  iconName="wrench"
                  onClick={() => setIsToolsModalVisible(true)}
                  size="sm"
                  testID="gpt-tools-button"
                  text="Tools"
                  variant="outline"
                />
              </Box>
            ) : null}
            <Box flex="grow" justifyContent="center">
              <TextArea
                blurOnSubmit={false}
                grow
                inputRef={handleInputRef}
                maxHeight={COMPOSER_MAX_HEIGHT}
                onChange={setInputValue}
                placeholder="Type a message..."
                testID="gpt-input"
                value={inputValue}
              />
            </Box>
            {hasActionRow ? null : composerActions}
          </Box>
          {hasActionRow ? (
            <Box direction="row" gap={2} justifyContent="end" testID="gpt-composer-actions">
              {composerActions}
            </Box>
          ) : null}
        </Box>
      </Box>

      <ApiKeyModal
        apiKeyDraft={apiKeyDraft}
        handleSaveApiKey={handleSaveApiKey}
        isVisible={isApiKeyModalVisible}
        onDismiss={() => setIsApiKeyModalVisible(false)}
        onGeminiApiKeyChange={onGeminiApiKeyChange}
        setApiKeyDraft={setApiKeyDraft}
      />
      <ToolsModal
        isVisible={isToolsModalVisible}
        mcpTools={mcpTools ?? []}
        onDismiss={() => setIsToolsModalVisible(false)}
      />
    </Box>
  );
};
