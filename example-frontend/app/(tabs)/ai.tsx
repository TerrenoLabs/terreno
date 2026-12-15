import type {BlocksDocument} from "@terreno/blocks";
import {useSession} from "@terreno/syncdb/auth";
import {useFeatureFlags} from "@terreno/syncdb/flags";
import {useMCPTools} from "@terreno/syncdb/mcp";
import {
  GptConversationError,
  isShownInChat,
  useApiClient,
  useGptConversation,
  useMutate,
  useQuery,
} from "@terreno/syncdb/react";
import {
  type AskSubmission,
  type BlockChatEvent,
  Box,
  Button,
  GPTChat,
  type GPTChatHistory,
  type GPTChatMessage,
  type GPTChatProps,
  Heading,
  isSupportedDesktopWidth,
  type MCPToolDetail,
  Modal,
  type SelectedFile,
  selectedFileMimeType,
  Text,
  type ToolLabelInput,
  useStoredState,
} from "@terreno/ui";
import type {Href} from "expo-router";
import {router} from "expo-router";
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
import {usePromptChats} from "@/hooks/usePromptChats";
import {useSyncDbReady} from "@/hooks/useSyncDbReady";
import {prepareAttachments} from "@/lib/chatAttachments";
import {applyToOpenChat, type ChatSelection} from "@/lib/chatSelection";
import {fileUploadsEnabledFromFlags} from "@/lib/fileUploads";
import {
  askErrorsFromBody,
  createAskFilesResolver,
  createAskFileUploader,
  errorDetailFromBody,
} from "@/lib/gptAsks";
import {
  chatFailureSummary,
  historyIdOf,
  isReplyLive,
  leftChatNotice,
  leftChatSendFailure,
  mapHistoryToChat,
  mapViewToChat,
} from "@/lib/gptHistoryChat";
import {selectGptMascotIndex} from "@/lib/gptMascot";
import {createPhotoImageResolver} from "@/lib/photoLibraryImages";
import {
  useAiModelsQuery,
  useLazyGetGptDatasetsByIdQuery,
  useLazyPhotoLibraryUrlQuery,
  usePatchGptHistoriesByIdRatingMutation,
  usePostAiObservabilityTracesByIdFeedbackMutation,
  usePostFilesUploadMutation,
  usePostGptActionsMutation,
} from "@/store/apiSdk";
import {authProvider, GPT_HISTORIES_COLLECTION} from "@/store/syncdb";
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

type ConversationSeed = NonNullable<Parameters<ReturnType<typeof useGptConversation>["reset"]>[1]>;

/** A saved history as the rows the conversation hook starts from. */
const seedFromHistory = (history: GptHistory): ConversationSeed => ({
  messages: history.prompts as unknown as ConversationSeed["messages"],
  pendingAsk: history.pendingAsk as unknown as ConversationSeed["pendingAsk"],
});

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
  {label: "Gemini Nano Banana 2.1", value: "gemini-nano-banana-2.1"},
];

/** Default selection — a balanced model that matches the example backend's default. */
const DEFAULT_MODEL_VALUE = "gemini-3.8-flash";

/** Newest conversation first in the sidebar, as the server's list sorts them. */
const HISTORIES_SORT = "-updated";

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

const STALE_ASK_DETAIL = "This question is no longer waiting for an answer.";

const GPT_MASCOT_IMAGES: ImageSourcePropType[] = [
  require("../../assets/gptMascots/mascot-1.png"),
  require("../../assets/gptMascots/mascot-2.png"),
  require("../../assets/gptMascots/mascot-3.png"),
  require("../../assets/gptMascots/mascot-4.png"),
];

/**
 * Logs a failed send the screen did not await. One its chat already shows (a refusal while the
 * user stayed on it) is expected, not an app error.
 */
const logSendFailure = (error: unknown): void => {
  if (isShownInChat(error)) {
    console.info("The prompt was refused; its chat shows why.");
    return;
  }
  console.error("Error sending prompt:", chatFailureSummary(error));
};

/** The key of a rating overlay: the chat and the message index it rates. */
const ratingKey = (historyId: string | undefined, promptIndex: number): string =>
  `${historyId ?? ""}:${promptIndex}`;

const AiScreenBody: React.FC = () => {
  const [currentHistoryId, setCurrentHistoryId] = useState<string | undefined>(undefined);
  // Remember the open chat so a reload can reopen it and re-attach to an in-flight reply
  // `null` means no open chat: storage cannot hold `undefined`, which would not parse back.
  const [storedHistoryId, setStoredHistoryId, isStoredHistoryIdLoading] = useStoredState<
    string | null
  >("gptCurrentHistoryId", null);
  const hasRestoredHistoryRef = useRef(false);
  // Rating edits and error notices layered over the conversation the hook holds. A rating edit is
  // keyed by its chat and message index, so a vote never shows on another chat's message.
  const [ratingEdits, setRatingEdits] = useState<Record<string, Partial<GPTChatMessage>>>({});
  const [notices, setNotices] = useState<GPTChatMessage[]>([]);
  // True when the last turn ended in an error, so GPTChat holds messages queued during it.
  const [lastTurnFailed, setLastTurnFailed] = useState<boolean>(false);
  const [askErrors, setAskErrors] = useState<AskErrors>({});
  // What the last request was, so a failure reads as the right message.
  const lastActionRef = useRef<{kind: "answer" | "prompt" | "resume"; toolCallId?: string}>({
    kind: "prompt",
  });
  // Bumped whenever the user opens another chat, starts a new one, or deletes the open one, so a
  // prompt still preparing its attachments knows the chat it was sent in is gone.
  const chatSessionRef = useRef(0);
  // The same counter as state, for the chat component: a change drops its queue.
  const [chatSession, setChatSession] = useState<number>(0);
  // Bumped whenever the signed-in account changes, so a prompt pressed before is dropped.
  const accountRef = useRef(0);
  // Bumped whenever a turn starts in the open chat (a prompt, an answer, or a reattach), so a
  // transcript refresh that began before it never replaces that turn's live reply.
  const turnRef = useRef(0);
  // The open chat's id, read by async steps that must check which chat is open when they finish.
  const openHistoryIdRef = useRef<string | undefined>(undefined);
  // Prompts still preparing their attachments; the chat counts them as a reply in flight, so
  // Send now and the queue work from the moment a prompt is sent.
  const [preparingCount, setPreparingCount] = useState<number>(0);
  const [geminiApiKey, setGeminiApiKey] = useStoredState<string>("geminiApiKey", "");
  const [attachments, setAttachments] = useState<SelectedFile[]>([]);
  // Why the last prompt in the open chat did not go out (an attachment that could not be read).
  const [sendError, setSendError] = useState<string | undefined>(undefined);
  // A prompt that failed to reach a chat the user had already left; shown until dismissed.
  const [leftChatError, setLeftChatError] = useState<string | undefined>(undefined);
  // Chats deleted on this screen; a prompt still preparing for one of them is dropped.
  const deletedHistoryIdsRef = useRef<Set<string>>(new Set());
  const [selectedModel, setSelectedModel] = useState<string>(DEFAULT_MODEL_VALUE);
  // The durable conversation: it streams the reply, reattaches after a drop and queues server-side.
  // Local-first: the synced store holds the user's conversations. New ones that /gpt/prompt
  // saves, and every rename or delete from another device, arrive over sync.
  const historyRows = useQuery<GptHistory>(GPT_HISTORIES_COLLECTION, {sort: HISTORIES_SORT});
  // A turn sent from another tab or device changes the open chat's synced row; the conversation
  // then reads the chat again, so this screen shows that turn without reopening the chat.
  const openRow = historyRows.find((row) => historyIdOf(row) === currentHistoryId);
  const followVersion = openRow?.updated;
  // What the row saved: only rows or an ask the conversation does not show yet re-read the chat,
  // so the saves of this screen's own turn never do.
  const openRowCount = openRow?.prompts?.length;
  const openRowAskId = openRow?.pendingAsk?.toolCallId;
  const openRowAskTurn = openRow?.pendingAsk?.turnTaskId;
  const followSaved = useMemo(
    () =>
      openRowCount === undefined
        ? undefined
        : {
            messageCount: openRowCount,
            ...(openRowAskId
              ? {
                  pendingAsk: {
                    toolCallId: openRowAskId,
                    ...(openRowAskTurn ? {turnTaskId: openRowAskTurn} : {}),
                  },
                }
              : {}),
          },
    [openRowAskId, openRowAskTurn, openRowCount]
  );
  const conversation = useGptConversation({
    authProvider,
    body: {model: selectedModel},
    followSaved,
    followVersion,
    headers: geminiApiKey ? {"x-ai-api-key": geminiApiKey} : undefined,
    historyId: currentHistoryId,
  });
  // The hook returns a new object every render; effects and callbacks depend on its stable members.
  const {
    answerAsk: answerConversationAsk,
    bindSend: bindConversationSend,
    error: conversationError,
    isPendingAsk: isConversationAskPending,
    isStreaming,
    reconnect: reconnectConversation,
    reset: resetConversation,
    send: sendConversation,
    sendDetached: sendDetachedConversation,
    view: conversationView,
  } = conversation;
  openHistoryIdRef.current = conversationView?.historyId ?? currentHistoryId;
  /** The chat open right now, for async steps that started in another one. */
  const currentSelection = useCallback(
    (): ChatSelection => ({
      account: accountRef.current,
      historyId: openHistoryIdRef.current,
      session: chatSessionRef.current,
      turn: turnRef.current,
    }),
    []
  );
  // A failed turn holds the chat's queue. The error and the end of the stream can land in one
  // render, before the effect below records `lastTurnFailed`, so the hold reads the error itself.
  const isHardFailure =
    conversationError !== undefined &&
    !(
      conversationError instanceof GptConversationError &&
      (conversationError.status === 400 || conversationError.status === 409)
    );
  const shownHistoryId = conversationView?.historyId ?? currentHistoryId;
  const currentMessages = useMemo((): GPTChatMessage[] => {
    const messages = conversationView ? mapViewToChat(conversationView) : [];
    return [
      ...messages.map((message, index) => {
        const edit = ratingEdits[ratingKey(shownHistoryId, index)];
        return edit ? {...message, ...edit} : message;
      }),
      ...notices,
    ];
  }, [conversationView, notices, ratingEdits, shownHistoryId]);
  const [mascotIndex] = useState<number>(() => selectGptMascotIndex(Math.random()));
  const [postFilesUpload] = usePostFilesUploadMutation();
  const [postGptActions] = usePostGptActionsMutation();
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
  const {flags, isLoading: isFlagsLoading} = useFeatureFlags({
    // The root OpenFeatureBridge refetches the shared flag query on socket pushes.
    skip: !userId,
    socket: null,
    userId,
  });
  const fileUploadsEnabled = fileUploadsEnabledFromFlags({flags, isLoading: isFlagsLoading});

  // The screen is keyed by the signed-in account (see `AiScreen`), so another account gets a new
  // one. When this one goes, every async step it started is fenced: a prompt still preparing is
  // dropped, and a late failure, refresh or rating lands nowhere.
  useEffect(() => {
    const account = accountRef;
    const chatSession = chatSessionRef;
    return (): void => {
      account.current += 1;
      chatSession.current += 1;
    };
  }, []);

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

  /** Points the hook at another chat and clears what the screen layered on the last one. */
  const switchConversation = useCallback(
    (historyId: string | undefined, saved?: GptHistory): void => {
      chatSessionRef.current += 1;
      setChatSession(chatSessionRef.current);
      openHistoryIdRef.current = historyId;
      setPreparingCount(0);
      resetConversation(historyId, saved ? seedFromHistory(saved) : undefined);
      setRatingEdits({});
      setNotices([]);
      setAskErrors({});
      setLastTurnFailed(false);
      setSendError(undefined);
      setCurrentHistoryId(historyId);
    },
    [resetConversation]
  );

  const handleSelectHistory = useCallback(
    (id: string) => {
      const row = historyRows.find((h) => historyIdOf(h) === id);
      if (!row) {
        return;
      }
      hasRestoredHistoryRef.current = true;
      switchConversation(id, row);
      // A reply still being written (this device reloaded, or another device runs it) streams in.
      // The saved row can lag the turn, so ask the server; an idle chat answers with its view.
      lastActionRef.current = {kind: "resume"};
      void reconnectConversation();
    },
    [historyRows, reconnectConversation, switchConversation]
  );

  const handleCreateHistory = useCallback(() => {
    hasRestoredHistoryRef.current = true;
    switchConversation(undefined);
  }, [switchConversation]);

  // Below the desktop floor the history sidebar would squeeze the chat into a strip, so the
  // chat takes the full width and history moves into a sheet opened from the header.
  const {width: windowWidth} = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const isDesktopLayout = isSupportedDesktopWidth({width: windowWidth});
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
        console.error("Error deleting history:", chatFailureSummary(err));
        return;
      }
      deletedHistoryIdsRef.current.add(id);
      if (currentHistoryId === id) {
        switchConversation(undefined);
      }
    },
    [currentHistoryId, isSyncDbReady, removeHistory, switchConversation]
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
        console.error("Error updating history title:", chatFailureSummary(err));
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

  const [rateHistory] = usePatchGptHistoriesByIdRatingMutation();

  const handleRateFeedback = useCallback(
    async (promptIndex: number, rating: "up" | "down" | null) => {
      const historyId = currentHistoryId;
      if (!historyId) {
        return;
      }
      try {
        // unwrap() throws on an error status, so a refused vote shows no rating. The vote shows
        // only while its chat is still open under the same account.
        await applyToOpenChat({
          // A changed vote starts a fresh comment.
          apply: () =>
            setRatingEdits((prev) => ({
              ...prev,
              [ratingKey(historyId, promptIndex)]: {
                rating: rating ?? undefined,
                ratingComment: undefined,
              },
            })),
          getSelection: currentSelection,
          load: () => rateHistory({body: {promptIndex, rating}, id: historyId}).unwrap(),
          scope: "chat",
        });
      } catch (err) {
        console.error("Error rating message:", chatFailureSummary(err));
      }
    },
    [currentHistoryId, currentSelection, rateHistory]
  );

  // Re-sends the message's rating with a comment; the backend records it on the reply's trace.
  const handleRateComment = useCallback(
    async (promptIndex: number, comment: string): Promise<void> => {
      const rating = currentMessages[promptIndex]?.rating;
      const historyId = currentHistoryId;
      if (!historyId || !rating) {
        return;
      }
      const key = ratingKey(historyId, promptIndex);
      // unwrap() throws on an error status, so the comment field keeps the text for a retry.
      await applyToOpenChat({
        apply: () =>
          setRatingEdits((prev) => ({...prev, [key]: {...prev[key], ratingComment: comment}})),
        getSelection: currentSelection,
        load: () => rateHistory({body: {comment, promptIndex, rating}, id: historyId}).unwrap(),
        scope: "chat",
      });
    },
    [currentHistoryId, currentMessages, currentSelection, rateHistory]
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
          console.warn("Failed to record copy signal", chatFailureSummary(error));
        });
    },
    [currentHistoryId, currentMessages, historyRows, sendTraceFeedback]
  );

  /** Shows the server's copy of a conversation, for an ask another tab or device resolved first. */
  const syncConversation = useCallback(
    async (historyId: string): Promise<void> => {
      try {
        // A refresh that lands after the user opened another chat must not reopen this one.
        await applyToOpenChat({
          apply: (history: GptHistory) => {
            resetConversation(historyId, seedFromHistory(history));
            setRatingEdits({});
          },
          getSelection: currentSelection,
          load: () =>
            apiClient.request<GptHistory>({
              method: "GET",
              url: `/gpt/histories/${encodeURIComponent(historyId)}`,
            }),
        });
      } catch (err) {
        console.warn("Could not reload the conversation:", chatFailureSummary(err));
      }
    },
    [apiClient, currentSelection, resetConversation]
  );

  // Turns a failed request into what the chat shows: inline answer errors, the stale-ask notice,
  // or an assistant row, as the screen did before the hook carried the stream.
  useEffect(() => {
    const failure = conversationError;
    if (!failure) {
      return;
    }
    const {kind, toolCallId} = lastActionRef.current;
    const status = failure instanceof GptConversationError ? failure.status : undefined;
    const body = failure instanceof GptConversationError ? failure.body : undefined;
    if (status === 400 && kind === "answer" && toolCallId) {
      const fields = askErrorsFromBody(body);
      if (fields) {
        setAskErrors((prev) => ({...prev, [toolCallId]: fields}));
        return;
      }
    }
    if (status === 409) {
      if (kind === "answer") {
        // Another tab or device already resolved the ask; show how it ended.
        const id = currentHistoryId;
        if (id) {
          void syncConversation(id);
        }
        return;
      }
      setNotices((prev) => [
        ...prev,
        {content: errorDetailFromBody(body) ?? STALE_ASK_DETAIL, role: "assistant"},
      ]);
      return;
    }
    setLastTurnFailed(true);
    let content = "Failed to get response. Please try again.";
    if (status === undefined && failure instanceof GptConversationError) {
      // An `{error}` frame the server streamed. Its text can describe the chat, so the console
      // gets only that one arrived; the screen shows the text to the chat's own user.
      console.error("The reply ended with an error frame");
      content = `Error: ${failure.message}`;
    } else if (kind === "resume") {
      console.error("Error resuming reply:", chatFailureSummary(failure));
    } else if (kind === "answer") {
      console.error("Error answering the question:", chatFailureSummary(failure));
      content = "Failed to send your answer. Please try again.";
    } else {
      console.error("Error sending prompt:", chatFailureSummary(failure));
    }
    setNotices((prev) => [...prev, {content, role: "assistant"}]);
  }, [conversationError, currentHistoryId, syncConversation]);

  // A turn whose stream left rows out (an ask the server cancelled because another was already
  // pending, or an ask another tab resolved first) still saved them, so when a turn ends without
  // showing what it should have, show the server's copy of the conversation.
  const wasStreamingRef = useRef<boolean>(false);
  const askIdsAtStartRef = useRef<string[]>([]);
  useEffect(() => {
    const hasEnded = wasStreamingRef.current && !isStreaming;
    const hasStarted = !wasStreamingRef.current && isStreaming;
    wasStreamingRef.current = isStreaming;
    if (hasStarted) {
      // A prompt sent while an ask waits cancels it on the server, so it cannot stay pending.
      askIdsAtStartRef.current = mapViewToChat(
        conversationView ?? {historyId: "", messages: [], queued: 0, status: "idle"}
      )
        .filter((message) => message.ask?.status === "pending")
        .map((message) => message.ask?.toolCallId ?? "");
    }
    if (!hasEnded || conversationError || !conversationView || !currentHistoryId) {
      return;
    }
    const shown = mapViewToChat(conversationView);
    const pendingAskId = conversationView.pendingAsk?.toolCallId;
    const answeredId =
      lastActionRef.current.kind === "answer" ? lastActionRef.current.toolCallId : undefined;
    // The latest row with a call id is its ask: a provider can reuse the id of an earlier ask.
    const askOf = (id: string) => shown.findLast((message) => message.ask?.toolCallId === id)?.ask;
    const missedPendingAsk = pendingAskId !== undefined && !askOf(pendingAskId);
    const missedAskResolution = answeredId !== undefined && askOf(answeredId)?.status === "pending";
    const isStalePending = askIdsAtStartRef.current.some((id) => askOf(id)?.status === "pending");
    const hasReply = shown.at(-1)?.role !== "user";
    if (hasReply && !missedPendingAsk && !missedAskResolution && !isStalePending) {
      return;
    }
    void syncConversation(currentHistoryId);
  }, [conversationError, conversationView, currentHistoryId, isStreaming, syncConversation]);

  // Follow the chat the server saved a new conversation as.
  useEffect(() => {
    const viewHistoryId = conversationView?.historyId;
    if (viewHistoryId && viewHistoryId !== currentHistoryId) {
      setCurrentHistoryId(viewHistoryId);
    }
  }, [conversationView?.historyId, currentHistoryId]);

  // Orders the prompts of each chat while they prepare attachments, so a Send now pressed while an
  // earlier prompt in that chat still reads its files goes out after it, and stops it. Another
  // chat's prompts never wait on it. Once the open chat's id lands, a prompt sent before it did
  // waits for and goes to that chat, also after the user left the chat and opened it again.
  const {
    enter: enterPromptChat,
    linkChat: linkPromptChat,
    route: routePrompt,
  } = usePromptChats({
    chatSession,
    landedHistoryId: conversationView?.historyId,
  });

  /**
   * Sends a prompt turn. `interrupt` asks the server to stop the reply still streaming. A prompt
   * waits for the one before it to go out, so a Send now pressed while that one still prepares
   * its attachments reaches the server after it and stops it.
   */
  const sendPrompt = useCallback(
    async (prompt: string, {interrupt}: {interrupt: boolean}): Promise<void> => {
      // The chat this prompt was typed in; the send goes there, whatever is open later.
      const typedIn = currentSelection();
      // The model, key and account are the ones set when the user pressed send.
      const binding = bindConversationSend();
      const chatSession = typedIn.session;
      const {previous, release: resolveHandedOff} = enterPromptChat(typedIn);
      let isHandedOff = false;
      const markHandedOff = (): void => {
        if (isHandedOff) {
          return;
        }
        isHandedOff = true;
        // Opening another chat already cleared the count this prompt added.
        if (chatSessionRef.current === chatSession) {
          setPreparingCount((count) => Math.max(0, count - 1));
        }
        resolveHandedOff();
      };
      setPreparingCount((count) => count + 1);
      try {
        const currentAttachments = fileUploadsEnabled ? [...attachments] : [];
        setAttachments([]);
        setLastTurnFailed(false);
        setNotices([]);
        setSendError(undefined);
        lastActionRef.current = {kind: "prompt"};
        // Convert local file URIs to base64 data URLs for the API
        const prepared = await prepareAttachments({
          files: currentAttachments,
          read: readFileAsBase64DataUrl,
        });
        if (!prepared.ok) {
          // The prompt does not go out. Its chat shows why, holds its queue, and gets the files
          // back so the user can remove the unreadable one.
          if (chatSessionRef.current === chatSession) {
            setSendError(prepared.message);
            setLastTurnFailed(true);
            setAttachments((current) => [...currentAttachments, ...current]);
          }
          return;
        }
        await previous;
        const apiAttachments = prepared.attachments;
        const attachmentsBody = apiAttachments.length > 0 ? apiAttachments : undefined;
        // Judged by the id the chat it was typed in learned while it prepared: a prompt typed in
        // a new chat goes to that chat once its id is known, never to a new one.
        const route = routePrompt({
          current: currentSelection(),
          deletedHistoryIds: deletedHistoryIdsRef.current,
          interrupt,
          typedIn,
        });
        if (route.target !== "conversation") {
          // The user opened another chat while this prompt was being prepared. A plain prompt
          // still goes to the chat it was typed in; a Send now would stop a reply nobody watches.
          if (route.target === "dropped") {
            console.info("Prompt dropped: its chat or account is no longer open.");
            return;
          }
          // The server saves and answers it in that chat; nothing of it reaches this one. Every
          // send takes its place in its chat's queue when it is made, so a prompt sent to that
          // chat earlier is posted before this one.
          markHandedOff();
          try {
            await sendDetachedConversation({
              attachments: attachmentsBody,
              binding,
              historyId: route.historyId,
              prompt,
            });
          } catch (error) {
            console.warn(
              "Could not send the prompt to the chat it was typed in:",
              chatFailureSummary(error)
            );
            setLeftChatError(leftChatSendFailure(prompt));
          }
          return;
        }
        turnRef.current += 1;
        const sending = sendConversation({
          attachments: attachmentsBody,
          binding,
          interrupt,
          // A new chat's id is named at once, so the session's next prompt goes to that chat even
          // when the user leaves before it shows.
          onChat: (historyId) => linkPromptChat({historyId, session: chatSession}),
          prompt,
        });
        // The conversation sends requests in order, so the next prompt may follow at once.
        markHandedOff();
        try {
          await sending;
        } catch (error) {
          // The hook shows a failure in the chat that is open, including when the user left
          // and came back to it; one in a chat the user is not on shows here.
          const hasLeftChat = chatSessionRef.current !== chatSession;
          const notice = leftChatNotice({
            failure: error,
            hasLeftChat,
            notice: leftChatSendFailure(prompt),
          });
          if (notice) {
            setLeftChatError(notice);
          } else if (!hasLeftChat && !isShownInChat(error)) {
            // A send the hook refused without showing it (the account changed after the user
            // pressed send) tells the user here.
            setSendError(error instanceof Error ? error.message : String(error));
          }
          throw error;
        }
      } finally {
        markHandedOff();
      }
    },
    [
      attachments,
      bindConversationSend,
      currentSelection,
      enterPromptChat,
      fileUploadsEnabled,
      linkPromptChat,
      routePrompt,
      sendConversation,
      sendDetachedConversation,
    ]
  );

  // GPTChat does not await these, so a failed send is reported here instead of escaping.
  const handleSubmit = useCallback(
    (prompt: string): Promise<void> => sendPrompt(prompt, {interrupt: false}).catch(logSendFailure),
    [sendPrompt]
  );

  // Send now: the server stops the reply in flight, saves it as stopped, and starts this prompt.
  const handleSendNow = useCallback(
    (prompt: string): void => {
      sendPrompt(prompt, {interrupt: true}).catch(logSendFailure);
    },
    [sendPrompt]
  );

  const handleAskSubmit = useCallback(
    async (submission: AskSubmission): Promise<void> => {
      const {historyId, occurrence, response, toolCallId, turnTaskId} = submission;
      // The card's ask must still be the open chat's pending ask (a `files` answer can finish
      // after the user switched chats or the ask was dismissed); otherwise nothing changes.
      if (!isConversationAskPending({historyId, occurrence, toolCallId, turnTaskId})) {
        console.info("Dropped an answer to an ask that is no longer pending");
        return;
      }
      setAskErrors(({[toolCallId]: _cleared, ...rest}) => rest);
      setLastTurnFailed(false);
      setNotices([]);
      lastActionRef.current = {kind: "answer", toolCallId};
      turnRef.current += 1;
      const chatSession = chatSessionRef.current;
      try {
        // The chat and turn the card showed go with the answer, so one prepared after a switch
        // (a `files` answer) is refused instead of answering the ask now on screen.
        await answerConversationAsk({
          ...response,
          ...(historyId ? {historyId} : {}),
          ...(occurrence !== undefined ? {occurrence} : {}),
          toolCallId,
          ...(turnTaskId ? {turnTaskId} : {}),
        });
      } catch (error) {
        // An answer delivered after its chat was left can fail there. The hook shows it when the
        // user is back on that chat; otherwise it shows here. One its chat shows (a refused
        // answer's field errors) is expected, not an app error.
        if (isShownInChat(error)) {
          console.info("The answer was refused; its chat shows why.");
        } else {
          console.error("Error answering the question:", chatFailureSummary(error));
        }
        const notice = leftChatNotice({
          failure: error,
          hasLeftChat: chatSessionRef.current !== chatSession,
          notice:
            "Your answer did not reach the chat you gave it in. Open that chat and answer again.",
        });
        if (notice) {
          setLeftChatError(notice);
        }
      }
    },
    [answerConversationAsk, isConversationAskPending]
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

  const handleOpenSkills = useCallback((): void => {
    router.push("/settings/skills");
  }, []);

  const chat = (
    <Box flex="grow">
      <Box direction="row" justifyContent="end" paddingX={3} paddingY={1}>
        <Button
          iconName="wand-magic-sparkles"
          onClick={handleOpenSkills}
          testID="ai-skills-button"
          text="Skills"
          variant="muted"
        />
      </Box>
      {leftChatError ? (
        <Box alignItems="center" direction="row" gap={2} paddingX={3} paddingY={1}>
          <Box flex="grow">
            <Text color="error" testID="ai-left-chat-send-error">
              {leftChatError}
            </Text>
          </Box>
          <Button
            onClick={() => setLeftChatError(undefined)}
            testID="ai-left-chat-send-error-dismiss"
            text="Dismiss"
            variant="muted"
          />
        </Box>
      ) : null}
      {sendError ? (
        <Box paddingX={3} paddingY={1}>
          <Text color="error" testID="ai-send-error">
            {sendError}
          </Text>
        </Box>
      ) : null}
      <GPTChat
        allowHtml
        askErrors={askErrors}
        attachments={fileUploadsEnabled ? attachments : []}
        availableModels={availableModels}
        chatSession={chatSession}
        currentHistoryId={currentHistoryId}
        currentMessages={currentMessages}
        geminiApiKey={geminiApiKey}
        histories={histories}
        hostActions={["exportDataset", "export_csv", "scaleStepper", "toggleChecklist"]}
        isReplyStreaming={isReplyLive({isStreaming, view: conversationView})}
        isStreaming={isStreaming || preparingCount > 0}
        lastTurnFailed={lastTurnFailed || isHardFailure}
        mascot={mascot}
        mcpTools={mcpTools}
        onAskSubmit={handleAskSubmit}
        onAttachFiles={fileUploadsEnabled ? handleAttachFiles : undefined}
        onBlockAction={handleBlockAction}
        onBlockCallback={handleBlockCallback}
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

/**
 * The AI screen for the signed-in account. Keyed by the account, so another account starts with
 * none of the last one's chat state: notices, failure banners, staged files, ratings or answers.
 */
const AiScreen: React.FC = () => {
  const {userId} = useSession();
  return <AiScreenBody key={userId ?? "signed-out"} />;
};

export default AiScreen;
