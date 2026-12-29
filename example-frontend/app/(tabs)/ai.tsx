import type {BlocksDocument} from "@terreno/blocks";
import {useSession} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import {useFeatureFlags} from "@terreno/syncdb/flags";
import {useMCPTools} from "@terreno/syncdb/mcp";
import {useApiClient, useMutate, useQuery} from "@terreno/syncdb/react";
import {
  type AskSubmission,
  type BlockChatEvent,
  Box,
  Button,
  GPTChat,
  type GPTChatArtifactRef,
  type GPTChatArtifactShare,
  type GPTChatHistory,
  type GPTChatMessage,
  type GPTChatProps,
  type GPTChatResolvedArtifact,
  type GPTChatSidePanelHelpers,
  Heading,
  isSupportedDesktopWidth,
  type MCPToolDetail,
  type MessageContentPart,
  Modal,
  type SelectedFile,
  selectedFileMimeType,
  Text,
  type ToolLabelInput,
  useStoredState,
} from "@terreno/ui";
import type {Href} from "expo-router";
import {router, useIsFocused} from "expo-router";
import type React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
  type ImageSourcePropType,
  Linking,
  Platform,
  Image as RNImage,
  useWindowDimensions,
} from "react-native";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {ArtifactDetails} from "@/components/ArtifactDetails";
import {StudioPanel} from "@/components/StudioPanel";
import {WorkspacePicker} from "@/components/WorkspacePicker";
import {useSyncDbReady} from "@/hooks/useSyncDbReady";
import {useWorkspace} from "@/hooks/useWorkspace";
import {type ArtifactResponse, toResolvedArtifact} from "@/lib/artifacts";
import {bearerAuthHeaders} from "@/lib/authHeaders";
import {type ChatTurn, createChatTurn} from "@/lib/chatTurn";
import {fileUploadsEnabledFromFlags} from "@/lib/fileUploads";
import {
  answerHistoryId,
  askErrorsFromBody,
  askMessage,
  createAskFilesResolver,
  createAskFileUploader,
  errorDetailFromBody,
  readJson,
  withInterruptedReply,
  withoutEmptyAssistant,
  withResolvedAsk,
  withToolResult,
} from "@/lib/gptAsks";
import {componentCaption, historyIdOf, mapHistoryToChat} from "@/lib/gptHistoryChat";
import {selectGptMascotIndex} from "@/lib/gptMascot";
import {createPhotoImageResolver} from "@/lib/photoLibraryImages";
import {
  useAiModelsQuery,
  useArtifactsShareMutation,
  useGetAuthMeQuery,
  useLazyArtifactsVersionsQuery,
  useLazyGetGptArtifactsByIdQuery,
  useLazyGetGptDatasetsByIdQuery,
  useLazyPhotoLibraryUrlQuery,
  usePatchGptHistoriesByIdRatingMutation,
  usePostAiObservabilityTracesByIdFeedbackMutation,
  usePostFilesUploadMutation,
  usePostGptActionsMutation,
} from "@/store/apiSdk";
import {authProvider, GPT_HISTORIES_COLLECTION} from "@/store/syncdb";
import {getActiveWorkspaceId, workspaceHeaders} from "@/store/workspace";
import type {GptHistory} from "@/types/gptHistory";

type AskErrors = NonNullable<GPTChatProps["askErrors"]>;

/** A transcript message with the reply's observability trace id, when the history stored one. */
interface ChatMessageWithTrace extends GPTChatMessage {
  traceId?: string;
}

/** Selectable AI chat models returned by GET /ai/models. */
interface AiModelsResponse {
  models?: Array<{label: string; value: string}>;
}

/** Row text for built-in AI tools; other tools keep GPTChat's default label. */
const toolLabel = ({args, result, toolName}: ToolLabelInput): string | undefined => {
  if (toolName === "load_skill") {
    return typeof args.name === "string" ? `Used skill ${args.name}` : "Used skill";
  }
  if (toolName !== "generate_image") {
    return undefined;
  }
  if (result === undefined) {
    return "Generating image…";
  }
  const hasError =
    typeof result === "object" &&
    result !== null &&
    "error" in result &&
    typeof result.error === "string";
  return hasError ? "Image not generated" : "Generated image";
};

/** Cached artifact requests (the Studio list and open artifacts) to reload after a tool saves one. */
const ARTIFACT_TAGS = ["artifacts"];

interface TurnRequest {
  body: Record<string, unknown>;
  /**
   * The ask a prompt turn leaves behind. When no `{askResolved}` cancels it, another tab resolved
   * it first, so the saved conversation is shown after the turn.
   */
  pendingAskId?: string;
  /** The turn this request belongs to; a released turn stops reading and writing. */
  turn: ChatTurn;
  /** The answer this turn sends, so its `{askResolved}` event can show what the user chose. */
  submitted?: AskSubmission;
}

type TurnOutcome =
  | {kind: "streamed"}
  | {fields: AskErrors[string]; kind: "invalidAnswer"}
  | {detail: string; kind: "conflict"};

/** Bearer header for the SSE and rating requests, from the same session the sync client uses. */
const sessionAuthHeaders = (): Promise<Record<string, string>> =>
  bearerAuthHeaders(authProvider.getToken);

const IMAGE_MIME_PREFIXES = ["image/"];

const isImageMimeType = (mimeType: string): boolean =>
  IMAGE_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix));

const readFileAsBase64DataUrl = async (uri: string, _mimeType: string): Promise<string> => {
  const response = await fetch(uri);
  const blob = await response.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      resolve(reader.result as string);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
};

/** The multipart part for a picked file: a typed Blob on web, a `{uri, name, type}` part on native. */
const uploadFormData = async (file: SelectedFile): Promise<FormData> => {
  const form = new FormData();
  const type = selectedFileMimeType(file);
  if (Platform.OS !== "web") {
    form.append("file", {name: file.name, type, uri: file.uri} as unknown as Blob);
    return form;
  }
  const blob = await (await fetch(file.uri)).blob();
  form.append("file", new Blob([blob], {type}), file.name);
  return form;
};

/** One `data:` event from POST /gpt/prompt or GET /gpt/histories/:id/stream. */
interface GptStreamEvent {
  /** An artifact a chat tool made or changed. */
  artifact?: {artifactId: string};
  done?: boolean;
  error?: string;
  file?: {filename?: string; mimeType?: string; url: string};
  historyId?: string;
  image?: {mimeType?: string; url: string};
  /** Another prompt sent with `interrupt: true` stopped this reply; `{done}` follows. */
  interrupted?: boolean;
  /** Resume only: the persisted reply was rewritten; `text` is the whole reply. */
  replace?: boolean;
  resumed?: boolean;
  started?: boolean;
  streamId?: string;
  text?: string;
  title?: string;
  toolCall?: GPTChatMessage["toolCall"];
  toolResult?: GPTChatMessage["toolResult"];
}

/** Read an SSE response body and hand each parsed `data:` event to `onEvent`. */
const readSseEvents = async (
  response: Response,
  onEvent: (event: GptStreamEvent) => void
): Promise<void> => {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("No response body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const {done, value} = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, {stream: true});
    const lines = buffer.split("\n");
    // Keep the last potentially incomplete line in the buffer
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data: ")) {
        continue;
      }
      let event: GptStreamEvent;
      try {
        event = JSON.parse(trimmed.slice(6));
      } catch {
        // Skip malformed JSON lines
        continue;
      }
      onEvent(event);
    }
  }
};

/** The in-flight reply of a stored history, if /gpt/prompt is still streaming it. */
const findStreamingReply = (history?: GptHistory): {text: string} | undefined => {
  const last = history?.prompts[history.prompts.length - 1];
  return last?.type === "assistant" && last.status === "streaming"
    ? {text: last.text ?? ""}
    : undefined;
};

/**
 * Fallback model list used before the backend responds (or if the request fails). The live list is
 * fetched from GET /ai/models, which reflects the backend's allow-list and Vertex enabled models.
 */
const FALLBACK_MODELS = [
  {label: "Gemini 3.8 Flash", value: "gemini-3.8-flash"},
  {label: "Gemini 4 Neon", value: "gemini-4-neon"},
  {label: "Gemini 4 Argon", value: "gemini-4-argon"},
  {label: "Gemini 3.5 Flash Lite", value: "gemini-3.5-flash-lite"},
  {label: "Gemini 3.1 Pro", value: "gemini-3.1-pro-preview"},
  {label: "Gemini Nano Banana 3", value: "gemini-nano-banana-3"},
  {label: "Gemini Nano Banana 2.1", value: "gemini-nano-banana-2.1"},
];

/** Default selection — a balanced model that matches the example backend's default. */
const DEFAULT_MODEL_VALUE = "gemini-3.8-flash";

/** Newest conversation first in the sidebar, as the server's list sorts them. */
const HISTORIES_SORT = "-updated";

const STALE_ASK_DETAIL = "This question is no longer waiting for an answer.";

const GPT_MASCOT_IMAGES: ImageSourcePropType[] = [
  require("../../assets/gptMascots/mascot-1.png"),
  require("../../assets/gptMascots/mascot-2.png"),
  require("../../assets/gptMascots/mascot-3.png"),
  require("../../assets/gptMascots/mascot-4.png"),
];

const AiScreen: React.FC = () => {
  const [currentHistoryId, setCurrentHistoryId] = useState<string | undefined>(undefined);
  // Remember the open chat so a reload can reopen it and re-attach to an in-flight reply
  // `null` means no open chat: storage cannot hold `undefined`, which would not parse back.
  const [storedHistoryId, setStoredHistoryId, isStoredHistoryIdLoading] = useStoredState<
    string | null
  >("gptCurrentHistoryId", null);
  const hasRestoredHistoryRef = useRef(false);
  const resumeAbortRef = useRef<AbortController | null>(null);
  // The /gpt/prompt turn being read, so Send now can stop reading it.
  const promptTurnRef = useRef<ChatTurn | null>(null);
  const [currentMessages, setCurrentMessages] = useState<GPTChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  // True when the last turn ended in an error, so GPTChat holds messages queued during it.
  const [lastTurnFailed, setLastTurnFailed] = useState<boolean>(false);
  const [askErrors, setAskErrors] = useState<AskErrors>({});
  // Bumped when a turn starts or another conversation opens, so a late reload of the saved
  // conversation never replaces newer messages.
  const transcriptVersionRef = useRef(0);
  // Bumped whenever the user opens another chat, starts a new one, or deletes the open one, so a
  // Send now that waited on an earlier turn knows the chat it was pressed in is gone.
  const chatSessionRef = useRef(0);
  // Set while a Send now waits for the turn before it to go out, so a second Send now pressed in
  // that wait queues behind it (and stops it) instead of posting alongside it.
  const sendNowWaitRef = useRef<Promise<void> | null>(null);
  // The conversation each streamed ask waits in, so it can be answered before `{done}` arrives.
  const askHistoryIdsRef = useRef(new Map<string, string>());
  const [geminiApiKey, setGeminiApiKey] = useStoredState<string>("geminiApiKey", "");
  const [attachments, setAttachments] = useState<SelectedFile[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>(DEFAULT_MODEL_VALUE);
  const [mascotIndex] = useState<number>(() => selectGptMascotIndex(Math.random()));
  const [postFilesUpload] = usePostFilesUploadMutation();
  const [postGptActions] = usePostGptActionsMutation();
  const [fetchArtifact] = useLazyGetGptArtifactsByIdQuery();
  const [fetchArtifactVersions] = useLazyArtifactsVersionsQuery();
  const [shareArtifact] = useArtifactsShareMutation();
  const workspace = useWorkspace();
  const [fetchDataset] = useLazyGetGptDatasetsByIdQuery();
  const [fetchPhotoUrl] = useLazyPhotoLibraryUrlQuery();
  // `file:<id>` image sources are photo library ids from the agent's `findPhotos` tool.
  const resolveImage = useMemo(
    () => createPhotoImageResolver({fetchUrl: (id) => fetchPhotoUrl(id).unwrap()}),
    [fetchPhotoUrl]
  );
  // Uploads each file picked for a `files` ask; without a GCS bucket the server has no file
  // routes, and the resolver sends data URLs instead.
  const resolveAskFiles = useMemo(
    () =>
      createAskFilesResolver({
        upload: createAskFileUploader({
          send: async (file) => postFilesUpload(await uploadFormData(file)),
        }),
      }),
    [postFilesUpload]
  );

  const mascot = useMemo(
    (): React.ReactElement => (
      <Box alignItems="center" gap={3} testID="example-gpt-mascot">
        <RNImage
          accessibilityLabel="Terreno plant robot mascot"
          resizeMode="cover"
          source={GPT_MASCOT_IMAGES[mascotIndex]}
          style={{borderRadius: 112, height: 224, width: 224}}
          testID={`example-gpt-mascot-${mascotIndex + 1}`}
        />
        <Heading align="center" size="md">
          Ask anything about Terreno.
        </Heading>
      </Box>
    ),
    [mascotIndex]
  );

  const apiClient = useApiClient();
  const {userId} = useSession();
  const {data: me} = useGetAuthMeQuery(undefined, {skip: !userId});
  const {flags, isLoading: isFlagsLoading} = useFeatureFlags({
    // The root OpenFeatureBridge refetches the shared flag query on socket pushes.
    skip: !userId,
    socket: null,
    userId,
  });
  const fileUploadsEnabled = fileUploadsEnabledFromFlags({flags, isLoading: isFlagsLoading});

  // Drop staged files when an admin turns the file-uploads flag off.
  useEffect(() => {
    if (!fileUploadsEnabled) {
      setAttachments([]);
    }
  }, [fileUploadsEnabled]);

  const modelsData = useAiModelsQuery(undefined, {skip: !userId}).data as
    | AiModelsResponse
    | undefined;

  // Prefer the live model list from the backend; fall back to the static list until it loads.
  const availableModels = useMemo(
    () => (modelsData?.models?.length ? modelsData.models : FALLBACK_MODELS),
    [modelsData]
  );
  // Local-first: the synced store holds the user's conversations. New ones that /gpt/prompt
  // saves, and every rename or delete from another device, arrive over sync.
  const historyRows = useQuery<GptHistory>(GPT_HISTORIES_COLLECTION, {sort: HISTORIES_SORT});
  const {remove: removeHistory, update: updateHistory} = useMutate(GPT_HISTORIES_COLLECTION);
  const isSyncDbReady = useSyncDbReady();
  const {tools: mcpToolsRaw} = useMCPTools({authProvider});
  const mcpTools: MCPToolDetail[] = useMemo(
    () =>
      mcpToolsRaw.map((tool) => ({
        description: tool.description,
        inputSchema: tool.inputSchema,
        name: tool.name,
      })),
    [mcpToolsRaw]
  );

  const histories: GPTChatHistory[] = useMemo(
    () => historyRows.map(mapHistoryToChat),
    [historyRows]
  );

  /** Build a handler that applies stream events to the open chat, starting from `initialText`. */
  const createStreamEventHandler = useCallback(
    (initialText: string) => {
      let assistantText = initialText;
      const setAssistantText = (text: string): void => {
        assistantText = text;
        setCurrentMessages((prev) => {
          const updated = [...prev];
          const lastIdx = updated.length - 1;
          // Update existing assistant message or create one
          if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
            updated[lastIdx] = {...updated[lastIdx], content: text};
          } else {
            updated.push({content: text, role: "assistant"});
          }
          return updated;
        });
      };

      return (data: GptStreamEvent): void => {
        if (data.interrupted) {
          setCurrentMessages(withInterruptedReply);
        } else if (data.started && data.historyId) {
          // The backend saved the turn before streaming; a reload can now resume it
          setCurrentHistoryId(data.historyId);
        } else if (data.replace && typeof data.text === "string") {
          setAssistantText(data.text);
        } else if (data.text) {
          setAssistantText(assistantText + data.text);
        } else if (data.toolCall) {
          const toolCall = data.toolCall;
          setCurrentMessages((prev) => [
            ...prev,
            {content: `Tool call: ${toolCall.toolName}`, role: "tool-call", toolCall},
          ]);
          // Add a new empty assistant message for continued text after tool results
          assistantText = "";
          setCurrentMessages((prev) => [...prev, {content: "", role: "assistant"}]);
        } else if (data.toolResult) {
          const toolResult = data.toolResult;
          // Insert tool result before the last empty assistant message
          setCurrentMessages((prev) => {
            const updated = [...prev];
            const lastIdx = updated.length - 1;
            if (
              lastIdx >= 0 &&
              updated[lastIdx].role === "assistant" &&
              !updated[lastIdx].content
            ) {
              updated.splice(lastIdx, 0, {
                content: `Tool result: ${toolResult.toolName}`,
                role: "tool-result",
                toolResult,
              });
            }
            return updated;
          });
        } else if (data.artifact) {
          apiClient.invalidateTags(ARTIFACT_TAGS);
        } else if (data.image || data.file) {
          const part: MessageContentPart = data.image
            ? {mimeType: data.image.mimeType, type: "image", url: data.image.url}
            : {
                filename: data.file?.filename,
                mimeType: data.file?.mimeType ?? "",
                type: data.file?.mimeType?.startsWith("image/") ? "image" : "file",
                url: data.file?.url ?? "",
              };
          setCurrentMessages((prev) => {
            const updated = [...prev];
            const lastIdx = updated.length - 1;
            if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
              const existing = updated[lastIdx].contentParts ?? [];
              updated[lastIdx] = {...updated[lastIdx], contentParts: [...existing, part]};
            } else {
              updated.push({content: "", contentParts: [part], role: "assistant"});
            }
            return updated;
          });
        } else if (data.done) {
          // Clean up trailing empty assistant messages
          setCurrentMessages(withoutEmptyAssistant);
          if (data.historyId) {
            setCurrentHistoryId(data.historyId);
          }
        } else if (data.error) {
          console.error("SSE error:", data.error);
          setLastTurnFailed(true);
          setCurrentMessages((prev) => [
            ...withoutEmptyAssistant(prev),
            {content: `Error: ${data.error}`, role: "assistant"},
          ]);
        }
      };
    },
    [apiClient]
  );

  const stopResume = useCallback(() => {
    resumeAbortRef.current?.abort();
    resumeAbortRef.current = null;
  }, []);

  /** Re-attach to a reply another page load started, continuing after `partialText`. */
  const resumeStream = useCallback(
    async (historyId: string, partialText: string) => {
      stopResume();
      const controller = new AbortController();
      resumeAbortRef.current = controller;
      setIsStreaming(true);
      try {
        const response = await fetch(
          `${baseUrl}/gpt/histories/${encodeURIComponent(historyId)}/stream?offset=${partialText.length}`,
          {headers: await sessionAuthHeaders(), signal: controller.signal}
        );
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        // The final stored reply reaches the sidebar over sync.
        await readSseEvents(response, createStreamEventHandler(partialText));
      } catch (err) {
        if (!controller.signal.aborted) {
          console.error("Error resuming reply:", err);
          // A reply that could not be resumed ended badly, so messages queued during it hold.
          setLastTurnFailed(true);
        }
      } finally {
        if (resumeAbortRef.current === controller) {
          resumeAbortRef.current = null;
          setIsStreaming(false);
        }
      }
    },
    [createStreamEventHandler, stopResume]
  );

  /** The chat is done with its turn: it keeps running on the server but no longer writes here. */
  const releasePromptTurn = useCallback((): void => {
    const turn = promptTurnRef.current;
    promptTurnRef.current = null;
    void turn?.release();
  }, []);

  const handleSelectHistory = useCallback(
    (id: string) => {
      const history = histories.find((h) => h.id === id);
      if (!history) {
        return;
      }
      hasRestoredHistoryRef.current = true;
      stopResume();
      // A turn still running in the chat being left no longer owns the streaming state.
      releasePromptTurn();
      chatSessionRef.current += 1;
      transcriptVersionRef.current += 1;
      setIsStreaming(false);
      setLastTurnFailed(false);
      setCurrentHistoryId(id);
      setCurrentMessages(history.prompts);
      const streamingReply = findStreamingReply(historyRows.find((h) => historyIdOf(h) === id));
      if (streamingReply) {
        void resumeStream(id, streamingReply.text);
      }
    },
    [histories, historyRows, releasePromptTurn, resumeStream, stopResume]
  );

  const handleCreateHistory = useCallback(() => {
    hasRestoredHistoryRef.current = true;
    stopResume();
    releasePromptTurn();
    chatSessionRef.current += 1;
    transcriptVersionRef.current += 1;
    setIsStreaming(false);
    setLastTurnFailed(false);
    setCurrentHistoryId(undefined);
    setCurrentMessages([]);
  }, [releasePromptTurn, stopResume]);

  // Below the desktop floor the history sidebar would squeeze the chat into a strip, so the
  // chat takes the full width and history moves into a sheet opened from the header.
  const {width: windowWidth} = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const isDesktopLayout = isSupportedDesktopWidth({width: windowWidth});
  const isFocused = useIsFocused();
  const [isStudioOpen, setIsStudioOpen] = useState(false);
  const [isHistorySheetOpen, setIsHistorySheetOpen] = useState(false);

  const handleOpenHistorySheet = useCallback((): void => {
    setIsHistorySheetOpen(true);
  }, []);

  const handleCloseHistorySheet = useCallback((): void => {
    setIsHistorySheetOpen(false);
  }, []);

  const handleSelectSheetHistory = useCallback(
    (id: string): void => {
      handleSelectHistory(id);
      setIsHistorySheetOpen(false);
    },
    [handleSelectHistory]
  );

  const handleNewSheetChat = useCallback((): void => {
    handleCreateHistory();
    setIsHistorySheetOpen(false);
  }, [handleCreateHistory]);

  // Reopen the chat that was open before a reload once its row is in the synced store. After a
  // fresh login the row arrives with the first sync, so this waits for it instead of giving up.
  useEffect(() => {
    if (!userId || hasRestoredHistoryRef.current || isStoredHistoryIdLoading) {
      return;
    }
    if (!storedHistoryId) {
      hasRestoredHistoryRef.current = true;
      return;
    }
    if (histories.some((history) => history.id === storedHistoryId)) {
      handleSelectHistory(storedHistoryId);
    }
  }, [handleSelectHistory, histories, isStoredHistoryIdLoading, storedHistoryId, userId]);

  // Persist the open chat id once the restore above has run, or the user opened another chat
  useEffect(() => {
    if (!userId) {
      return;
    }
    if (!hasRestoredHistoryRef.current) {
      if (currentHistoryId === undefined) {
        return;
      }
      hasRestoredHistoryRef.current = true;
    }
    void setStoredHistoryId(currentHistoryId ?? null);
  }, [currentHistoryId, setStoredHistoryId, userId]);

  // Stop following a resumed reply when leaving the screen
  useEffect(() => stopResume, [stopResume]);

  // Local-first delete: the row leaves the sidebar now and the outbox sends it to the server.
  const handleDeleteHistory = useCallback(
    (id: string): void => {
      if (!isSyncDbReady) {
        console.warn("Chats can be deleted once sync has started.");
        return;
      }
      try {
        removeHistory({id});
      } catch (err) {
        console.error("Error deleting history:", err);
        return;
      }
      if (currentHistoryId === id) {
        stopResume();
        releasePromptTurn();
        chatSessionRef.current += 1;
        setIsStreaming(false);
        setLastTurnFailed(false);
        setCurrentHistoryId(undefined);
        setCurrentMessages([]);
      }
    },
    [currentHistoryId, isSyncDbReady, releasePromptTurn, removeHistory, stopResume]
  );

  // Local-first rename: the sidebar shows the new title now and the outbox sends it.
  const handleUpdateTitle = useCallback(
    (id: string, title: string): void => {
      if (!isSyncDbReady) {
        console.warn("Chats can be renamed once sync has started.");
        return;
      }
      try {
        updateHistory({data: {title}, id});
      } catch (err) {
        console.error("Error updating history title:", err);
      }
    },
    [isSyncDbReady, updateHistory]
  );

  const handleAttachFiles = useCallback((files: SelectedFile[]) => {
    setAttachments((prev) => [...prev, ...files]);
  }, []);

  const handleRemoveAttachment = useCallback((index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleRateFeedback = useCallback(
    async (promptIndex: number, rating: "up" | "down" | null) => {
      if (!currentHistoryId) {
        return;
      }
      try {
        await fetch(`${baseUrl}/gpt/histories/${encodeURIComponent(currentHistoryId)}/rating`, {
          body: JSON.stringify({promptIndex, rating}),
          headers: {...(await sessionAuthHeaders()), "Content-Type": "application/json"},
          method: "PATCH",
        });
        // Update local state
        setCurrentMessages((prev) => {
          const updated = [...prev];
          if (promptIndex < updated.length) {
            updated[promptIndex] = {
              ...updated[promptIndex],
              rating: rating ?? undefined,
              // A changed vote starts a fresh comment.
              ratingComment: undefined,
            };
          }
          return updated;
        });
      } catch (err) {
        console.error("Error rating message:", err);
      }
    },
    [currentHistoryId]
  );

  const [rateWithComment] = usePatchGptHistoriesByIdRatingMutation();

  // Re-sends the message's rating with a comment; the backend records it on the reply's trace.
  const handleRateComment = useCallback(
    async (promptIndex: number, comment: string): Promise<void> => {
      const rating = currentMessages[promptIndex]?.rating;
      if (!currentHistoryId || !rating) {
        return;
      }
      // unwrap() throws on an error status, so the comment field keeps the text for a retry.
      await rateWithComment({body: {comment, promptIndex, rating}, id: currentHistoryId}).unwrap();
      setCurrentMessages((prev) => {
        const updated = [...prev];
        if (promptIndex < updated.length) {
          updated[promptIndex] = {...updated[promptIndex], ratingComment: comment};
        }
        return updated;
      });
    },
    [currentHistoryId, currentMessages, rateWithComment]
  );

  const [sendTraceFeedback] = usePostAiObservabilityTracesByIdFeedbackMutation();

  // Passive signal: a copied reply is recorded on its trace when it has one.
  const handleMessageSignal = useCallback(
    (promptIndex: number, signal: "copied"): void => {
      // A reply streamed in this session has no traceId on the transcript yet; the synced
      // history row the turn saved does.
      const syncedRow = historyRows.find((row) => historyIdOf(row) === currentHistoryId)?.prompts[
        promptIndex
      ];
      const traceId =
        (currentMessages[promptIndex] as ChatMessageWithTrace | undefined)?.traceId ??
        syncedRow?.traceId;
      if (!traceId) {
        return;
      }
      sendTraceFeedback({body: {signal}, id: traceId})
        .unwrap()
        .catch((error: unknown) => {
          console.warn("Failed to record copy signal", error);
        });
    },
    [currentHistoryId, currentMessages, historyRows, sendTraceFeedback]
  );

  /**
   * Replaces the transcript with the saved conversation, for turns whose stream left rows out.
   * Reads the server's copy rather than the synced row, which may not have caught up with the
   * turn that just ended.
   */
  const syncConversation = useCallback(
    async (historyId: string): Promise<void> => {
      const version = transcriptVersionRef.current;
      try {
        const history = await apiClient.request<GptHistory>({
          method: "GET",
          url: `/gpt/histories/${encodeURIComponent(historyId)}`,
        });
        if (transcriptVersionRef.current === version) {
          setCurrentMessages(mapHistoryToChat(history).prompts);
        }
      } catch (err) {
        console.warn("Could not reload the conversation:", err);
      }
    },
    [apiClient]
  );

  /**
   * Sends one turn to /gpt/prompt, either a new prompt or an answer to the pending ask, and applies
   * its SSE events to the transcript. An answer that fails validation and an ask that is no longer
   * pending come back as outcomes instead of errors.
   */
  const runTurn = useCallback(
    async ({
      body,
      pendingAskId: askBeforeTurn,
      submitted,
      turn,
    }: TurnRequest): Promise<TurnOutcome> => {
      const headers: Record<string, string> = {
        ...(await sessionAuthHeaders()),
        // Artifacts the chat tools make land in the workspace picked above the chat.
        ...workspaceHeaders(getActiveWorkspaceId()),
        "Content-Type": "application/json",
      };
      if (geminiApiKey) {
        headers["x-ai-api-key"] = geminiApiKey;
      }
      // Never aborted: a request cut off before it went out would lose the user's prompt.
      turn.markSent();
      const response = await fetch(`${baseUrl}/gpt/prompt`, {
        body: JSON.stringify(body),
        headers,
        method: "POST",
      });
      if (turn.isReleased()) {
        void response.body?.cancel();
        return {kind: "streamed"};
      }

      if (response.status === 400 && submitted) {
        const fields = askErrorsFromBody(await readJson(response));
        if (!fields) {
          throw new Error("HTTP 400");
        }
        return {fields, kind: "invalidAnswer"};
      }
      if (response.status === 409) {
        const detail = errorDetailFromBody(await readJson(response));
        return {detail: detail ?? STALE_ASK_DETAIL, kind: "conflict"};
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("No response body");
      }

      const decoder = new TextDecoder();
      let assistantText = "";
      let buffer = "";
      let finishedHistoryId: string | undefined;
      let pendingAskId: string | undefined;
      let hasVisibleEvents = false;
      const streamedAskIds = new Set<string>();
      const resolvedAskIds = new Set<string>();

      while (true) {
        const {done, value} = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, {stream: true});
        const lines = buffer.split("\n");
        // Keep the last potentially incomplete line in the buffer
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          // A turn the chat let go (Send now, or leaving the chat) never writes over what replaced it.
          if (turn.isReleased()) {
            void reader.cancel();
            return {kind: "streamed"};
          }
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) {
            continue;
          }

          try {
            const data = JSON.parse(trimmed.slice(6));

            if (data.interrupted) {
              // Another tab's Send now stopped this reply; `{done}` follows.
              setCurrentMessages(withInterruptedReply);
            } else if (data.started && typeof data.historyId === "string") {
              // The turn is saved, so a Send now during it continues this conversation.
              setCurrentHistoryId(data.historyId);
            } else if (data.replace === "text" && typeof data.text === "string") {
              hasVisibleEvents = true;
              assistantText = data.text;
              const updatedText = assistantText;
              setCurrentMessages((prev) => {
                const updated = [...prev];
                const lastIdx = updated.length - 1;
                if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
                  updated[lastIdx] = {...updated[lastIdx], content: updatedText};
                } else {
                  updated.push({content: updatedText, role: "assistant"});
                }
                return updated;
              });
            } else if (data.text) {
              hasVisibleEvents = true;
              assistantText += data.text;
              const updatedText = assistantText;
              setCurrentMessages((prev) => {
                const updated = [...prev];
                const lastIdx = updated.length - 1;
                // Update existing assistant message or create one
                if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
                  updated[lastIdx] = {...updated[lastIdx], content: updatedText};
                } else {
                  updated.push({content: updatedText, role: "assistant"});
                }
                return updated;
              });
            } else if (data.toolCall) {
              hasVisibleEvents = true;
              setCurrentMessages((prev) => [
                ...prev,
                {
                  content: `Tool call: ${data.toolCall.toolName}`,
                  role: "tool-call",
                  toolCall: data.toolCall,
                },
              ]);
              // Add a new empty assistant message for continued text after tool results
              assistantText = "";
              setCurrentMessages((prev) => [...prev, {content: "", role: "assistant"}]);
            } else if (data.toolResult) {
              hasVisibleEvents = true;
              const {toolResult} = data;
              // Text after a result that lands last starts a new reply instead of repeating the old one.
              assistantText = "";
              setCurrentMessages((prev) => withToolResult({messages: prev, toolResult}));
            } else if (data.ask) {
              hasVisibleEvents = true;
              streamedAskIds.add(data.ask.toolCallId);
              if (typeof data.historyId === "string") {
                askHistoryIdsRef.current.set(data.ask.toolCallId, data.historyId);
              }
              const message = askMessage(data.ask);
              assistantText = "";
              setCurrentMessages((prev) => [...withoutEmptyAssistant(prev), message]);
            } else if (data.askResolved) {
              hasVisibleEvents = true;
              const {action, toolCallId} = data.askResolved;
              resolvedAskIds.add(toolCallId);
              setCurrentMessages((prev) =>
                withResolvedAsk({action, messages: prev, submitted, toolCallId})
              );
            } else if (data.artifact) {
              // An artifact a chat tool made or changed shows as a card on the reply, and in Studio.
              hasVisibleEvents = true;
              apiClient.invalidateTags(ARTIFACT_TAGS);
              const part: MessageContentPart = {
                artifactId: data.artifact.artifactId,
                ...(data.artifact.displayUrl ? {displayUrl: data.artifact.displayUrl} : {}),
                kind: data.artifact.kind,
                name: data.artifact.name,
                type: "artifact",
                versionId: data.artifact.versionId,
              };
              setCurrentMessages((prev) => {
                const updated = [...prev];
                const lastIdx = updated.length - 1;
                if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
                  const existing = updated[lastIdx].contentParts ?? [];
                  updated[lastIdx] = {...updated[lastIdx], contentParts: [...existing, part]};
                } else {
                  updated.push({content: "", contentParts: [part], role: "assistant"});
                }
                return updated;
              });
            } else if (data.image || data.file) {
              hasVisibleEvents = true;
              const part = data.image
                ? {mimeType: data.image.mimeType, type: "image" as const, url: data.image.url}
                : {
                    filename: data.file.filename,
                    mimeType: data.file.mimeType,
                    type: (typeof data.file.mimeType === "string" &&
                    data.file.mimeType.startsWith("image/")
                      ? "image"
                      : "file") as "image" | "file",
                    url: data.file.url,
                  };
              setCurrentMessages((prev) => {
                const updated = [...prev];
                const lastIdx = updated.length - 1;
                if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
                  const existing = updated[lastIdx].contentParts ?? [];
                  updated[lastIdx] = {
                    ...updated[lastIdx],
                    contentParts: [...existing, part],
                  };
                } else {
                  updated.push({content: "", contentParts: [part], role: "assistant"});
                }
                return updated;
              });
            } else if (data.blocks) {
              hasVisibleEvents = true;
              const note = data.blocks.ok ? componentCaption(assistantText) : undefined;
              if (note) {
                setCurrentMessages((prev) => {
                  const updated = [...prev];
                  const lastIdx = updated.length - 1;
                  if (lastIdx >= 0 && updated[lastIdx].role === "assistant") {
                    updated[lastIdx] = {...updated[lastIdx], blockNote: note};
                  }
                  return updated;
                });
              }
            } else if (data.done) {
              finishedHistoryId = data.historyId;
              pendingAskId = data.pendingAsk?.toolCallId;
              // Clean up trailing empty assistant messages
              setCurrentMessages(withoutEmptyAssistant);
              // The backend already persisted the turn; the sidebar row arrives over sync.
              if (data.historyId) {
                setCurrentHistoryId(data.historyId);
              }
            } else if (data.error) {
              hasVisibleEvents = true;
              console.error("SSE error:", data.error);
              setLastTurnFailed(true);
              setCurrentMessages((prev) => [
                ...withoutEmptyAssistant(prev),
                {content: `Error: ${data.error}`, role: "assistant"},
              ]);
            }
          } catch {
            // Skip malformed JSON lines
          }
        }
      }

      if (!finishedHistoryId || turn.isReleased()) {
        return {kind: "streamed"};
      }
      // A turn that streams only `{done}` still saved rows, such as an ask the server cancelled
      // because another ask was already pending, so show the saved conversation instead.
      const missedPendingAsk = pendingAskId !== undefined && !streamedAskIds.has(pendingAskId);
      const missedAskResolution = askBeforeTurn !== undefined && !resolvedAskIds.has(askBeforeTurn);
      const isStreamIncomplete = !hasVisibleEvents || missedPendingAsk || missedAskResolution;
      if (isStreamIncomplete) {
        await syncConversation(finishedHistoryId);
      }
      return {kind: "streamed"};
    },
    [apiClient, geminiApiKey, syncConversation]
  );

  /** Starts a turn. The newest turn owns the streaming state; Send now aborts the one before. */
  const beginTurn = useCallback((): ChatTurn => {
    const turn = createChatTurn();
    promptTurnRef.current = turn;
    setLastTurnFailed(false);
    setIsStreaming(true);
    return turn;
  }, []);

  /** Ends a turn's streaming state, unless a newer turn (Send now) already replaced it. */
  const endTurn = useCallback((turn: ChatTurn): void => {
    turn.markEnded();
    if (promptTurnRef.current !== turn) {
      return;
    }
    promptTurnRef.current = null;
    setIsStreaming(false);
  }, []);

  /** Sends a prompt turn. `interrupt` asks the server to stop the reply still streaming. */
  const sendPrompt = useCallback(
    async (prompt: string, {interrupt}: {interrupt: boolean}): Promise<void> => {
      const pendingAskId = currentMessages.find((message) => message.ask?.status === "pending")?.ask
        ?.toolCallId;
      const currentAttachments = fileUploadsEnabled ? [...attachments] : [];
      setAttachments([]);

      // Build content parts for display in the chat from attached files
      const userContentParts: GPTChatMessage["contentParts"] = currentAttachments.map((file) => ({
        filename: file.name,
        mimeType: file.mimeType,
        type: isImageMimeType(file.mimeType) ? ("image" as const) : ("file" as const),
        url: file.uri,
      }));

      const userMessage: GPTChatMessage = {
        content: prompt,
        contentParts: userContentParts.length > 0 ? userContentParts : undefined,
        role: "user",
      };
      transcriptVersionRef.current += 1;
      setCurrentMessages((prev) => [...prev, userMessage]);
      const turn = beginTurn();

      try {
        // Convert local file URIs to base64 data URLs for the API
        const apiAttachments = await Promise.all(
          currentAttachments.map(async (file) => {
            const dataUrl = await readFileAsBase64DataUrl(file.uri, file.mimeType);
            return {
              filename: file.name,
              mimeType: file.mimeType,
              type: isImageMimeType(file.mimeType) ? "image" : "file",
              url: dataUrl,
            };
          })
        );

        const outcome = await runTurn({
          body: {
            attachments: apiAttachments.length > 0 ? apiAttachments : undefined,
            historyId: currentHistoryId,
            ...(interrupt ? {interrupt: true} : {}),
            model: selectedModel,
            prompt,
          },
          pendingAskId,
          turn,
        });
        if (outcome.kind === "conflict" && !turn.isReleased()) {
          setCurrentMessages((prev) => [
            ...withoutEmptyAssistant(prev),
            {content: outcome.detail, role: "assistant"},
          ]);
        }
      } catch (err) {
        // Send now stopped this turn on purpose; the next turn already shows its own state.
        if (turn.isReleased()) {
          return;
        }
        console.error("Error sending prompt:", err);
        setLastTurnFailed(true);
        setCurrentMessages((prev) => [
          ...withoutEmptyAssistant(prev),
          {content: "Failed to get response. Please try again.", role: "assistant"},
        ]);
      } finally {
        endTurn(turn);
      }
    },
    [
      attachments,
      beginTurn,
      currentHistoryId,
      currentMessages,
      endTurn,
      fileUploadsEnabled,
      runTurn,
      selectedModel,
    ]
  );

  const handleSubmit = useCallback(
    (prompt: string): Promise<void> => sendPrompt(prompt, {interrupt: false}),
    [sendPrompt]
  );

  // Send now: stop reading the reply in flight, mark it Stopped, and send the prompt as the next
  // turn with `interrupt`, so the server stops and saves that reply first. A turn still in setup
  // (encoding attachments) is sent first, so the server saves its prompt before stopping it.
  const handleSendNow = useCallback(
    async (prompt: string): Promise<void> => {
      const chatSession = chatSessionRef.current;
      const earlierSendNow = sendNowWaitRef.current;
      let markStarted = (): void => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      sendNowWaitRef.current = started;
      try {
        // An earlier Send now is still waiting; once its turn has started, this one stops it.
        if (earlierSendNow) {
          await earlierSendNow;
        }
        const turn = promptTurnRef.current;
        const isReplyInFlight = turn !== null || resumeAbortRef.current !== null;
        if (isReplyInFlight) {
          promptTurnRef.current = null;
          stopResume();
          await turn?.release();
        }
        // The user opened another chat while the earlier prompt was still going out. That turn
        // keeps running in its own chat; nothing here may land in the chat now on screen.
        if (chatSessionRef.current !== chatSession) {
          console.info("Send now dropped: the chat it was pressed in is no longer open.");
          return;
        }
        if (isReplyInFlight) {
          setCurrentMessages(withInterruptedReply);
        }
        // sendPrompt starts its turn before its first await, so a waiting Send now sees it.
        const sending = sendPrompt(prompt, {interrupt: true});
        markStarted();
        await sending;
      } finally {
        markStarted();
        if (sendNowWaitRef.current === started) {
          sendNowWaitRef.current = null;
        }
      }
    },
    [sendPrompt, stopResume]
  );

  const handleAskSubmit = useCallback(
    async (submission: AskSubmission): Promise<void> => {
      const {response, toolCallId} = submission;
      const historyId = answerHistoryId({
        askHistoryIds: askHistoryIdsRef.current,
        currentHistoryId,
        toolCallId,
      });
      if (!historyId) {
        return;
      }
      transcriptVersionRef.current += 1;
      setAskErrors(({[toolCallId]: _cleared, ...rest}) => rest);
      const turn = beginTurn();

      try {
        const outcome = await runTurn({
          body: {
            askResponse: {...response, toolCallId},
            historyId,
            model: selectedModel,
          },
          submitted: submission,
          turn,
        });
        if (outcome.kind === "invalidAnswer") {
          setAskErrors((prev) => ({...prev, [toolCallId]: outcome.fields}));
        } else if (outcome.kind === "conflict" && !turn.isReleased()) {
          // Another tab or device already resolved the ask; show how it ended.
          await syncConversation(historyId);
        }
      } catch (err) {
        if (turn.isReleased()) {
          return;
        }
        console.error("Error answering the question:", err);
        setLastTurnFailed(true);
        setCurrentMessages((prev) => [
          ...withoutEmptyAssistant(prev),
          {content: "Failed to send your answer. Please try again.", role: "assistant"},
        ]);
      } finally {
        endTurn(turn);
      }
    },
    [beginTurn, currentHistoryId, endTurn, runTurn, selectedModel, syncConversation]
  );

  const handleBlockAction = useCallback((event: BlockChatEvent): void => {
    if (event.action.kind !== "open") {
      return;
    }
    if (event.action.route?.startsWith("/")) {
      router.push(event.action.route as Href);
      return;
    }
    if (event.action.url?.startsWith("https://")) {
      void Linking.openURL(event.action.url);
    }
  }, []);

  const handleBlockCallback = useCallback(
    async (event: BlockChatEvent) => {
      if (event.action.kind !== "callback" || !currentHistoryId) {
        return undefined;
      }
      const body = await postGptActions({
        blockId: event.blockId,
        elementId: event.elementId,
        historyId: currentHistoryId,
        messageId: event.messageId,
        name: event.action.name,
        payload: event.action.payload,
      }).unwrap();
      const payload = body as {
        blocks?: BlocksDocument;
        data?: {blocks?: BlocksDocument; replace?: "block"; text?: string};
        replace?: "block";
        text?: string;
      };
      return payload.data ?? payload;
    },
    [currentHistoryId, postGptActions]
  );

  const resolveDataset = useCallback(
    async (ref: {grain?: "day" | "hour" | "month" | "week"; id: string; limit?: number}) => {
      const body = await fetchDataset({
        grain: ref.grain,
        id: ref.id,
        limit: ref.limit,
      }).unwrap();
      const payload = body as {
        columns?: {name: string; type: "date" | "number" | "string"}[];
        data?: {
          columns: {name: string; type: "date" | "number" | "string"}[];
          rows: unknown[][];
        };
        rows?: unknown[][];
      };
      const dataset = payload.data ?? payload;
      if (!dataset.columns || !dataset.rows) {
        return undefined;
      }
      return {columns: dataset.columns, rows: dataset.rows, source: "inline" as const};
    },
    [fetchDataset]
  );

  const resolveArtifact = useCallback(
    async (ref: GPTChatArtifactRef): Promise<GPTChatResolvedArtifact> => {
      const [artifact, versions] = await Promise.all([
        fetchArtifact(ref.artifactId).unwrap(),
        fetchArtifactVersions(ref.artifactId).unwrap(),
      ]);
      // The read route serializes the artifact with its current version and access emails.
      const serialized = artifact as unknown as ArtifactResponse;
      return toResolvedArtifact({
        artifact: serialized,
        userId: me?._id,
        versions,
        workspaceName:
          serialized.organizationId === workspace.workspaceId ? workspace.workspaceName : undefined,
      });
    },
    [fetchArtifact, fetchArtifactVersions, me?._id, workspace.workspaceId, workspace.workspaceName]
  );

  const handleArtifactShare = useCallback(
    async ({access, artifactId, visibility}: GPTChatArtifactShare): Promise<void> => {
      const {data: artifact} = await fetchArtifact(artifactId);
      await shareArtifact({
        body: {
          access,
          // Personal artifacts have no workspace to be visible in.
          ...(artifact?.organizationId ? {visibility} : {}),
        },
        id: artifactId,
      }).unwrap();
    },
    [fetchArtifact, shareArtifact]
  );

  // GPTChat puts `Revise "<name>": ` in the composer; the next turn's tools do the revision.
  const handleArtifactRevise = useCallback((ref: GPTChatArtifactRef): void => {
    console.debug("Revising artifact from chat", ref.artifactId);
  }, []);

  const handleOpenSkills = useCallback((): void => {
    router.push("/settings/skills");
  }, []);

  const handleToggleStudio = useCallback((): void => {
    setIsStudioOpen((isOpen) => !isOpen);
  }, []);

  const handleCloseStudio = useCallback((): void => {
    setIsStudioOpen(false);
  }, []);

  const renderStudio = useCallback(
    ({openArtifact}: GPTChatSidePanelHelpers): React.ReactElement => (
      <StudioPanel
        isActive={isFocused}
        onClose={isDesktopLayout ? handleCloseStudio : undefined}
        onOpen={openArtifact}
      />
    ),
    [handleCloseStudio, isDesktopLayout, isFocused]
  );

  const renderArtifactDetails = useCallback(
    ({
      artifact,
      openArtifact,
    }: GPTChatSidePanelHelpers & {artifact: GPTChatArtifactRef}): React.ReactElement => (
      <ArtifactDetails artifactId={artifact.artifactId} onOpen={openArtifact} />
    ),
    []
  );

  const chat = (
    <Box flex="grow">
      <Box alignItems="end" direction="row" gap={3} justifyContent="end" paddingX={3} paddingY={1}>
        <Box flex="shrink" maxWidth={260} width="100%">
          <WorkspacePicker
            onChange={workspace.setWorkspaceId}
            options={workspace.options}
            testID="ai-workspace-picker"
            value={workspace.workspaceId}
          />
        </Box>
        <Button
          iconName="wand-magic-sparkles"
          onClick={handleOpenSkills}
          testID="ai-skills-button"
          text="Skills"
          variant="muted"
        />
        <Button
          accessibilityLabel={isStudioOpen ? "Close Studio" : "Open Studio"}
          iconName="palette"
          onClick={handleToggleStudio}
          testID="ai-studio-button"
          text="Studio"
          variant={isStudioOpen ? "secondary" : "muted"}
        />
      </Box>
      <GPTChat
        allowHtml
        askErrors={askErrors}
        attachments={fileUploadsEnabled ? attachments : []}
        availableModels={availableModels}
        currentHistoryId={currentHistoryId}
        currentMessages={currentMessages}
        geminiApiKey={geminiApiKey}
        histories={histories}
        hostActions={["exportDataset", "export_csv", "scaleStepper", "toggleChecklist"]}
        isStreaming={isStreaming}
        lastTurnFailed={lastTurnFailed}
        mascot={mascot}
        mcpTools={mcpTools}
        onArtifactRevise={handleArtifactRevise}
        onArtifactShare={handleArtifactShare}
        onAskSubmit={handleAskSubmit}
        onAttachFiles={fileUploadsEnabled ? handleAttachFiles : undefined}
        onBlockAction={handleBlockAction}
        onBlockCallback={handleBlockCallback}
        onCloseSidePanel={handleCloseStudio}
        onCreateHistory={handleCreateHistory}
        onDeleteHistory={handleDeleteHistory}
        onGeminiApiKeyChange={setGeminiApiKey}
        onMessageSignal={handleMessageSignal}
        onModelChange={setSelectedModel}
        onRateComment={handleRateComment}
        onRateFeedback={handleRateFeedback}
        onRemoveAttachment={handleRemoveAttachment}
        onSelectHistory={handleSelectHistory}
        onSendNow={handleSendNow}
        onSubmit={handleSubmit}
        onUpdateTitle={handleUpdateTitle}
        renderArtifactDetails={renderArtifactDetails}
        renderSidePanel={isStudioOpen ? renderStudio : undefined}
        resolveArtifact={resolveArtifact}
        resolveAskFiles={resolveAskFiles}
        resolveDataset={resolveDataset}
        resolveImage={resolveImage}
        selectedModel={selectedModel}
        showHistory={isDesktopLayout}
        suggestedPrompts={[
          "Tell me a joke about Mondays",
          "What time is it in Tokyo?",
          "Help me pick a plan",
          "Archive old chats",
          "Draft an announcement",
          "Fill in the invoice details",
          "Upload a receipt",
        ]}
        testID="chat"
        toolLabel={toolLabel}
        uiBlocks
      />
    </Box>
  );

  if (isDesktopLayout) {
    return chat;
  }

  return (
    <Box
      dangerouslySetInlineStyle={{__style: {paddingTop: insets.top}}}
      flex="grow"
      testID="ai-phone-layout"
    >
      <Box
        alignItems="center"
        direction="row"
        gap={2}
        justifyContent="between"
        paddingX={3}
        paddingY={2}
      >
        <Button
          iconName="clock-rotate-left"
          onClick={handleOpenHistorySheet}
          testID="ai-history-button"
          text="Chats"
          variant="outline"
        />
        <Button
          iconName="plus"
          onClick={handleNewSheetChat}
          testID="ai-new-chat-button"
          text="New chat"
          variant="outline"
        />
      </Box>
      <Box flex="grow">{chat}</Box>
      <Modal
        onDismiss={handleCloseHistorySheet}
        testID="ai-history-sheet"
        title="Chats"
        visible={isHistorySheetOpen}
      >
        <Box gap={2} testID="ai-history-list">
          {histories.length === 0 ? (
            <Text color="secondaryLight" testID="ai-history-empty">
              No chats yet.
            </Text>
          ) : (
            histories.map((history) => (
              <Button
                fullWidth
                key={history.id}
                onClick={() => handleSelectSheetHistory(history.id)}
                testID={`ai-history-item-${history.id}`}
                text={history.title || "Untitled chat"}
                variant={history.id === currentHistoryId ? "primary" : "muted"}
              />
            ))
          )}
        </Box>
      </Modal>
    </Box>
  );
};

export default AiScreen;
