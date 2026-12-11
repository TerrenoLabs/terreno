import {afterAll, afterEach, describe, it, mock} from "bun:test";
import type {ChoiceAskInput} from "@terreno/blocks";
import {act, fireEvent, render, waitFor, within} from "@testing-library/react-native";
import {assert} from "chai";
import {setImageAsync, setStringAsync} from "expo-clipboard";
import React from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  Pressable,
  type ScaledSize,
  ScrollView,
  type TextProps,
  useWindowDimensions,
} from "react-native";

import type {AskSubmission, ChatAsk, ChatAskState} from "./asks/askTypes";
import type {SelectedFile} from "./FilePickerButton";
import type {GPTChatHistory, GPTChatMessage, GPTChatProps, MessageContentPart} from "./GPTChat";
import {GPTChat} from "./GPTChat";
import {Text} from "./Text";
import {ThemeProvider} from "./Theme";
import {elementProps, findAllByHostType, renderWithTheme} from "./test-utils";

const mockedSetImageAsync = setImageAsync as unknown as ReturnType<typeof mock>;
const mockedSetStringAsync = setStringAsync as unknown as ReturnType<typeof mock>;

const pickedDocument = {mimeType: "text/plain", name: "notes.txt", uri: "file:///notes.txt"};
mock.module("expo-document-picker", () => ({
  getDocumentAsync: mock(async () => ({assets: [pickedDocument], canceled: false})),
}));

// bunSetup.ts mocks IconButton to render null; GPTChat's controls are icon buttons, so replace it
// with a pressable stub that keeps the accessibility label and testID.
mock.module("./IconButton", () => ({
  IconButton: ({
    accessibilityLabel,
    disabled,
    onClick,
    testID,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onClick?: () => void;
    testID?: string;
  }) => React.createElement(Pressable, {accessibilityLabel, disabled, onPress: onClick, testID}),
}));

// Module mocks are global, so restore the bunSetup stub for test files that run after this one.
afterAll(() => {
  mock.module("./IconButton", () => ({IconButton: mock(() => null)}));
});

// The clipboard mocks come from bunSetup.ts and are shared, so later files must not see these calls.
afterEach(() => {
  mockedSetImageAsync.mockClear();
  mockedSetStringAsync.mockClear();
});

// Box and IconButton presses run through an async haptic call, so state updates land in a
// microtask after the event.
const press = async (element: Parameters<typeof fireEvent.press>[0]): Promise<void> => {
  await act(async () => {
    fireEvent.press(element);
  });
};

// Block buttons await a haptic call before onClick.
const pressControl = async (element: Parameters<typeof fireEvent.press>[0]): Promise<void> => {
  await act(async () => {
    fireEvent.press(element);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const BLOCKS_REPLY = `v: 1
blocks:
  - type: heading
    text: Quarter heading
  - type: actions
    id: row
    elements:
      - type: button
        id: reply_btn
        text: Ask again
        action:
          kind: reply
          text: Show the weekly numbers
      - type: button
        id: open_btn
        text: Open
        action:
          kind: open
          route: /reports
      - type: button
        id: run_btn
        text: Export
        action:
          kind: callback
          name: export_csv
`;

const BLOCKS_STREAMING = `v: 1
blocks:
  - type: heading
    text: Done heading
  - type: heading
    text: "Still typ
`;

const histories: GPTChatHistory[] = [
  {id: "h1", prompts: [], title: "First chat"},
  {id: "h2", prompts: []},
];

const renderChat = (overrides: Partial<GPTChatProps> = {}): ReturnType<typeof renderWithTheme> => {
  return renderWithTheme(
    <GPTChat
      currentMessages={[]}
      histories={histories}
      onCreateHistory={() => {}}
      onDeleteHistory={() => {}}
      onSelectHistory={() => {}}
      onSubmit={() => {}}
      testID="gpt-chat"
      {...overrides}
    />
  );
};

describe("GPTChat", () => {
  it("renders the sidebar with chat histories", () => {
    const {getByTestId, getByText} = renderChat();

    assert.isOk(getByTestId("gpt-chat"));
    assert.isOk(getByText("Chats"));
    assert.isOk(getByText("First chat"));
    assert.isOk(getByText("New Chat"));
  });

  it("shows the history sidebar by default", () => {
    const {getByTestId} = renderChat();

    assert.isOk(getByTestId("gpt-history-sidebar"));
    assert.isOk(getByTestId("gpt-new-chat-button"));
  });

  it("leaves out the history sidebar when showHistory is false", () => {
    const {getByTestId, queryByTestId, queryByText} = renderChat({showHistory: false});

    assert.isNull(queryByTestId("gpt-history-sidebar"));
    assert.isNull(queryByTestId("gpt-new-chat-button"));
    assert.isNull(queryByText("Chats"));
    assert.isNull(queryByText("First chat"));
    assert.isOk(getByTestId("gpt-messages"));
    assert.isOk(getByTestId("gpt-chat"));
  });

  it("names each user and assistant row by its role and position, and skips empty replies", () => {
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [
        {content: "hi", role: "user"},
        {content: "Hello", role: "assistant"},
        {content: "", role: "assistant"},
        {content: "again", role: "user"},
      ],
    });

    assert.isOk(getByTestId("gpt-message-user-0"));
    assert.isOk(getByTestId("gpt-message-assistant-1"));
    assert.isNull(queryByTestId("gpt-message-assistant-2"));
    assert.isOk(getByTestId("gpt-message-user-3"));
  });

  it("selects, creates, and deletes histories", async () => {
    const onSelectHistory = mock((_id: string) => {});
    const onCreateHistory = mock(() => {});
    const onDeleteHistory = mock((_id: string) => {});
    const {getByLabelText, getByTestId} = renderChat({
      currentHistoryId: "h1",
      onCreateHistory,
      onDeleteHistory,
      onSelectHistory,
    });

    await press(getByLabelText("Select chat: First chat"));
    await press(getByTestId("gpt-new-chat-button"));
    await press(getByTestId("gpt-history-menu-h2"));
    await press(getByTestId("gpt-delete-history-h2"));

    assert.deepEqual(onSelectHistory.mock.calls, [["h1"]]);
    assert.equal(onCreateHistory.mock.calls.length, 1);
    assert.deepEqual(onDeleteHistory.mock.calls, [["h2"]]);
  });

  it("renames a history and saves the new title once", async () => {
    const onUpdateTitle = mock((_id: string, _title: string) => {});
    const {getByTestId} = renderChat({onUpdateTitle});

    await press(getByTestId("gpt-history-menu-h1"));
    await press(getByTestId("gpt-rename-history-h1"));
    fireEvent.changeText(getByTestId("gpt-rename-input-h1"), "Renamed");
    await press(getByTestId("gpt-rename-save-h1"));

    assert.deepEqual(onUpdateTitle.mock.calls, [["h1", "Renamed"]]);
  });

  it("ignores a rename with a blank title and skips duplicate saves", async () => {
    const onUpdateTitle = mock((_id: string, _title: string) => {});
    const {getByTestId} = renderChat({onUpdateTitle});

    await press(getByTestId("gpt-history-menu-h2"));
    await press(getByTestId("gpt-rename-history-h2"));
    fireEvent.changeText(getByTestId("gpt-rename-input-h2"), "   ");
    fireEvent(getByTestId("gpt-rename-input-h2"), "blur");

    assert.equal(onUpdateTitle.mock.calls.length, 0);
  });

  it("hides the rename action when renaming is not supported", async () => {
    const {getByTestId, queryByTestId} = renderChat();

    await press(getByTestId("gpt-history-menu-h1"));

    assert.isNull(queryByTestId("gpt-rename-history-h1"));
    assert.isOk(getByTestId("gpt-delete-history-h1"));
  });

  it("keeps rename and delete inside a per-row overflow menu", async () => {
    const {getByTestId, queryByTestId} = renderChat({onUpdateTitle: () => {}});

    assert.isOk(getByTestId("gpt-history-menu-h1"));
    assert.isNull(queryByTestId("gpt-rename-history-h1"));
    assert.isNull(queryByTestId("gpt-delete-history-h1"));

    await press(getByTestId("gpt-history-menu-h1"));

    assert.isOk(getByTestId("gpt-rename-history-h1"));
    assert.isOk(getByTestId("gpt-delete-history-h1"));

    await press(getByTestId("gpt-rename-history-h1"));

    assert.isNull(queryByTestId("gpt-delete-history-h1"));
    assert.isOk(getByTestId("gpt-rename-input-h1"));
  });

  it("renders a model selector only when models and a change handler are given", () => {
    const onModelChange = mock((_id: string) => {});
    const {getAllByText} = renderChat({
      availableModels: [
        {label: "Flash", value: "flash"},
        {label: "Pro", value: "pro"},
      ],
      onModelChange,
      selectedModel: "pro",
    });

    assert.isNotEmpty(getAllByText("Pro"));
  });

  it("omits the model selector when there is no change handler", () => {
    const {queryByText} = renderChat({
      availableModels: [{label: "Flash", value: "flash"}],
    });

    assert.isNull(queryByText("Flash"));
  });

  it("hides the optional sidebar buttons when their handlers are missing", () => {
    const {queryByTestId} = renderChat({mcpServers: []});

    assert.isNull(queryByTestId("gpt-api-key-button"));
    assert.isNull(queryByTestId("gpt-memory-button"));
  });

  it("edits the Gemini API key through the modal", async () => {
    const onGeminiApiKeyChange = mock((_key: string) => {});
    const {getByTestId, getByText} = renderChat({geminiApiKey: "old-key", onGeminiApiKeyChange});

    await press(getByTestId("gpt-api-key-button"));
    fireEvent.changeText(getByTestId("gpt-api-key-input"), "new-key");
    await press(getByText("Save"));

    assert.deepEqual(onGeminiApiKeyChange.mock.calls, [["new-key"]]);
  });

  it("saves the Gemini API key on Enter and labels the key field", async () => {
    const onGeminiApiKeyChange = mock((_key: string) => {});
    const {getByTestId} = renderChat({onGeminiApiKeyChange});

    await press(getByTestId("gpt-api-key-button"));
    const input = getByTestId("gpt-api-key-input");
    assert.equal(input.props["aria-label"], "Gemini API key");
    assert.equal(input.props.autoComplete, "off");
    fireEvent.changeText(input, "new-key");
    await act(async () => {
      fireEvent(getByTestId("gpt-api-key-input"), "submitEditing");
    });

    assert.deepEqual(onGeminiApiKeyChange.mock.calls, [["new-key"]]);
  });

  it("dismisses the API key modal without saving", async () => {
    const onGeminiApiKeyChange = mock((_key: string) => {});
    const {getByTestId, getByText} = renderChat({onGeminiApiKeyChange});

    await press(getByTestId("gpt-api-key-button"));
    await press(getByText("Cancel"));

    assert.equal(onGeminiApiKeyChange.mock.calls.length, 0);
  });

  it("opens the system memory editor with the current memory", async () => {
    const onMemoryEdit = mock((_memory: string) => {});
    const {getByTestId} = renderChat({onMemoryEdit, systemMemory: "remember this"});

    await press(getByTestId("gpt-memory-button"));

    assert.deepEqual(onMemoryEdit.mock.calls, [["remember this"]]);
  });

  it("opens the system memory editor with an empty memory by default", async () => {
    const onMemoryEdit = mock((_memory: string) => {});
    const {getByTestId} = renderChat({onMemoryEdit});

    await press(getByTestId("gpt-memory-button"));

    assert.deepEqual(onMemoryEdit.mock.calls, [[""]]);
  });

  it("toggles the MCP server list", async () => {
    const {getByLabelText, getByText, queryByText} = renderChat({
      mcpServers: [
        {connected: true, name: "files"},
        {connected: false, name: "search"},
      ],
    });

    assert.isOk(getByText("1/2 MCP"));
    assert.isNull(queryByText("files"));

    await press(getByLabelText("MCP server status"));
    assert.isOk(getByText("files"));
    assert.isOk(getByText("search"));

    await press(getByLabelText("MCP server status"));
    assert.isNull(queryByText("files"));
  });

  it("renders a disconnected MCP indicator when no server is connected", () => {
    const {getByText} = renderChat({mcpServers: [{connected: false, name: "files"}]});

    assert.isOk(getByText("0/1 MCP"));
  });

  it("lists each tool, what it does, and the arguments it accepts", async () => {
    const {getByTestId, getByText, queryByText} = renderChat({
      mcpTools: [
        {
          description: "Reads files",
          inputSchema: {
            properties: {
              path: {description: "File to read", type: "string"},
            },
            required: ["path"],
            type: "object",
          },
          name: "readFile",
        },
        {name: "writeFile"},
      ],
    });

    await press(getByTestId("gpt-tools-button"));

    assert.isOk(getByText(/assistant can call these tools/));
    assert.isOk(getByText("readFile"));
    assert.isOk(getByText("Reads files"));
    assert.isOk(getByText("writeFile"));
    assert.isNull(queryByText("path (string) · required"));
    assert.isNull(queryByText("None. The assistant calls it with an empty input."));

    await press(getByTestId("gpt-tools-arguments-toggle"));

    assert.isOk(getByText("path (string) · required"));
    assert.isOk(getByText("File to read"));
    assert.isOk(getByText("None. The assistant calls it with an empty input."));
  });

  it("toggles arguments with Space and keeps the list inside a short window", async () => {
    const setWindow = useWindowDimensions as (() => ScaledSize) & {
      mockImplementation: (impl: () => ScaledSize) => void;
    };
    setWindow.mockImplementation(() => ({fontScale: 1, height: 500, scale: 2, width: 375}));
    try {
      const {getByTestId, getByText} = renderChat({
        mcpTools: [
          {
            inputSchema: {
              properties: {path: {type: "string"}},
              required: ["path"],
              type: "object",
            },
            name: "readFile",
          },
        ],
      });

      await press(getByTestId("gpt-tools-button"));
      assert.equal(getByTestId("gpt-tools-scroll").props.style.maxHeight, 280);
      fireEvent(getByTestId("gpt-tools-arguments-toggle"), "keyDown", {
        key: " ",
        preventDefault: () => {},
      });
      assert.isOk(getByText("path (string) · required"));
    } finally {
      setWindow.mockImplementation(() => ({fontScale: 1, height: 812, scale: 2, width: 375}));
    }
  });

  it("reopens the tools list with arguments hidden", async () => {
    const {getByLabelText, getByTestId, queryByText} = renderChat({
      mcpTools: [
        {
          inputSchema: {properties: {path: {type: "string"}}, required: ["path"], type: "object"},
          name: "readFile",
        },
      ],
    });

    await press(getByTestId("gpt-tools-button"));
    await press(getByTestId("gpt-tools-arguments-toggle"));
    assert.isOk(queryByText("path (string) · required"));

    await press(getByLabelText("Close modal"));
    await press(getByTestId("gpt-tools-button"));

    assert.isNull(queryByText("path (string) · required"));
  });

  it("renders no action row for an empty assistant message", () => {
    const {queryByTestId} = renderChat({
      currentMessages: [{content: "   ", role: "assistant"}],
      onRateFeedback: () => {},
    });

    assert.isNull(queryByTestId("gpt-message-actions-0"));
  });

  it("hides the tools button when no tools are published", () => {
    assert.isNull(renderChat().queryByTestId("gpt-tools-button"));
    assert.isNull(renderChat({mcpTools: []}).queryByTestId("gpt-composer-tools"));
  });

  it("omits the mascot when the consumer does not pass one", () => {
    const {queryByTestId} = renderChat({suggestedPrompts: ["Summarize this"]});

    assert.isNull(queryByTestId("gpt-mascot"));
  });

  it("renders the consumer mascot on an empty chat", () => {
    const {getByTestId, getByText} = renderChat({
      mascot: <Text testID="consumer-mascot">App fox</Text>,
    });

    assert.isOk(getByTestId("gpt-mascot"));
    assert.isOk(getByText("App fox"));
  });

  it("keeps the mascot above suggested prompts on an empty chat", () => {
    const {getByTestId, getByText} = renderChat({
      mascot: <Text>App fox</Text>,
      suggestedPrompts: ["Summarize this"],
    });

    assert.isOk(getByTestId("gpt-mascot"));
    assert.isOk(getByText("Try asking..."));
  });

  it("centers the empty state in the chat panel", () => {
    const {getByTestId} = renderChat({
      mascot: <Text>App fox</Text>,
      suggestedPrompts: ["Summarize this"],
    });

    const emptyState = getByTestId("gpt-empty-state");

    assert.equal(emptyState.props.style.flexGrow, 1);
    assert.equal(emptyState.props.style.justifyContent, "center");
    assert.equal(emptyState.props.style.alignItems, "center");
  });

  it("sizes the empty hero to the viewport so short content can center", () => {
    const {getByTestId} = renderChat({
      mascot: <Text>App fox</Text>,
      suggestedPrompts: ["Summarize this"],
    });

    fireEvent(getByTestId("gpt-viewport"), "layout", {
      nativeEvent: {layout: {height: 480, width: 100, x: 0, y: 0}},
    });

    assert.equal(getByTestId("gpt-empty-state").props.style.minHeight, 480);
  });

  it("keeps the empty state inside the scrollable message content", () => {
    const {getByTestId} = renderChat({
      mascot: <Text>App fox</Text>,
      suggestedPrompts: ["Summarize this"],
    });

    assert.isOk(getByTestId("gpt-messages").findByProps({testID: "gpt-empty-state"}));
  });

  it("keeps empty-chat streaming feedback in the centered hero", () => {
    const {getByTestId} = renderChat({
      isStreaming: true,
      mascot: <Text>App fox</Text>,
    });

    assert.isOk(getByTestId("gpt-empty-state").findByProps({testID: "gpt-streaming-indicator"}));
  });

  it("drops the centered empty state once messages exist", () => {
    const {queryByTestId} = renderChat({
      currentMessages: [{content: "Hi there", role: "user"}],
      mascot: <Text>App fox</Text>,
      suggestedPrompts: ["Summarize this"],
    });

    assert.isNull(queryByTestId("gpt-empty-state"));
  });

  it("vertically centers each composer control beside the input", () => {
    const {getByTestId} = renderChat({
      mcpTools: [{name: "readFile"}],
      onAttachFiles: () => {},
    });

    // Button hard-codes alignSelf, so each control sits in a full-height cell that centers it.
    for (const cell of ["gpt-composer-attach", "gpt-composer-tools", "gpt-composer-send"]) {
      assert.equal(getByTestId(cell).props.style.justifyContent, "center");
    }
  });

  it("omits the attachment composer cell when attachments are unavailable", () => {
    const {queryByTestId} = renderChat();

    assert.isNull(queryByTestId("gpt-composer-attach"));
  });

  it("hides the mascot after messages exist", () => {
    const {queryByTestId} = renderChat({
      currentMessages: [{content: "Hi there", role: "user"}],
      mascot: <Text>App fox</Text>,
    });

    assert.isNull(queryByTestId("gpt-mascot"));
  });

  it("renders suggested prompts and submits the tapped prompt", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const {getByLabelText, getByText} = renderChat({
      onSubmit,
      suggestedPrompts: ["Summarize this"],
    });

    assert.isOk(getByText("Try asking..."));
    await press(getByLabelText("Summarize this"));

    assert.deepEqual(onSubmit.mock.calls, [["Summarize this"]]);
  });

  it("queues a tapped suggested prompt while streaming instead of submitting it", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const {getByLabelText, getByTestId} = renderChat({
      isStreaming: true,
      onSubmit,
      suggestedPrompts: ["Summarize this"],
    });

    await press(getByLabelText("Summarize this"));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.include(
      JSON.stringify(getByTestId("gpt-queue-item-0").props.children),
      "Summarize this"
    );
  });

  it("submits typed input and clears the field", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const {getByTestId} = renderChat({onSubmit});

    fireEvent.changeText(getByTestId("gpt-input"), "  Hello  ");
    await press(getByTestId("gpt-submit"));

    assert.deepEqual(onSubmit.mock.calls, [["Hello"]]);
    assert.equal(getByTestId("gpt-input").props.value, "");
  });

  it("does not submit blank input", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const {getByTestId} = renderChat({onSubmit});

    fireEvent.changeText(getByTestId("gpt-input"), "   ");
    await press(getByTestId("gpt-submit"));

    assert.equal(onSubmit.mock.calls.length, 0);
  });

  it("queues typed input while streaming instead of calling onSubmit", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const {getByTestId} = renderChat({isStreaming: true, onSubmit});

    fireEvent.changeText(getByTestId("gpt-input"), "Hello");
    await press(getByTestId("gpt-submit"));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.isOk(getByTestId("gpt-queue-item-0"));
    assert.equal(getByTestId("gpt-input").props.value, "");
  });

  it("renders user and assistant messages", async () => {
    const messages: GPTChatMessage[] = [
      {content: "Hi there", role: "user"},
      {content: "Hello!", role: "assistant"},
    ];
    const {getByText, toJSON} = renderChat({currentMessages: messages});

    assert.isOk(getByText("Hi there"));
    // The assistant message renders through the lazily loaded markdown view.
    await waitFor(() => {
      assert.include(JSON.stringify(toJSON()), "Hello!");
    });
  });

  it("expands tool call details", async () => {
    const messages: GPTChatMessage[] = [
      {
        content: "",
        role: "tool-call",
        toolCall: {args: {path: "README.md"}, toolCallId: "1", toolName: "readFile"},
      },
    ];
    const {getByLabelText, getByText, queryByText} = renderChat({currentMessages: messages});

    assert.isNull(queryByText(/README.md/));
    await press(getByLabelText("Tool: readFile"));
    assert.isOk(getByText(/README.md/));
  });

  it("expands string and object tool results", async () => {
    const messages: GPTChatMessage[] = [
      {
        content: "",
        role: "tool-result",
        toolResult: {result: "done", toolCallId: "1", toolName: "readFile"},
      },
      {
        content: "",
        role: "tool-result",
        toolResult: {result: {ok: true}, toolCallId: "2", toolName: "writeFile"},
      },
    ];
    const {getByLabelText, getByText} = renderChat({currentMessages: messages});

    await press(getByLabelText("Tool: readFile"));
    await press(getByLabelText("Tool: writeFile"));

    assert.isOk(getByText("done"));
    assert.isOk(getByText(/"ok": true/));
  });

  it("combines a tool call and its result into one scrolling row", async () => {
    const longResult = `row\n${"patient\n".repeat(80)}`;
    const messages: GPTChatMessage[] = [
      {
        content: "",
        role: "tool-call",
        toolCall: {args: {limit: 50}, toolCallId: "users-1", toolName: "users_list"},
      },
      {
        content: "",
        role: "tool-result",
        toolResult: {result: longResult, toolCallId: "users-1", toolName: "users_list"},
      },
    ];
    const {getAllByLabelText, getByLabelText, getByTestId, getByText, queryByLabelText} =
      renderChat({
        currentMessages: messages,
      });

    assert.lengthOf(getAllByLabelText("Tool: users_list"), 1);
    assert.isNull(queryByLabelText("Result: users_list"));
    await press(getByLabelText("Tool: users_list"));

    const body = getByTestId("gpt-tool-body-users-1");
    const style = [body.props.style].flat(Infinity);
    assert.isTrue(style.some((entry) => entry?.maxHeight === 240));
    assert.isOk(getByText(/"limit": 50/));
    assert.isOk(getByText(/patient/));
  });

  it("renders image and file content parts", () => {
    const messages: GPTChatMessage[] = [
      {
        content: "See attached",
        contentParts: [
          {text: "See attached", type: "text"},
          {type: "image", url: "https://example.com/pic.png"},
          {mimeType: "application/pdf", type: "file", url: "https://example.com/doc.pdf"},
          {filename: "notes.txt", mimeType: "text/plain", type: "file", url: "file:///notes.txt"},
        ],
        role: "user",
      },
    ];
    const {getByText} = renderChat({currentMessages: messages});

    assert.isOk(getByText("File"));
    assert.isOk(getByText("notes.txt"));
  });

  it("shows an expired file as an expired download with no download action", () => {
    const messages: GPTChatMessage[] = [
      {
        content: "",
        contentParts: [
          {
            expired: true,
            filename: "report.csv",
            mimeType: "text/csv",
            type: "file",
            url: "data:text/csv;base64,YQ==",
          },
        ],
        role: "assistant",
      },
    ];
    const {getByLabelText, getByTestId, queryByLabelText} = renderChat({
      currentMessages: messages,
    });

    assert.isOk(getByLabelText("File: report.csv, download expired"));
    assert.isOk(getByTestId("gpt-message-file-expired-0-0"));
    assert.isNull(queryByLabelText("File: report.csv"));
  });

  it("downloads a file content part on press", async () => {
    const messages: GPTChatMessage[] = [
      {
        content: "",
        contentParts: [
          {filename: "doc.pdf", mimeType: "application/pdf", type: "file", url: "data:abc"},
        ],
        role: "assistant",
      },
    ];
    const clicked: string[] = [];
    const link = {click: () => clicked.push("click"), download: "", href: ""};
    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const domGlobals = globalThis as unknown as {
      document?: unknown;
      window?: unknown;
    };
    const originalDocument = domGlobals.document;
    const originalWindow = domGlobals.window;
    domGlobals.window = {};
    domGlobals.document = {
      body: {
        appendChild: (node: unknown) => appended.push(node),
        removeChild: (node: unknown) => removed.push(node),
      },
      createElement: () => link,
    };

    try {
      const {getByLabelText} = renderChat({currentMessages: messages});
      await press(getByLabelText("File: doc.pdf"));
    } finally {
      domGlobals.document = originalDocument;
      domGlobals.window = originalWindow;
    }

    assert.equal(link.href, "data:abc");
    assert.equal(link.download, "doc.pdf");
    assert.deepEqual(clicked, ["click"]);
    assert.deepEqual(appended, [link]);
    assert.deepEqual(removed, [link]);
  });

  it("skips the download outside a browser environment", async () => {
    const messages: GPTChatMessage[] = [
      {
        content: "",
        contentParts: [{mimeType: "text/plain", type: "file", url: "https://example.com/a.txt"}],
        role: "assistant",
      },
    ];
    const domGlobals = globalThis as unknown as {window?: unknown};
    const originalWindow = domGlobals.window;
    domGlobals.window = undefined;

    try {
      const {getByLabelText} = renderChat({currentMessages: messages});
      await press(getByLabelText("File: File"));
    } finally {
      domGlobals.window = originalWindow;
    }
  });

  it("rates assistant messages and toggles the rating off", () => {
    const onRateFeedback = mock((_index: number, _rating: "up" | "down" | null) => {});
    const messages: GPTChatMessage[] = [
      {content: "Hello!", rating: "up", role: "assistant"},
      {content: "More", role: "assistant"},
    ];
    const {getByTestId} = renderChat({currentMessages: messages, onRateFeedback});

    fireEvent.press(getByTestId("gpt-rate-up-0"));
    fireEvent.press(getByTestId("gpt-rate-down-0"));
    fireEvent.press(getByTestId("gpt-rate-down-1"));

    assert.deepEqual(onRateFeedback.mock.calls, [
      [0, null],
      [0, "down"],
      [1, "down"],
    ]);
  });

  it("hides rating buttons on a reply the server has not saved", () => {
    const onRateFeedback = mock((_index: number, _rating: "up" | "down" | null) => {});
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [
        {content: "Saved", role: "assistant"},
        {content: "Hi", role: "user"},
        {content: "Partial reply", isUnsaved: true, role: "assistant"},
      ],
      onRateFeedback,
    });

    assert.isOk(getByTestId("gpt-rate-up-0"));
    assert.isNull(queryByTestId("gpt-rate-up-2"));
    assert.isNull(queryByTestId("gpt-rate-down-2"));
  });

  it("hides rating buttons without a feedback handler", () => {
    const {queryByTestId} = renderChat({
      currentMessages: [{content: "Hello!", role: "assistant"}],
    });

    assert.isNull(queryByTestId("gpt-rate-up-0"));
  });

  it("copies an assistant message to the clipboard", async () => {
    mockedSetStringAsync.mockClear();
    const {getByTestId} = renderChat({
      currentMessages: [{content: "Copy me", role: "assistant"}],
    });

    await act(async () => {
      fireEvent.press(getByTestId("gpt-copy-msg-0"));
    });

    assert.deepEqual(mockedSetStringAsync.mock.calls, [["Copy me"]]);
  });

  it("copies the image, not placeholder text, for an image-only reply", async () => {
    mockedSetStringAsync.mockClear();
    mockedSetImageAsync.mockClear();
    const {getByTestId} = renderChat({
      currentMessages: [
        {
          content: "",
          contentParts: [{mimeType: "image/png", type: "image", url: "data:image/png;base64,AAAA"}],
          role: "assistant",
        },
      ],
    });

    await press(getByTestId("gpt-copy-msg-0"));

    assert.deepEqual(mockedSetImageAsync.mock.calls, [["AAAA"]]);
    assert.equal(mockedSetStringAsync.mock.calls.length, 0);
  });

  it("keeps a single copy button when a reply includes text and an image", async () => {
    mockedSetStringAsync.mockClear();
    mockedSetImageAsync.mockClear();
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [
        {
          content: "Here you go",
          contentParts: [{mimeType: "image/png", type: "image", url: "data:image/png;base64,BBBB"}],
          role: "assistant",
        },
      ],
    });

    assert.isNull(queryByTestId("gpt-copy-image"));
    await press(getByTestId("gpt-copy-msg-0"));

    assert.deepEqual(mockedSetStringAsync.mock.calls, [["Here you go"]]);
    assert.equal(mockedSetImageAsync.mock.calls.length, 0);
  });

  it("puts image copy and download on the same row as the ratings", () => {
    const originalOS = Platform.OS;
    Platform.OS = "web";
    try {
      const {getByTestId, queryByTestId} = renderChat({
        currentMessages: [
          {
            content: "",
            contentParts: [
              {mimeType: "image/png", type: "image", url: "data:image/png;base64,AAAA"},
            ],
            role: "assistant",
          },
        ],
        onRateFeedback: () => {},
      });
      const actions = getByTestId("gpt-message-actions-0");

      assert.isOk(within(actions).getByTestId("gpt-copy-msg-0"));
      assert.isOk(within(actions).getByTestId("gpt-download-image-0"));
      assert.isOk(within(actions).getByTestId("gpt-rate-up-0"));
      assert.isOk(within(actions).getByTestId("gpt-rate-down-0"));
      assert.isNull(queryByTestId("gpt-copy-image"));
    } finally {
      Platform.OS = originalOS;
    }
  });

  it("grows the composer up to a maximum height and resets after sending", async () => {
    const {getByTestId} = renderChat();
    const input = getByTestId("gpt-input");
    fireEvent.changeText(input, "Long pasted notes");

    fireEvent(input, "contentSizeChange", {nativeEvent: {contentSize: {height: 120, width: 100}}});
    const grownStyle = [getByTestId("gpt-input").props.style].flat(Infinity);
    assert.isTrue(grownStyle.some((style) => style?.height === 120));

    fireEvent(getByTestId("gpt-input"), "contentSizeChange", {
      nativeEvent: {contentSize: {height: 900, width: 100}},
    });
    const cappedStyle = [getByTestId("gpt-input").props.style].flat(Infinity);
    assert.isTrue(cappedStyle.some((style) => style?.height === 200));

    await press(getByTestId("gpt-submit"));
    const resetStyle = [getByTestId("gpt-input").props.style].flat(Infinity);
    assert.isTrue(resetStyle.some((style) => style?.height === 40));
  });

  it("keeps the input enabled but disables the attachment picker while streaming", () => {
    const {getByTestId} = renderChat({isStreaming: true, onAttachFiles: () => {}});

    assert.isNotTrue(getByTestId("gpt-input").props.readOnly);
    assert.isTrue(getByTestId("gpt-attach-button").props.disabled);
  });

  it("keeps the attachment picker enabled when not streaming", () => {
    const {getByTestId} = renderChat({onAttachFiles: () => {}});

    assert.isNotTrue(getByTestId("gpt-attach-button").props.disabled);
  });

  it("hides the attachment picker without an attach handler", () => {
    const {queryByTestId} = renderChat();

    assert.isNull(queryByTestId("gpt-attach-button"));
  });

  it("shows the scroll to bottom button once scrolled away from the end", async () => {
    const {getByTestId, getByText, queryByText, UNSAFE_getByType} = renderChat({
      currentMessages: [{content: "Hello!", role: "assistant"}],
    });

    assert.isNull(queryByText("Scroll to bottom"));

    fireEvent(getByTestId("gpt-viewport"), "layout", {
      nativeEvent: {layout: {height: 200, width: 100, x: 0, y: 0}},
    });
    fireEvent(getByTestId("gpt-messages"), "layout", {
      nativeEvent: {layout: {height: 600, width: 100, x: 0, y: 0}},
    });
    await act(async () => {
      fireEvent.scroll(UNSAFE_getByType(ScrollView), {
        nativeEvent: {contentOffset: {x: 0, y: 100}},
      });
    });

    assert.isOk(getByText("Scroll to bottom"));

    await press(getByText("Scroll to bottom"));

    assert.isNull(queryByText("Scroll to bottom"));
  });

  it("never shows scroll to bottom in an empty chat", async () => {
    const {getByTestId, queryByText, UNSAFE_getByType} = renderChat({currentMessages: []});

    fireEvent(getByTestId("gpt-viewport"), "layout", {
      nativeEvent: {layout: {height: 200, width: 100, x: 0, y: 0}},
    });
    fireEvent(getByTestId("gpt-messages"), "layout", {
      nativeEvent: {layout: {height: 600, width: 100, x: 0, y: 0}},
    });
    await act(async () => {
      fireEvent.scroll(UNSAFE_getByType(ScrollView), {
        nativeEvent: {contentOffset: {x: 0, y: 0}},
      });
    });

    assert.isNull(queryByText("Scroll to bottom"));
  });

  it("hides scroll to bottom once the content fits the viewport", async () => {
    const {getByTestId, getByText, queryByText, UNSAFE_getByType} = renderChat({
      currentMessages: [{content: "Hello!", role: "assistant"}],
    });

    fireEvent(getByTestId("gpt-viewport"), "layout", {
      nativeEvent: {layout: {height: 200, width: 100, x: 0, y: 0}},
    });
    fireEvent(getByTestId("gpt-messages"), "layout", {
      nativeEvent: {layout: {height: 600, width: 100, x: 0, y: 0}},
    });
    await act(async () => {
      fireEvent.scroll(UNSAFE_getByType(ScrollView), {
        nativeEvent: {contentOffset: {x: 0, y: 0}},
      });
    });
    assert.isOk(getByText("Scroll to bottom"));

    await act(async () => {
      fireEvent(getByTestId("gpt-messages"), "layout", {
        nativeEvent: {layout: {height: 150, width: 100, x: 0, y: 0}},
      });
    });

    assert.isNull(queryByText("Scroll to bottom"));
  });

  it("renders attachments and the attach button", () => {
    const onAttachFiles = mock(() => {});
    const onRemoveAttachment = mock((_index: number) => {});
    const {getByTestId} = renderChat({
      attachments: [{mimeType: "image/png", name: "photo.png", uri: "file:///photo.png"}],
      onAttachFiles,
      onRemoveAttachment,
    });

    assert.isOk(getByTestId("gpt-attach-button"));
    assert.isOk(getByTestId("attachment-preview"));
  });

  it("hides the attachment preview without a remove handler", () => {
    const {queryByTestId} = renderChat({
      attachments: [{mimeType: "image/png", name: "photo.png", uri: "file:///photo.png"}],
    });

    assert.isNull(queryByTestId("attachment-preview"));
  });

  it("renders nothing for unknown content part types", () => {
    const parts = [
      {type: "audio", url: "https://example.com/a.mp3"},
    ] as unknown as MessageContentPart[];
    const {getByText, queryByText} = renderChat({
      currentMessages: [{content: "Listen", contentParts: parts, role: "user"}],
    });

    assert.isOk(getByText("Listen"));
    assert.isNull(queryByText("File"));
  });

  it("forwards picked files to onAttachFiles", async () => {
    const onAttachFiles = mock((_files: SelectedFile[]) => {});
    const {getByTestId, getByText} = renderChat({onAttachFiles});

    await press(getByTestId("gpt-attach-button"));
    await press(getByText("Document"));

    await waitFor(() => {
      assert.deepEqual(onAttachFiles.mock.calls, [[[pickedDocument]]]);
    });
  });

  it("saves a rename only once when blur and enter both fire", async () => {
    const onUpdateTitle = mock((_id: string, _title: string) => {});
    const {getByTestId} = renderChat({onUpdateTitle});

    await press(getByTestId("gpt-history-menu-h1"));
    await press(getByTestId("gpt-rename-history-h1"));
    fireEvent.changeText(getByTestId("gpt-rename-input-h1"), "Renamed");
    const input = getByTestId("gpt-rename-input-h1");
    await act(async () => {
      input.props.onSubmitEditing();
      input.props.onBlur();
    });

    assert.deepEqual(onUpdateTitle.mock.calls, [["h1", "Renamed"]]);
  });

  it("scrolls to the bottom when new messages arrive", () => {
    const {getByText, rerender} = renderChat({
      currentMessages: [{content: "First", role: "assistant"}],
    });

    rerender(
      <GPTChat
        currentMessages={[
          {content: "First", role: "assistant"},
          {content: "Second", role: "assistant"},
        ]}
        histories={histories}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={() => {}}
        testID="gpt-chat"
      />
    );

    assert.isOk(getByText("Second"));
  });
});

describe("GPTChat web keyboard submit", () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Platform.OS = originalOS;
  });

  const renderOnWeb = (): {
    handlers: Map<string, (event: Event) => void>;
    onSubmit: ReturnType<typeof mock<(prompt: string) => void>>;
    result: ReturnType<typeof render>;
    removed: string[];
  } => {
    Platform.OS = "web";
    const handlers = new Map<string, (event: Event) => void>();
    const removed: string[] = [];
    const onSubmit = mock((_prompt: string) => {});
    const node = {
      addEventListener: (type: string, handler: (event: Event) => void): void => {
        handlers.set(type, handler);
      },
      removeEventListener: (type: string): void => {
        removed.push(type);
      },
      scrollToEnd: () => {},
    };
    const result = render(
      <GPTChat
        currentMessages={[]}
        histories={histories}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={onSubmit}
        testID="gpt-chat"
      />,
      {
        createNodeMock: () => node,
        wrapper: ThemeProvider,
      }
    );
    return {handlers, onSubmit, removed, result};
  };

  const keyEvent = (init: {
    key: string;
    metaKey?: boolean;
    shiftKey?: boolean;
  }): {
    event: Event;
    prevented: () => boolean;
  } => {
    let prevented = false;
    const event = {
      key: init.key,
      metaKey: init.metaKey ?? false,
      preventDefault: (): void => {
        prevented = true;
      },
      shiftKey: init.shiftKey ?? false,
    } as unknown as Event;
    return {event, prevented: (): boolean => prevented};
  };

  it("submits on Enter but not on other keys or modified Enter", async () => {
    const {handlers, onSubmit, result} = renderOnWeb();
    const keydown = handlers.get("keydown");
    assert.isFunction(keydown);

    fireEvent.changeText(result.getByTestId("gpt-input"), "Hello there");

    const other = keyEvent({key: "a"});
    const shifted = keyEvent({key: "Enter", shiftKey: true});
    const meta = keyEvent({key: "Enter", metaKey: true});
    await act(async () => {
      keydown?.(other.event);
      keydown?.(shifted.event);
      keydown?.(meta.event);
    });
    assert.isFalse(other.prevented());
    assert.isFalse(shifted.prevented());
    assert.isFalse(meta.prevented());
    assert.equal(onSubmit.mock.calls.length, 0);

    const enter = keyEvent({key: "Enter"});
    await act(async () => {
      keydown?.(enter.event);
    });
    assert.isTrue(enter.prevented());
    assert.deepEqual(onSubmit.mock.calls, [["Hello there"]]);
  });

  it("removes the keydown listener on unmount", () => {
    const {removed, result} = renderOnWeb();
    result.unmount();
    assert.include(removed, "keydown");
  });
});

describe("GPTChat asks", () => {
  const PLAN_INPUT: ChoiceAskInput = {
    default: ["team"],
    options: [
      {description: "$0, one seat", id: "starter", label: "Starter"},
      {description: "$20 per seat", id: "team", label: "Team"},
      {id: "enterprise", label: "Enterprise"},
    ],
    prompt: "Which plan should I set up?",
    select: "one",
    title: "Choose a plan",
  };

  const planAsk = (state: Partial<ChatAskState> & {input?: ChoiceAskInput} = {}): ChatAsk => ({
    input: PLAN_INPUT,
    kind: "choice",
    status: "pending",
    toolCallId: "call_plan",
    ...state,
  });

  const askMessage = (ask: ChatAsk): GPTChatMessage => ({
    ask,
    content: "Tool call: ask_choice",
    role: "tool-call",
    toolCall: {args: {...ask.input}, toolCallId: ask.toolCallId, toolName: "ask_choice"},
  });

  const askResultMessage = (result: unknown): GPTChatMessage => ({
    content: "Tool result: ask_choice",
    role: "tool-result",
    toolResult: {result, toolCallId: "call_plan", toolName: "ask_choice"},
  });

  const userMessage: GPTChatMessage = {content: "Set up my workspace", role: "user"};

  const originalOS = Platform.OS;
  const setAccessibilityFocus = AccessibilityInfo.setAccessibilityFocus as ReturnType<typeof mock>;

  afterEach(() => {
    Platform.OS = originalOS;
  });

  it("renders a pending ask as a card in place of its tool call and sends the answer", async () => {
    const onAskSubmit = mock(async (_submission: AskSubmission) => {});
    const {getByTestId, queryByText} = renderChat({
      currentMessages: [userMessage, askMessage(planAsk())],
      onAskSubmit,
    });

    assert.isOk(getByTestId("gpt-ask-call_plan"));
    assert.isNull(queryByText("Tool: ask_choice"));
    await act(async () => {
      fireEvent.press(getByTestId("gpt-ask-call_plan-button-option:team"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.deepEqual(onAskSubmit.mock.calls[0]?.[0], {
      response: {action: "accept", content: {selected: ["team"]}},
      toolCallId: "call_plan",
    });
  });

  it("keeps a pending ask restored from history interactive", async () => {
    const onAskSubmit = mock(async (_submission: AskSubmission) => {});
    const restored: GPTChatHistory = {
      id: "h3",
      prompts: [userMessage, askMessage(planAsk({simple: undefined}))],
      title: "Plan setup",
    };
    const {getByTestId} = renderChat({
      currentHistoryId: "h3",
      currentMessages: restored.prompts,
      histories: [...histories, restored],
      onAskSubmit,
    });

    await act(async () => {
      fireEvent.press(getByTestId("gpt-ask-call_plan-button-skip"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The answer names the chat the restored ask belongs to.
    assert.deepEqual(onAskSubmit.mock.calls[0]?.[0], {
      historyId: "h3",
      response: {action: "decline"},
      toolCallId: "call_plan",
    });
  });

  it("sends the checked options and the Other text of a restored select many ask", async () => {
    const onAskSubmit = mock(async (_submission: AskSubmission) => {});
    const toppingsAsk = planAsk({
      input: {
        allowOther: true,
        default: ["cheese"],
        maxSelected: 3,
        options: [
          {id: "cheese", label: "Extra cheese"},
          {id: "mushrooms", label: "Mushrooms"},
          {id: "olives", label: "Olives"},
        ],
        otherLabel: "Another topping",
        prompt: "Which toppings should I add?",
        select: "many",
      },
      simple: undefined,
      toolCallId: "call_toppings",
    });
    const restored: GPTChatHistory = {
      id: "h4",
      prompts: [userMessage, askMessage(toppingsAsk)],
      title: "Building a pizza",
    };
    const {getByLabelText, getByTestId} = renderChat({
      currentHistoryId: "h4",
      currentMessages: restored.prompts,
      histories: [...histories, restored],
      onAskSubmit,
    });

    await press(getByLabelText("Olives"));
    await act(async () => {
      fireEvent.changeText(getByTestId("gpt-ask-call_toppings-other"), "Basil");
    });
    await press(getByTestId("gpt-ask-call_toppings-submit"));

    assert.deepEqual(onAskSubmit.mock.calls[0]?.[0], {
      historyId: "h4",
      response: {action: "accept", content: {other: "Basil", selected: ["cheese", "olives"]}},
      toolCallId: "call_toppings",
    });
  });

  describe("files asks", () => {
    const notesAsk = (state: Partial<ChatAsk> = {}): ChatAsk =>
      ({
        input: {accept: ["text"], maxFiles: 1, prompt: "Upload your notes."},
        kind: "files",
        status: "pending",
        toolCallId: "call_notes",
        ...state,
      }) as ChatAsk;

    const filesMessage = (ask: ChatAsk): GPTChatMessage => ({
      ask,
      content: "Tool call: ask_files",
      role: "tool-call",
      toolCall: {args: {...ask.input}, toolCallId: ask.toolCallId, toolName: "ask_files"},
    });

    it("sends the refs resolveAskFiles returns for the picked files", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      const resolveAskFiles = mock(async (files: SelectedFile[]) =>
        files.map((file) => ({
          fileId: "upload-1",
          filename: file.name,
          mimeType: file.mimeType,
          size: 12,
        }))
      );
      const {getByTestId, getByText} = renderChat({
        currentMessages: [userMessage, filesMessage(notesAsk())],
        onAskSubmit,
        resolveAskFiles,
      });

      await press(getByTestId("gpt-ask-call_notes-picker"));
      await waitFor(() => assert.isOk(getByText("notes.txt")));
      await press(getByTestId("gpt-ask-call_notes-submit"));

      assert.deepEqual(resolveAskFiles.mock.calls[0]?.[0], [pickedDocument]);
      assert.deepEqual(onAskSubmit.mock.calls[0]?.[0], {
        response: {
          action: "accept",
          content: {
            files: [{fileId: "upload-1", filename: "notes.txt", mimeType: "text/plain", size: 12}],
          },
        },
        toolCallId: "call_notes",
      });
    });

    const NOTES_REF = {fileId: "f1", filename: "notes.txt", mimeType: "text/plain", size: 3};

    const filesChat = ({
      historyId,
      onAskSubmit,
      resolveAskFiles,
      turnTaskId,
    }: {
      historyId: string;
      onAskSubmit: GPTChatProps["onAskSubmit"];
      resolveAskFiles: GPTChatProps["resolveAskFiles"];
      turnTaskId?: string;
    }): React.ReactElement => (
      <GPTChat
        currentHistoryId={historyId}
        currentMessages={[userMessage, filesMessage(notesAsk(turnTaskId ? {turnTaskId} : {}))]}
        histories={histories}
        onAskSubmit={onAskSubmit}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={() => {}}
        resolveAskFiles={resolveAskFiles}
      />
    );

    it("names the chat and turn of the ask its answer was given for", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      const resolveAskFiles = mock(async () => [NOTES_REF]);
      const {getByTestId, getByText} = renderWithTheme(
        filesChat({historyId: "h1", onAskSubmit, resolveAskFiles, turnTaskId: "turn-1"})
      );
      await press(getByTestId("gpt-ask-call_notes-picker"));
      await waitFor(() => assert.isOk(getByText("notes.txt")));
      await press(getByTestId("gpt-ask-call_notes-submit"));

      assert.deepEqual(onAskSubmit.mock.calls[0]?.[0], {
        historyId: "h1",
        response: {action: "accept", content: {files: [NOTES_REF]}},
        toolCallId: "call_notes",
        turnTaskId: "turn-1",
      });
    });

    it("names the occurrence of the ask its answer was given for", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      const resolveAskFiles = mock(async () => [NOTES_REF]);
      const {getByTestId, getByText} = renderWithTheme(
        <GPTChat
          currentHistoryId="h1"
          currentMessages={[
            userMessage,
            filesMessage(notesAsk({occurrence: 2, turnTaskId: "turn-1"})),
          ]}
          histories={histories}
          onAskSubmit={onAskSubmit}
          onCreateHistory={() => {}}
          onDeleteHistory={() => {}}
          onSelectHistory={() => {}}
          onSubmit={() => {}}
          resolveAskFiles={resolveAskFiles}
        />
      );
      await press(getByTestId("gpt-ask-call_notes-picker"));
      await waitFor(() => assert.isOk(getByText("notes.txt")));
      await press(getByTestId("gpt-ask-call_notes-submit"));

      assert.equal(onAskSubmit.mock.calls[0]?.[0]?.occurrence, 2);
    });

    it("drops files still being prepared when another chat shows an ask with the same call id at the same row", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      let finishPreparing: (refs: Array<typeof NOTES_REF>) => void = () => {};
      const resolveAskFiles = mock(
        () =>
          new Promise<Array<typeof NOTES_REF>>((resolve) => {
            finishPreparing = resolve;
          })
      );
      const {getByTestId, getByText, rerender} = renderWithTheme(
        filesChat({historyId: "h1", onAskSubmit, resolveAskFiles})
      );
      await press(getByTestId("gpt-ask-call_notes-picker"));
      await waitFor(() => assert.isOk(getByText("notes.txt")));
      await press(getByTestId("gpt-ask-call_notes-submit"));
      assert.lengthOf(resolveAskFiles.mock.calls, 1);

      rerender(filesChat({historyId: "h2", onAskSubmit, resolveAskFiles}));
      await act(async () => {
        finishPreparing([NOTES_REF]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      assert.lengthOf(onAskSubmit.mock.calls, 0);
    });

    it("drops files still being prepared when the ask stops waiting (dismissed or cancelled)", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      let finishPreparing: (refs: Array<typeof NOTES_REF>) => void = () => {};
      const resolveAskFiles = mock(
        () =>
          new Promise<Array<typeof NOTES_REF>>((resolve) => {
            finishPreparing = resolve;
          })
      );
      const chat = (status: ChatAsk["status"]): React.ReactElement => (
        <GPTChat
          currentHistoryId="h1"
          currentMessages={[userMessage, filesMessage(notesAsk({status}))]}
          histories={histories}
          onAskSubmit={onAskSubmit}
          onCreateHistory={() => {}}
          onDeleteHistory={() => {}}
          onSelectHistory={() => {}}
          onSubmit={() => {}}
          resolveAskFiles={resolveAskFiles}
        />
      );
      const {getByTestId, getByText, rerender} = renderWithTheme(chat("pending"));
      await press(getByTestId("gpt-ask-call_notes-picker"));
      await waitFor(() => assert.isOk(getByText("notes.txt")));
      await press(getByTestId("gpt-ask-call_notes-submit"));

      rerender(chat("cancelled"));
      await act(async () => {
        finishPreparing([NOTES_REF]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      assert.lengthOf(onAskSubmit.mock.calls, 0);
    });

    it("hides an ask's result row that no call row before it pairs", () => {
      const {queryByTestId} = renderChat({
        currentMessages: [
          userMessage,
          {
            content: "",
            role: "tool-result",
            toolResult: {
              result: {action: "decline"},
              toolCallId: "call_notes",
              toolName: "ask_files",
            },
          },
          filesMessage(notesAsk({status: "answered"})),
        ],
      });
      assert.isNull(queryByTestId("gpt-tool-call_notes"));
    });

    it("shows an approved tool's own result after its approval ask's answer", () => {
      const {getByTestId} = renderChat({
        currentMessages: [
          userMessage,
          {
            ask: {
              input: {prompt: "Archive 12 chats?"},
              kind: "confirm",
              status: "answered",
              toolCallId: "call_archive",
            } as ChatAsk,
            content: "Tool call: archive",
            role: "tool-call",
            toolCall: {args: {}, toolCallId: "call_archive", toolName: "archive"},
          },
          {
            content: "",
            role: "tool-result",
            toolResult: {
              result: {action: "accept", content: {confirmed: true}},
              toolCallId: "call_archive",
              toolName: "archive",
            },
          },
          {
            content: "",
            role: "tool-result",
            toolResult: {result: {archived: 12}, toolCallId: "call_archive", toolName: "archive"},
          },
        ],
      });
      assert.isOk(getByTestId("gpt-tool-call_archive"));
    });

    it("summarizes an answered files ask from the stored metadata", () => {
      const {getByText} = renderChat({
        currentMessages: [
          userMessage,
          filesMessage(notesAsk({status: "answered"})),
          {
            content: "Tool result: ask_files",
            role: "tool-result",
            toolResult: {
              result: {
                action: "accept",
                content: {files: [{filename: "notes.txt", mimeType: "text/plain", size: 12}]},
              },
              toolCallId: "call_notes",
              toolName: "ask_files",
            },
          },
        ],
      });

      assert.isOk(getByText("You sent 1 file: notes.txt"));
    });
  });

  describe("confirm asks", () => {
    const archiveAsk = (state: Partial<ChatAsk> = {}): ChatAsk =>
      ({
        input: {
          confirmLabel: "Archive 12 chats",
          denyLabel: "Keep them",
          destructive: true,
          prompt: "Archive the 12 chats older than 90 days?",
        },
        kind: "confirm",
        status: "pending",
        toolCallId: "call_archive",
        ...state,
      }) as ChatAsk;

    const confirmMessage = (ask: ChatAsk): GPTChatMessage => ({
      ask,
      content: "Tool call: ask_confirm",
      role: "tool-call",
      toolCall: {args: {...ask.input}, toolCallId: ask.toolCallId, toolName: "ask_confirm"},
    });

    it("sends {confirmed: false} from the deny button of a restored confirm ask", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      const restored: GPTChatHistory = {
        id: "h5",
        prompts: [userMessage, confirmMessage(archiveAsk())],
        title: "Cleaning up",
      };
      const {getByTestId} = renderChat({
        currentHistoryId: "h5",
        currentMessages: restored.prompts,
        histories: [...histories, restored],
        onAskSubmit,
      });

      assert.isOk(
        within(getByTestId("gpt-ask-call_archive-button-approve")).getByText("Archive 12 chats")
      );
      await press(getByTestId("gpt-ask-call_archive-button-deny"));

      assert.deepEqual(onAskSubmit.mock.calls[0]?.[0], {
        historyId: "h5",
        response: {action: "accept", content: {confirmed: false}},
        toolCallId: "call_archive",
      });
    });

    it("summarizes an answered confirm ask from its hidden result message", () => {
      const {getByText, queryByTestId, queryByText} = renderChat({
        currentMessages: [
          userMessage,
          confirmMessage(archiveAsk({status: "answered"})),
          {
            content: "Tool result: ask_confirm",
            role: "tool-result",
            toolResult: {
              result: {action: "accept", content: {confirmed: true}},
              toolCallId: "call_archive",
              toolName: "ask_confirm",
            },
          },
          {content: "Archived 12 chats.", role: "assistant"},
        ],
      });

      assert.isOk(getByText("You confirmed: Archive 12 chats"));
      assert.isNull(queryByText("Result: ask_confirm"));
      assert.isNull(queryByTestId("gpt-ask-call_archive-button-approve"));
    });
  });

  it("summarizes an answered ask from its hidden result message", () => {
    const {getByText, queryByTestId, queryByText} = renderChat({
      currentMessages: [
        userMessage,
        askMessage(planAsk({status: "answered"})),
        askResultMessage({action: "accept", content: {selected: ["starter"]}}),
        {content: "Starter it is.", role: "assistant"},
      ],
    });

    assert.isOk(getByText("You chose: Starter"));
    assert.isNull(queryByText("Result: ask_choice"));
    assert.isNull(queryByTestId("gpt-ask-call_plan-button-option:team"));
    assert.isOk(getByText("Starter it is."));
  });

  it("still shows tool results that do not belong to an ask", () => {
    const {getByLabelText, getByText} = renderChat({
      currentMessages: [
        askMessage(planAsk({status: "answered"})),
        askResultMessage({action: "decline"}),
        {
          content: "Tool result: lookup",
          role: "tool-result",
          toolResult: {result: {ok: true}, toolCallId: "call_lookup", toolName: "lookup"},
        },
      ],
    });

    assert.isOk(getByText("You skipped this question."));
    assert.isOk(getByLabelText("Tool: lookup"));
  });

  it("summarizes each answered ask from its own result when a later ask reuses its call id", () => {
    const {getByText} = renderChat({
      currentMessages: [
        userMessage,
        askMessage(planAsk({status: "answered"})),
        askResultMessage({action: "accept", content: {selected: ["starter"]}}),
        {content: "And the next workspace?", role: "user"},
        askMessage(planAsk({status: "answered"})),
        askResultMessage({action: "accept", content: {selected: ["team"]}}),
      ],
    });

    assert.isOk(getByText("You chose: Starter"));
    assert.isOk(getByText("You chose: Team"));
  });

  it("pairs a later tool's result with its call when the tool reuses an answered ask's call id", () => {
    const {getByLabelText, queryByText} = renderChat({
      currentMessages: [
        askMessage(planAsk({status: "answered"})),
        askResultMessage({action: "decline"}),
        {
          content: "Tool call: todoStats",
          role: "tool-call",
          toolCall: {args: {}, toolCallId: "call_plan", toolName: "todoStats"},
        },
        {
          content: "Tool result: todoStats",
          role: "tool-result",
          toolResult: {result: {count: 2}, toolCallId: "call_plan", toolName: "todoStats"},
        },
      ],
    });

    assert.isOk(getByLabelText("Tool: todoStats"));
    assert.isNull(queryByText("Running todoStats"));
  });

  it("shows the errors for the matching ask inline", () => {
    const {getByText} = renderChat({
      askErrors: {
        call_other: [
          {code: "SELECTION_COUNT", fix: "", message: "Not this ask's error.", path: "content"},
        ],
        call_plan: [
          {
            code: "OPTION_NOT_OFFERED",
            fix: "Use the id of one of the ask's options.",
            message: '"gold" is not one of the offered options.',
            path: "content.selected[0]",
          },
        ],
      },
      currentMessages: [askMessage(planAsk())],
      onAskSubmit: async () => {},
    });

    assert.isOk(getByText('"gold" is not one of the offered options.'));
  });

  describe("when the host switches to another conversation", () => {
    const regionAsk = (toolCallId: string): ChatAsk => ({
      input: {
        options: [
          {description: "Oregon", id: "west", label: "West"},
          {id: "central", label: "Central"},
          {id: "east", label: "East"},
          {id: "europe", label: "Europe"},
          {id: "asia", label: "Asia"},
        ],
        prompt: "Where should the data live?",
        select: "one",
      },
      kind: "choice",
      status: "pending",
      toolCallId,
    });

    const chatWith = ({
      historyId,
      onAskSubmit,
      toolCallId,
    }: {
      historyId: string;
      onAskSubmit: GPTChatProps["onAskSubmit"];
      toolCallId: string;
    }): React.ReactElement => (
      <GPTChat
        currentHistoryId={historyId}
        currentMessages={[userMessage, askMessage(regionAsk(toolCallId))]}
        histories={histories}
        onAskSubmit={onAskSubmit}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={() => {}}
      />
    );

    const isDisabled = (element: {props: {accessibilityState?: {disabled?: boolean}}}): boolean =>
      element.props.accessibilityState?.disabled === true;

    it("does not carry the option chosen in one chat into the other chat's ask", async () => {
      const onAskSubmit = mock(async (_submission: AskSubmission) => {});
      const {getByLabelText, getByTestId, rerender} = renderWithTheme(
        chatWith({historyId: "h1", onAskSubmit, toolCallId: "call_first"})
      );
      await press(getByLabelText("West — Oregon"));
      assert.isFalse(isDisabled(getByTestId("gpt-ask-call_first-submit")));

      rerender(chatWith({historyId: "h2", onAskSubmit, toolCallId: "call_second"}));

      assert.isTrue(isDisabled(getByTestId("gpt-ask-call_second-submit")));
    });

    it("does not show one chat's answer still loading on the other chat's ask", async () => {
      const onAskSubmit = mock((_submission: AskSubmission) => new Promise<void>(() => {}));
      const {getByLabelText, getByTestId, rerender} = renderWithTheme(
        chatWith({historyId: "h1", onAskSubmit, toolCallId: "call_first"})
      );
      await press(getByLabelText("West — Oregon"));
      await act(async () => {
        fireEvent.press(getByTestId("gpt-ask-call_first-submit"));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.lengthOf(onAskSubmit.mock.calls, 1);

      rerender(chatWith({historyId: "h2", onAskSubmit, toolCallId: "call_second"}));

      const spinners = findAllByHostType(
        getByTestId("gpt-ask-call_second-submit"),
        "ActivityIndicator"
      );
      assert.lengthOf(spinners, 0);
      assert.isFalse(isDisabled(getByTestId("gpt-ask-call_second-button-skip")));
    });
  });

  it("moves screen reader focus to a pending ask's question, an accessible header, when it appears", () => {
    setAccessibilityFocus.mockClear();
    const scrollable = {scrollTo: (): void => {}, scrollToEnd: (): void => {}};
    const {rerender} = render(
      <GPTChat
        currentMessages={[userMessage]}
        histories={histories}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={() => {}}
      />,
      {
        createNodeMock: (element) =>
          elementProps<TextProps>(element).accessibilityRole === "header" &&
          elementProps<TextProps>(element).children === PLAN_INPUT.prompt
            ? 42
            : scrollable,
        wrapper: ThemeProvider,
      }
    );
    assert.lengthOf(setAccessibilityFocus.mock.calls, 0);

    rerender(
      <GPTChat
        currentMessages={[userMessage, askMessage(planAsk())]}
        histories={histories}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={() => {}}
      />
    );

    assert.deepEqual(setAccessibilityFocus.mock.calls, [[42]]);
  });

  it("focuses a pending ask's group on web without scrolling the page", () => {
    Platform.OS = "web";
    const focus = mock((_options: {preventScroll: boolean}) => {});
    const node = {
      addEventListener: (): void => {},
      focus,
      removeEventListener: (): void => {},
      scrollTo: (): void => {},
      scrollToEnd: (): void => {},
    };
    const {getByLabelText} = render(
      <GPTChat
        currentMessages={[userMessage, askMessage(planAsk())]}
        histories={histories}
        onCreateHistory={() => {}}
        onDeleteHistory={() => {}}
        onSelectHistory={() => {}}
        onSubmit={() => {}}
      />,
      {createNodeMock: () => node, wrapper: ThemeProvider}
    );

    assert.isOk(getByLabelText("Choose a plan"));
    assert.deepEqual(focus.mock.calls, [[{preventScroll: true}]]);
  });

  it("leaves assistant markdown in place when uiBlocks is off", async () => {
    const {queryByTestId, toJSON} = renderChat({
      currentMessages: [{content: BLOCKS_REPLY, id: "m1", role: "assistant" as const}],
    });
    assert.isNull(queryByTestId("gpt-blocks-m1"));
    await waitFor(() => {
      assert.include(JSON.stringify(toJSON()), "Quarter heading");
    });
  });

  it("sends a reply and reports open from a block document", async () => {
    const onSubmit = mock(() => {});
    const onBlockAction = mock(() => {});
    const {getByText} = renderChat({
      currentMessages: [{content: BLOCKS_REPLY, id: "m1", role: "assistant" as const}],
      onBlockAction,
      onSubmit,
      uiBlocks: true,
    });
    assert.isOk(getByText("Quarter heading"));
    await pressControl(getByText("Ask again"));
    await pressControl(getByText("Open"));
    assert.deepEqual(onSubmit.mock.calls[0], ["Show the weekly numbers"]);
    assert.deepEqual(onBlockAction.mock.calls[0], [
      {
        action: {kind: "open", route: "/reports"},
        blockId: "row",
        elementId: "open_btn",
        messageId: "m1",
      },
    ]);
  });

  it("shows a callback as loading, then replaces that block", async () => {
    let finish: (result: {
      blocks: {blocks: {status: "info"; text: string; type: "badge"}[]; v: 1};
      replace: "block";
    }) => void = () => {};
    const onBlockCallback = mock(
      () =>
        new Promise<{
          blocks: {blocks: {status: "info"; text: string; type: "badge"}[]; v: 1};
          replace: "block";
        }>((resolve) => {
          finish = resolve;
        })
    );
    const {getByTestId, getByText, queryByText} = renderChat({
      currentMessages: [{content: BLOCKS_REPLY, id: "m1", role: "assistant" as const}],
      hostActions: ["export_csv"],
      onBlockCallback,
      uiBlocks: true,
    });
    await pressControl(getByText("Export"));
    await waitFor(() => {
      assert.equal(getByTestId("blocks-1-run_btn").props.accessibilityState.disabled, true);
    });
    assert.deepEqual(onBlockCallback.mock.calls[0], [
      {
        action: {kind: "callback", name: "export_csv"},
        blockId: "row",
        elementId: "run_btn",
        messageId: "m1",
      },
    ]);
    await act(async () => {
      finish({
        blocks: {blocks: [{status: "info", text: "Exporting", type: "badge"}], v: 1},
        replace: "block",
      });
    });
    await waitFor(() => {
      assert.isOk(getByText("Exporting"));
    });
    assert.isNull(queryByText("Export"));
  });

  it("appends an assistant message when a callback returns text", async () => {
    const onBlockCallback = mock(async () => ({text: "Export started"}));
    const {getByText} = renderChat({
      currentMessages: [{content: BLOCKS_REPLY, id: "m1", role: "assistant" as const}],
      hostActions: ["export_csv"],
      onBlockCallback,
      uiBlocks: true,
    });
    await pressControl(getByText("Export"));
    await waitFor(() => {
      assert.isOk(getByText("Export started"));
    });
  });

  it("shows callback text when the source message has no id", async () => {
    const onBlockCallback = mock(async () => ({text: "Export started"}));
    const {getByText} = renderChat({
      currentMessages: [{content: BLOCKS_REPLY, role: "assistant"}],
      hostActions: ["export_csv"],
      onBlockCallback,
      uiBlocks: true,
    });
    await pressControl(getByText("Export"));
    await waitFor(() => {
      assert.isOk(getByText("Export started"));
    });
  });

  it("keeps callback text after the message that started it", async () => {
    const onBlockCallback = mock(async () => ({text: "Export started"}));
    const {getByText, toJSON} = renderChat({
      currentMessages: [
        {content: BLOCKS_REPLY, id: "m1", role: "assistant"},
        {content: "Next question", id: "m2", role: "user"},
      ],
      hostActions: ["export_csv"],
      onBlockCallback,
      uiBlocks: true,
    });
    await pressControl(getByText("Export"));
    await waitFor(() => {
      const tree = JSON.stringify(toJSON());
      const statusAt = tree.indexOf("Export started");
      const nextAt = tree.indexOf("Next question");
      assert.isAtLeast(statusAt, 0);
      assert.isBelow(statusAt, nextAt);
    });
  });

  it("drops a callback result after the history changes", async () => {
    let finish: (result: {text: string}) => void = () => {};
    const onBlockCallback = mock(
      () =>
        new Promise<{text: string}>((resolve) => {
          finish = resolve;
        })
    );
    const props = {
      currentMessages: [{content: BLOCKS_REPLY, id: "m1", role: "assistant" as const}],
      histories,
      hostActions: ["export_csv"],
      onBlockCallback,
      onCreateHistory: () => {},
      onDeleteHistory: () => {},
      onSelectHistory: () => {},
      onSubmit: () => {},
      uiBlocks: true,
    };
    const {getByText, queryByText, rerender} = renderWithTheme(
      <GPTChat {...props} currentHistoryId="h1" />
    );
    await pressControl(getByText("Export"));
    rerender(<GPTChat {...props} currentHistoryId="h2" />);
    await act(async () => {
      finish({text: "Export started"});
    });
    assert.isNull(queryByText("Export started"));
  });

  it("does not flash a nested layout error when an ask follows the live reply", async () => {
    const nested = `v: 1
blocks:
  - type: heading
    text: Plans
  - type: text
    markdown: Compare the options.
  - type: columns
    children:
      - type: card
        title: Team
        children:
          - type: text
            markdown: Twenty dollars
      - type: text
        markdown: Starter is free.
  - type: text
    markdown: Still writing
`;
    const depthError =
      "blocks[2].children[0]: A columns or card block is nested inside another columns or card block.";
    const ask: GPTChatMessage = {
      ask: {
        input: {options: [{id: "team", label: "Team"}], prompt: "Which plan?", select: "one"},
        kind: "choice",
        status: "pending",
        toolCallId: "call_plan",
      },
      content: "Tool call: ask_choice",
      role: "tool-call",
      toolCall: {
        args: {prompt: "Which plan?"},
        toolCallId: "call_plan",
        toolName: "ask_choice",
      },
    };
    const streaming = renderChat({
      currentMessages: [{content: nested, id: "m1", role: "assistant"}, ask],
      isStreaming: true,
      uiBlocks: true,
    });
    assert.isNull(streaming.queryByText(depthError));
    assert.isOk(streaming.getByTestId("gpt-blocks-pending"));

    const finished = renderChat({
      currentMessages: [{content: nested, id: "m1", role: "assistant"}, ask],
      uiBlocks: true,
    });
    assert.isOk(finished.getByText(depthError));
  });

  it("renders finished blocks and a spinner while a document is streaming", async () => {
    const {getByTestId, getByText, queryByTestId, queryByText, UNSAFE_getAllByType} = renderChat({
      currentMessages: [{content: BLOCKS_STREAMING, id: "m1", role: "assistant"}],
      isStreaming: true,
      uiBlocks: true,
    });
    assert.isOk(getByText("Done heading"));
    assert.isNull(queryByText("Still typ"));
    assert.isOk(getByTestId("gpt-blocks-pending"));
    assert.isNull(queryByTestId("gpt-streaming-indicator"));
    await waitFor(() => {
      assert.isAtLeast(UNSAFE_getAllByType(ActivityIndicator).length, 1);
    });
  });

  it("hides copy and rating controls under a reply until it finishes", () => {
    const messages: GPTChatMessage[] = [
      {content: "Hi", role: "user"},
      {content: "Writing slowly: one,", id: "m1", role: "assistant"},
    ];
    for (const uiBlocks of [false, true]) {
      const streaming = renderChat({
        currentMessages: messages,
        isStreaming: true,
        onRateFeedback: () => {},
        uiBlocks,
      });
      assert.isNull(streaming.queryByTestId("gpt-message-actions-1"), `uiBlocks=${uiBlocks}`);
      assert.isNull(streaming.queryByTestId("gpt-copy-msg-1"));
      assert.isNull(streaming.queryByTestId("gpt-rate-up-1"));
      streaming.unmount();

      const finished = renderChat({
        currentMessages: messages,
        onRateFeedback: () => {},
        uiBlocks,
      });
      assert.isOk(finished.getByTestId("gpt-copy-msg-1"));
      assert.isOk(finished.getByTestId("gpt-rate-up-1"));
      assert.isOk(finished.getByTestId("gpt-rate-down-1"));
      finished.unmount();
    }
  });

  it("keeps the controls of earlier replies while a later reply streams", () => {
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [
        {content: "Hi", role: "user"},
        {content: "Hello", role: "assistant"},
        {content: "More", role: "user"},
        {content: "Writing", role: "assistant"},
      ],
      isStreaming: true,
      onRateFeedback: () => {},
    });
    assert.isOk(getByTestId("gpt-rate-up-1"));
    assert.isNull(queryByTestId("gpt-rate-up-3"));
  });

  it("keeps the last saved reply's controls while a prompt prepares and no reply streams yet", () => {
    for (const uiBlocks of [false, true]) {
      const {getByTestId, unmount} = renderChat({
        currentMessages: [
          {content: "Hi", role: "user"},
          {content: "Hello", id: "m1", role: "assistant"},
        ],
        isReplyStreaming: false,
        isStreaming: true,
        onRateFeedback: () => {},
        uiBlocks,
      });
      assert.isOk(getByTestId("gpt-copy-msg-1"), `uiBlocks=${uiBlocks}`);
      assert.isOk(getByTestId("gpt-rate-up-1"), `uiBlocks=${uiBlocks}`);
      unmount();
    }
  });

  it("keeps the controls of the reply before an answered ask while the next reply starts", () => {
    const answeredAsk: GPTChatMessage = {
      ask: {
        input: {options: [{id: "pro", label: "Pro"}], prompt: "Which plan?", select: "one"},
        kind: "choice",
        response: {action: "accept", content: {selected: "pro"}},
        status: "answered",
        toolCallId: "call_plan",
      },
      content: "Tool call: ask_choice",
      role: "tool-call",
      toolCall: {args: {prompt: "Which plan?"}, toolCallId: "call_plan", toolName: "ask_choice"},
    };
    const askResult: GPTChatMessage = {
      content: "Tool result: ask_choice",
      role: "tool-result",
      toolResult: {
        result: {action: "accept", content: {selected: "pro"}},
        toolCallId: "call_plan",
        toolName: "ask_choice",
      },
    };
    for (const uiBlocks of [false, true]) {
      const {getByTestId, unmount} = renderChat({
        currentMessages: [
          {content: "Hi", role: "user"},
          {content: "Pick a plan", id: "m1", role: "assistant"},
          answeredAsk,
          askResult,
        ],
        isStreaming: true,
        onRateFeedback: () => {},
        uiBlocks,
      });
      // The reply before the answered ask is saved; only the next reply is live.
      assert.isOk(getByTestId("gpt-copy-msg-1"), `uiBlocks=${uiBlocks}`);
      assert.isOk(getByTestId("gpt-rate-up-1"), `uiBlocks=${uiBlocks}`);
      unmount();
    }
  });

  it("hides the controls of a live reply that ordinary tool rows follow, and keeps an earlier reply's", () => {
    for (const uiBlocks of [false, true]) {
      const {getByTestId, queryByTestId, unmount} = renderChat({
        currentMessages: [
          {content: "Hi", role: "user"},
          {content: "Hello", id: "m1", role: "assistant"},
          {content: "Count them", role: "user"},
          {content: "Checking", id: "m3", role: "assistant"},
          {
            content: "Tool call: todoStats",
            role: "tool-call",
            toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"},
          },
          {
            content: "Tool result: todoStats",
            role: "tool-result",
            toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "todoStats"},
          },
        ],
        isStreaming: true,
        onRateFeedback: () => {},
        uiBlocks,
      });
      assert.isOk(getByTestId("gpt-rate-up-1"), `uiBlocks=${uiBlocks}`);
      assert.isNull(queryByTestId("gpt-copy-msg-3"), `uiBlocks=${uiBlocks}`);
      assert.isNull(queryByTestId("gpt-rate-up-3"), `uiBlocks=${uiBlocks}`);
      unmount();
    }
  });

  it("hides the controls of a live reply whose tool reuses the call id of an earlier answered ask", () => {
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [
        {content: "Hi", role: "user"},
        {content: "Pick a plan", id: "m1", role: "assistant"},
        {
          ask: {
            input: {options: [{id: "pro", label: "Pro"}], prompt: "Which plan?", select: "one"},
            kind: "choice",
            response: {action: "accept", content: {selected: "pro"}},
            status: "answered",
            toolCallId: "call_x",
          },
          content: "Tool call: ask_choice",
          role: "tool-call",
          toolCall: {args: {prompt: "Which plan?"}, toolCallId: "call_x", toolName: "ask_choice"},
        },
        {
          content: "Tool result: ask_choice",
          role: "tool-result",
          toolResult: {result: {action: "accept"}, toolCallId: "call_x", toolName: "ask_choice"},
        },
        {content: "Count them", role: "user"},
        {content: "Checking.", id: "m5", role: "assistant"},
        {
          content: "Tool call: todoStats",
          role: "tool-call",
          toolCall: {args: {}, toolCallId: "call_x", toolName: "todoStats"},
        },
        {
          content: "Tool result: todoStats",
          role: "tool-result",
          toolResult: {result: {count: 2}, toolCallId: "call_x", toolName: "todoStats"},
        },
        {content: "You have 2.", id: "m8", role: "assistant"},
      ],
      isStreaming: true,
      onRateFeedback: () => {},
    });
    assert.isOk(getByTestId("gpt-copy-msg-1"));
    assert.isNull(queryByTestId("gpt-copy-msg-5"));
    assert.isNull(queryByTestId("gpt-rate-up-5"));
  });

  it("hides the controls of every part of a live reply split by a tool", () => {
    const {queryByTestId} = renderChat({
      currentMessages: [
        {content: "Count them", role: "user"},
        {content: "Checking.", id: "m1", role: "assistant"},
        {
          content: "Tool call: todoStats",
          role: "tool-call",
          toolCall: {args: {}, toolCallId: "c1", toolName: "todoStats"},
        },
        {
          content: "Tool result: todoStats",
          role: "tool-result",
          toolResult: {result: {count: 2}, toolCallId: "c1", toolName: "todoStats"},
        },
        {content: "You have 2.", id: "m4", role: "assistant"},
      ],
      isStreaming: true,
      onRateFeedback: () => {},
    });
    assert.isNull(queryByTestId("gpt-copy-msg-1"));
    assert.isNull(queryByTestId("gpt-rate-up-1"));
    assert.isNull(queryByTestId("gpt-copy-msg-4"));
  });

  it("shows a plain-text reply as it streams, not a spinner, with or without uiBlocks", async () => {
    for (const uiBlocks of [true, false]) {
      const {findByText, queryByTestId, unmount} = renderChat({
        currentMessages: [
          {content: "Hi", role: "user"},
          {content: "Thinking", id: "m1", role: "assistant"},
        ],
        isStreaming: true,
        uiBlocks,
      });
      assert.isOk(await findByText("Thinking"), `uiBlocks=${uiBlocks}`);
      assert.isNull(queryByTestId("gpt-blocks-pending"), `uiBlocks=${uiBlocks}`);
      unmount();
    }
  });

  it("waits with a spinner while a reply could still become a block document", () => {
    for (const content of ["v", "v: 1\nbl", "``", "```yaml\nv: 1"]) {
      const {getByTestId, unmount} = renderChat({
        currentMessages: [
          {content: "Hi", role: "user"},
          {content, id: "m1", role: "assistant"},
        ],
        isStreaming: true,
        uiBlocks: true,
      });
      assert.isOk(getByTestId("gpt-blocks-pending"), content);
      unmount();
    }
  });

  it("keeps a finished reply intact while the next turn is still sending", () => {
    const finished = `v: 1
blocks:
  - type: html
    html: "<p>Invoice</p>"
`;
    const {getByText, queryByText} = renderChat({
      currentMessages: [
        {content: finished, id: "m1", role: "assistant"},
        {content: "Send another", id: "m2", role: "user"},
      ],
      isStreaming: true,
      uiBlocks: true,
    });
    assert.isOk(getByText("HTML preview is turned off."));
    assert.isNull(queryByText("The preview appears when this reply finishes."));
  });
});

describe("GPTChat rating comments and copy signal", () => {
  // The clipboard mock is shared through the preload; leave it clean for later suites.
  afterEach(() => {
    mockedSetStringAsync.mockClear();
    mockedSetStringAsync.mockImplementation(async () => undefined);
  });

  const ratedDown: GPTChatMessage[] = [
    {content: "It is Monday", rating: "down", role: "assistant"},
  ];

  it("shows the comment field for a message rated down and sends the comment with its index", async () => {
    const onRateComment = mock((_index: number, _comment: string) => {});
    const {getByTestId} = renderChat({
      currentMessages: ratedDown,
      onRateComment,
      onRateFeedback: () => {},
    });

    fireEvent.changeText(getByTestId("gpt-rating-comment-0-input"), "Wrong date");
    await press(getByTestId("gpt-rating-comment-0-send"));

    assert.deepEqual(onRateComment.mock.calls, [[0, "Wrong date"]]);
  });

  it("shows the comment field for a message rated up", () => {
    const {getByTestId} = renderChat({
      currentMessages: [{content: "Nice", rating: "up", role: "assistant"}],
      onRateComment: () => {},
      onRateFeedback: () => {},
    });

    assert.isOk(getByTestId("gpt-rating-comment-0-input"));
  });

  it("keeps the existing rating buttons next to the comment field", () => {
    const {getByTestId} = renderChat({
      currentMessages: ratedDown,
      onRateComment: () => {},
      onRateFeedback: () => {},
    });

    assert.isOk(getByTestId("gpt-rate-up-0"));
    assert.isOk(getByTestId("gpt-rate-down-0"));
  });

  it("shows no comment field on an unrated message", () => {
    const {queryByTestId} = renderChat({
      currentMessages: [{content: "Unrated", role: "assistant"}],
      onRateComment: () => {},
      onRateFeedback: () => {},
    });

    assert.isNull(queryByTestId("gpt-rating-comment-0-input"));
  });

  it("shows the sent state when the message already has a rating comment", () => {
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [
        {content: "It is Monday", rating: "down", ratingComment: "Wrong date", role: "assistant"},
      ],
      onRateComment: () => {},
      onRateFeedback: () => {},
    });

    assert.isOk(getByTestId("gpt-rating-comment-0-sent"));
    assert.isNull(queryByTestId("gpt-rating-comment-0-input"));
  });

  it("shows no comment field without onRateComment", () => {
    const {queryByTestId} = renderChat({currentMessages: ratedDown, onRateFeedback: () => {}});

    assert.isNull(queryByTestId("gpt-rating-comment-0-input"));
  });

  it("does not send an empty comment", async () => {
    const onRateComment = mock((_index: number, _comment: string) => {});
    const {getByTestId} = renderChat({
      currentMessages: ratedDown,
      onRateComment,
      onRateFeedback: () => {},
    });

    fireEvent.changeText(getByTestId("gpt-rating-comment-0-input"), "   ");
    await press(getByTestId("gpt-rating-comment-0-send"));

    assert.equal(onRateComment.mock.calls.length, 0);
  });

  it("uses the stored prompt index when a hidden ask result row precedes the rated message", async () => {
    const onRateComment = mock((_index: number, _comment: string) => {});
    const messages: GPTChatMessage[] = [
      {
        content: "Tool result: ask_choice",
        role: "tool-result",
        toolResult: {result: {ok: true}, toolCallId: "c1", toolName: "ask_choice"},
      },
      {content: "Answer", rating: "down", role: "assistant"},
    ];
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: messages,
      onRateComment,
      onRateFeedback: () => {},
    });

    assert.isNull(queryByTestId("gpt-rating-comment-0-input"));
    fireEvent.changeText(getByTestId("gpt-rating-comment-1-input"), "Off");
    await press(getByTestId("gpt-rating-comment-1-send"));

    assert.deepEqual(onRateComment.mock.calls, [[1, "Off"]]);
  });

  it("calls onMessageSignal with copied once after Copy message succeeds", async () => {
    mockedSetStringAsync.mockClear();
    const onMessageSignal = mock((_index: number, _signal: "copied") => {});
    const {getByTestId} = renderChat({
      currentMessages: [{content: "Copy me", role: "assistant"}],
      onMessageSignal,
    });

    await press(getByTestId("gpt-copy-msg-0"));

    assert.deepEqual(mockedSetStringAsync.mock.calls, [["Copy me"]]);
    assert.deepEqual(onMessageSignal.mock.calls, [[0, "copied"]]);
  });

  it("does not call onMessageSignal when the clipboard write fails", async () => {
    mockedSetStringAsync.mockClear();
    mockedSetStringAsync.mockImplementationOnce(async () => {
      throw new Error("clipboard denied");
    });
    const onMessageSignal = mock((_index: number, _signal: "copied") => {});
    const {getByTestId} = renderChat({
      currentMessages: [{content: "Copy me", role: "assistant"}],
      onMessageSignal,
    });

    try {
      await press(getByTestId("gpt-copy-msg-0"));
    } catch (error) {
      // The failed copy may surface its rejection; only the signal matters here.
      assert.instanceOf(error, Error);
    }
    assert.equal(onMessageSignal.mock.calls.length, 0);

    // A later successful copy still signals, so the failure did not just disable the prop.
    await press(getByTestId("gpt-copy-msg-0"));
    assert.deepEqual(onMessageSignal.mock.calls, [[0, "copied"]]);
  });

  it("copies without onMessageSignal and shows no comment field", async () => {
    mockedSetStringAsync.mockClear();
    const {getByTestId, queryByTestId} = renderChat({
      currentMessages: [{content: "Copy me", role: "assistant"}],
    });

    await press(getByTestId("gpt-copy-msg-0"));

    assert.deepEqual(mockedSetStringAsync.mock.calls, [["Copy me"]]);
    assert.isNull(queryByTestId("gpt-rating-comment-0-input"));
  });
});

describe("GPTChat message queue", () => {
  const PLAN_ASK: ChatAsk = {
    input: {
      options: [
        {id: "starter", label: "Starter"},
        {id: "team", label: "Team"},
      ],
      prompt: "Which plan should I set up?",
      select: "one",
    },
    kind: "choice",
    status: "pending",
    toolCallId: "call_plan",
  };

  const askCall = (ask: ChatAsk): GPTChatMessage => ({
    ask,
    content: "Tool call: ask_choice",
    role: "tool-call",
    toolCall: {args: {...ask.input}, toolCallId: ask.toolCallId, toolName: "ask_choice"},
  });

  const user: GPTChatMessage = {content: "Set up my workspace", role: "user"};
  const pendingAsk = [user, askCall(PLAN_ASK)];
  const answeredAsk = [user, askCall({...PLAN_ASK, status: "answered"})];

  const chat = (overrides: Partial<GPTChatProps> = {}): React.ReactElement => (
    <GPTChat
      currentHistoryId="h1"
      currentMessages={[]}
      histories={histories}
      onCreateHistory={() => {}}
      onDeleteHistory={() => {}}
      onSelectHistory={() => {}}
      onSubmit={() => {}}
      {...overrides}
    />
  );

  type Utils = ReturnType<typeof renderWithTheme>;

  // Types the text and presses submit; the handler identity changes with the input, so each press is a fresh click.
  const send = async (utils: Utils, text: string): Promise<void> => {
    fireEvent.changeText(utils.getByTestId("gpt-input"), text);
    await press(utils.getByTestId("gpt-submit"));
  };

  const itemText = (utils: Utils, index: number): string =>
    JSON.stringify(utils.getByTestId(`gpt-queue-item-${index}`).props.children);

  it("labels the submit button Queue while streaming and Send otherwise", () => {
    const streaming = renderWithTheme(chat({isStreaming: true}));
    assert.isOk(within(streaming.getByTestId("gpt-submit")).getByText("Queue"));
    const idle = renderWithTheme(chat());
    assert.isOk(within(idle.getByTestId("gpt-submit")).getByText("Send"));
  });

  it("queues messages in order while streaming without calling onSubmit", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSubmit}));

    await send(utils, "a");
    await send(utils, "b");

    assert.include(itemText(utils, 0), "a");
    assert.include(itemText(utils, 1), "b");
    assert.isOk(utils.getByTestId("gpt-queue"));
    assert.isOk(utils.getByTestId("gpt-queue-remove-0"));
    assert.isOk(utils.getByTestId("gpt-queue-remove-1"));
    assert.equal(onSubmit.mock.calls.length, 0);
  });

  it("trims queued text and clears the input", async () => {
    const utils = renderWithTheme(chat({isStreaming: true}));

    await send(utils, "  padded  ");

    assert.equal(utils.getByTestId("gpt-input").props.value, "");
    assert.include(itemText(utils, 0), "padded");
    assert.notInclude(itemText(utils, 0), "  padded");
  });

  it("queues nothing for whitespace-only input while streaming", async () => {
    const utils = renderWithTheme(chat({isStreaming: true}));

    await send(utils, "   ");

    assert.isNull(utils.queryByTestId("gpt-queue"));
    assert.isNull(utils.queryByTestId("gpt-queue-item-0"));
  });

  it("renders no queue when nothing is queued", () => {
    const utils = renderWithTheme(chat({isStreaming: true}));

    assert.isNull(utils.queryByTestId("gpt-queue"));
  });

  it("queues a block reply action pressed during a reply", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(
      chat({
        currentMessages: [
          {content: BLOCKS_REPLY, id: "m1", role: "assistant"},
          {content: "Next", id: "m2", role: "user"},
        ],
        isStreaming: true,
        onSubmit,
        uiBlocks: true,
      })
    );

    await pressControl(utils.getByText("Ask again"));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.include(itemText(utils, 0), "Show the weekly numbers");
  });

  it("sends the queue as one combined prompt when the reply ends", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSubmit}));
    await send(utils, "a");
    await send(utils, "b");

    utils.rerender(chat({isStreaming: false, onSubmit}));

    assert.deepEqual(onSubmit.mock.calls, [["a\n\nb"]]);
    assert.isNull(utils.queryByTestId("gpt-queue"));
  });

  it("drops a removed item from the flush", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSubmit}));
    await send(utils, "a");
    await send(utils, "b");

    await press(utils.getByTestId("gpt-queue-remove-0"));
    utils.rerender(chat({isStreaming: false, onSubmit}));

    assert.deepEqual(onSubmit.mock.calls, [["b"]]);
  });

  it("sends nothing when the reply ends with an empty queue", () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSubmit}));

    utils.rerender(chat({isStreaming: false, onSubmit}));

    assert.equal(onSubmit.mock.calls.length, 0);
  });

  it("holds the queue when the reply ends on an unanswered ask, then Send combines it with the input", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({currentMessages: pendingAsk, isStreaming: true, onSubmit}));
    await send(utils, "a");

    utils.rerender(chat({currentMessages: pendingAsk, isStreaming: false, onSubmit}));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.isOk(utils.getByTestId("gpt-queue-held"));
    assert.isOk(utils.getByTestId("gpt-queue-item-0"));

    await send(utils, "c");

    assert.deepEqual(onSubmit.mock.calls, [["a\n\nc"]]);
  });

  it("holds the queue when the host reports the last turn failed", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSubmit}));
    await send(utils, "a");

    utils.rerender(chat({isStreaming: false, lastTurnFailed: true, onSubmit}));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.isOk(utils.getByTestId("gpt-queue-held"));
    assert.isOk(utils.getByTestId("gpt-queue-item-0"));
  });

  it("keeps the hold after the ask is answered and the next turn ends", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({currentMessages: pendingAsk, isStreaming: true, onSubmit}));
    await send(utils, "a");
    utils.rerender(chat({currentMessages: pendingAsk, isStreaming: false, onSubmit}));

    utils.rerender(chat({currentMessages: answeredAsk, isStreaming: true, onSubmit}));
    utils.rerender(chat({currentMessages: answeredAsk, isStreaming: false, onSubmit}));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.isOk(utils.getByTestId("gpt-queue-held"));
    assert.isOk(utils.getByTestId("gpt-queue-item-0"));
  });

  it("drops the hold when every held item is removed, so the next reply flushes", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({currentMessages: pendingAsk, isStreaming: true, onSubmit}));
    await send(utils, "a");
    utils.rerender(chat({currentMessages: pendingAsk, isStreaming: false, onSubmit}));
    assert.isOk(utils.getByTestId("gpt-queue-held"));

    await press(utils.getByTestId("gpt-queue-remove-0"));
    assert.isNull(utils.queryByTestId("gpt-queue-held"));

    utils.rerender(chat({currentMessages: answeredAsk, isStreaming: true, onSubmit}));
    await send(utils, "b");
    utils.rerender(chat({currentMessages: answeredAsk, isStreaming: false, onSubmit}));

    assert.deepEqual(onSubmit.mock.calls, [["b"]]);
  });

  it("queues with Enter on web while streaming", async () => {
    const originalOS = Platform.OS;
    Platform.OS = "web";
    try {
      const onSubmit = mock((_prompt: string) => {});
      let keydown: ((event: Event) => void) | undefined;
      const element = {
        addEventListener: (_type: string, handler: (event: Event) => void): void => {
          keydown = handler;
        },
        removeEventListener: (): void => {},
      };
      const utils = renderWithTheme(chat({isStreaming: true, onSubmit}));
      const input = utils.getByTestId("gpt-input");
      await act(async () => {
        input.props.ref?.(element);
      });
      fireEvent.changeText(utils.getByTestId("gpt-input"), "from enter");
      assert.isOk(keydown, "keydown handler attached");
      await act(async () => {
        keydown?.({key: "Enter", preventDefault: () => {}, shiftKey: false} as unknown as Event);
      });

      assert.equal(onSubmit.mock.calls.length, 0);
      assert.include(itemText(utils, 0), "from enter");
    } finally {
      Platform.OS = originalOS;
    }
  });

  it("sends immediately with the Send label when idle and nothing is queued", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({onSubmit}));

    assert.isOk(within(utils.getByTestId("gpt-submit")).getByText("Send"));
    await send(utils, "Hello");

    assert.deepEqual(onSubmit.mock.calls, [["Hello"]]);
    assert.isNull(utils.queryByTestId("gpt-queue"));
  });

  it("clears the queue without sending when the conversation changes", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({currentHistoryId: "h1", isStreaming: true, onSubmit}));
    await send(utils, "a");
    assert.isOk(utils.getByTestId("gpt-queue"));

    utils.rerender(chat({currentHistoryId: "h2", isStreaming: true, onSubmit}));
    assert.isNull(utils.queryByTestId("gpt-queue"));
    utils.rerender(chat({currentHistoryId: "h2", isStreaming: false, onSubmit}));

    assert.equal(onSubmit.mock.calls.length, 0);
  });

  it("keeps the queue when a new chat gets its first id", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({currentHistoryId: undefined, isStreaming: true, onSubmit}));
    await send(utils, "a");

    utils.rerender(chat({currentHistoryId: "h-new", isStreaming: true, onSubmit}));
    assert.isOk(utils.getByTestId("gpt-queue-item-0"));
    utils.rerender(chat({currentHistoryId: "h-new", isStreaming: false, onSubmit}));

    assert.deepEqual(onSubmit.mock.calls, [["a"]]);
  });

  it("keeps the queue when the first id of a new chat is already in the sidebar from sync", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(
      chat({currentHistoryId: undefined, isStreaming: false, onSubmit})
    );
    await send(utils, "first");
    utils.rerender(chat({currentHistoryId: undefined, isStreaming: true, onSubmit}));
    await send(utils, "queued");

    // The history reached the sidebar (h1 is in the default list) before the screen adopted it.
    utils.rerender(chat({currentHistoryId: "h1", isStreaming: true, onSubmit}));

    assert.isOk(utils.getByTestId("gpt-queue-item-0"));
  });

  it("drops a new chat's queue when the host's own picker opens another chat before the id lands", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(
      chat({chatSession: 1, currentHistoryId: undefined, isStreaming: false, onSubmit})
    );
    await send(utils, "first");
    utils.rerender(
      chat({chatSession: 1, currentHistoryId: undefined, isStreaming: true, onSubmit})
    );
    await send(utils, "queued");

    // The host opened h1 from its own chat picker (a mobile sheet), not GPTChat's sidebar.
    utils.rerender(chat({chatSession: 2, currentHistoryId: "h1", isStreaming: true, onSubmit}));

    assert.isNull(utils.queryByTestId("gpt-queue-item-0"));
  });

  it("drops a new chat's queue when the user picks another chat in the sidebar", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const onSelectHistory = mock((_id: string) => {});
    const props = {currentHistoryId: undefined, onSelectHistory, onSubmit};
    const utils = renderWithTheme(chat({...props, isStreaming: true}));
    await send(utils, "for the new chat");
    assert.isOk(utils.getByTestId("gpt-queue"));

    await press(utils.getByLabelText("Select chat: First chat"));

    assert.deepEqual(onSelectHistory.mock.calls, [["h1"]]);
    assert.isNull(utils.queryByTestId("gpt-queue"));
    // The host opens the chat and reconnects to it, which toggles streaming.
    utils.rerender(chat({...props, currentHistoryId: "h1", isStreaming: true}));
    utils.rerender(chat({...props, currentHistoryId: "h1", isStreaming: false}));
    assert.equal(onSubmit.mock.calls.length, 0);
  });

  it("keeps the queue when the user picks the chat that is already open", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const onSelectHistory = mock((_id: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSelectHistory, onSubmit}));
    await send(utils, "a");

    await press(utils.getByLabelText("Select chat: First chat"));

    assert.deepEqual(onSelectHistory.mock.calls, [["h1"]]);
    assert.isOk(utils.getByTestId("gpt-queue-item-0"));
  });

  it("drops a new chat's queue when the host opens a listed chat from its own picker", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(
      chat({currentHistoryId: undefined, isStreaming: true, onSubmit, showHistory: false})
    );
    await send(utils, "for the new chat");
    assert.isOk(utils.getByTestId("gpt-queue"));

    utils.rerender(chat({currentHistoryId: "h2", isStreaming: true, onSubmit, showHistory: false}));
    assert.isNull(utils.queryByTestId("gpt-queue"));
    utils.rerender(
      chat({currentHistoryId: "h2", isStreaming: false, onSubmit, showHistory: false})
    );
    assert.equal(onSubmit.mock.calls.length, 0);
  });

  it("clears the queue when New chat is pressed", async () => {
    const onSubmit = mock((_prompt: string) => {});
    const onCreateHistory = mock(() => {});
    const utils = renderWithTheme(chat({isStreaming: true, onCreateHistory, onSubmit}));
    await send(utils, "a");
    assert.isOk(utils.getByTestId("gpt-queue"));

    await press(utils.getByTestId("gpt-new-chat-button"));

    assert.equal(onCreateHistory.mock.calls.length, 1);
    assert.isNull(utils.queryByTestId("gpt-queue"));
    utils.rerender(chat({isStreaming: false, onCreateHistory, onSubmit}));
    assert.equal(onSubmit.mock.calls.length, 0);
  });
});

describe("GPTChat send now and stopped replies", () => {
  const PLAN_ASK: ChatAsk = {
    input: {
      options: [
        {id: "starter", label: "Starter"},
        {id: "team", label: "Team"},
      ],
      prompt: "Which plan should I set up?",
      select: "one",
    },
    kind: "choice",
    status: "pending",
    toolCallId: "call_plan",
  };

  const user: GPTChatMessage = {content: "Set up my workspace", role: "user"};
  const pendingAsk: GPTChatMessage[] = [
    user,
    {
      ask: PLAN_ASK,
      content: "Tool call: ask_choice",
      role: "tool-call",
      toolCall: {
        args: {...PLAN_ASK.input},
        toolCallId: PLAN_ASK.toolCallId,
        toolName: "ask_choice",
      },
    },
  ];

  const chat = (overrides: Partial<GPTChatProps> = {}): React.ReactElement => (
    <GPTChat
      currentHistoryId="h1"
      currentMessages={[]}
      histories={histories}
      onCreateHistory={() => {}}
      onDeleteHistory={() => {}}
      onSelectHistory={() => {}}
      onSubmit={() => {}}
      {...overrides}
    />
  );

  type Utils = ReturnType<typeof renderWithTheme>;

  const queue = async (utils: Utils, text: string): Promise<void> => {
    fireEvent.changeText(utils.getByTestId("gpt-input"), text);
    await press(utils.getByTestId("gpt-submit"));
  };

  const isDisabled = (element: {props: {accessibilityState?: {disabled?: boolean}}}): boolean =>
    element.props.accessibilityState?.disabled === true;

  it("sends the queue then the input as one prompt with Send now, clearing both", async () => {
    const onSendNow = mock((_prompt: string) => {});
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow, onSubmit}));
    await queue(utils, "a");
    fireEvent.changeText(utils.getByTestId("gpt-input"), "b");

    await press(utils.getByTestId("gpt-send-now"));

    assert.deepEqual(onSendNow.mock.calls, [["a\n\nb"]]);
    assert.equal(onSubmit.mock.calls.length, 0);
    assert.isNull(utils.queryByTestId("gpt-queue"));
    assert.equal(utils.getByTestId("gpt-input").props.value, "");
  });

  it("sends only the input with Send now when the queue is empty", async () => {
    const onSendNow = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow}));
    fireEvent.changeText(utils.getByTestId("gpt-input"), "just this");

    await press(utils.getByTestId("gpt-send-now"));

    assert.deepEqual(onSendNow.mock.calls, [["just this"]]);
    assert.equal(utils.getByTestId("gpt-input").props.value, "");
  });

  it("sends only the queue with Send now when the input is empty", async () => {
    const onSendNow = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow}));
    await queue(utils, "a");

    await press(utils.getByTestId("gpt-send-now"));

    assert.deepEqual(onSendNow.mock.calls, [["a"]]);
    assert.isNull(utils.queryByTestId("gpt-queue"));
  });

  it("disables Send now while streaming with an empty input and queue", () => {
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow: () => {}}));

    assert.isTrue(isDisabled(utils.getByTestId("gpt-send-now")));
  });

  it("enables Send now once the input has text", () => {
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow: () => {}}));
    fireEvent.changeText(utils.getByTestId("gpt-input"), "x");

    assert.isFalse(isDisabled(utils.getByTestId("gpt-send-now")));
  });

  it("disables Send now while a new chat streams before it has an id", () => {
    const utils = renderWithTheme(
      chat({currentHistoryId: undefined, isStreaming: true, onSendNow: () => {}})
    );
    fireEvent.changeText(utils.getByTestId("gpt-input"), "x");

    assert.isTrue(isDisabled(utils.getByTestId("gpt-send-now")));
  });

  it("puts Send now and Queue on their own row under the input below the desktop width", () => {
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow: () => {}}));
    const row = utils.getByTestId("gpt-composer-actions");

    assert.isOk(within(row).getByTestId("gpt-send-now"));
    assert.isOk(within(row).getByTestId("gpt-submit"));
  });

  it("keeps Send now and Queue beside the input at desktop width", () => {
    const setWindow = useWindowDimensions as (() => ScaledSize) & {
      mockImplementation: (impl: () => ScaledSize) => void;
    };
    setWindow.mockImplementation(() => ({fontScale: 1, height: 900, scale: 2, width: 1280}));
    try {
      const utils = renderWithTheme(chat({isStreaming: true, onSendNow: () => {}}));

      assert.isNull(utils.queryByTestId("gpt-composer-actions"));
      assert.isOk(utils.getByTestId("gpt-send-now"));
    } finally {
      setWindow.mockImplementation(() => ({fontScale: 1, height: 812, scale: 2, width: 375}));
    }
  });

  it("renders no Send now while streaming without onSendNow", () => {
    const utils = renderWithTheme(chat({isStreaming: true}));

    assert.isNull(utils.queryByTestId("gpt-send-now"));
  });

  it("renders no Send now when idle with nothing held", () => {
    const utils = renderWithTheme(chat({onSendNow: () => {}}));

    assert.isNull(utils.queryByTestId("gpt-send-now"));
  });

  it("renders no Send now for a held queue when onSendNow is missing", async () => {
    const utils = renderWithTheme(chat({currentMessages: pendingAsk, isStreaming: true}));
    await queue(utils, "a");
    utils.rerender(chat({currentMessages: pendingAsk, isStreaming: false}));

    assert.isOk(utils.getByTestId("gpt-queue-held"));
    assert.isNull(utils.queryByTestId("gpt-send-now"));
  });

  it("shows Send now for a queue held on a pending ask and sends it", async () => {
    const onSendNow = mock((_prompt: string) => {});
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(
      chat({currentMessages: pendingAsk, isStreaming: true, onSendNow, onSubmit})
    );
    await queue(utils, "a");
    utils.rerender(chat({currentMessages: pendingAsk, isStreaming: false, onSendNow, onSubmit}));
    assert.isOk(utils.getByTestId("gpt-queue-held"));

    await press(utils.getByTestId("gpt-send-now"));

    assert.deepEqual(onSendNow.mock.calls, [["a"]]);
    assert.equal(onSubmit.mock.calls.length, 0);
    assert.isNull(utils.queryByTestId("gpt-queue-held"));
  });

  it("shows Send now for a queue held after a failed turn", async () => {
    const onSendNow = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow}));
    await queue(utils, "a");
    utils.rerender(chat({isStreaming: false, lastTurnFailed: true, onSendNow}));

    await press(utils.getByTestId("gpt-send-now"));

    assert.deepEqual(onSendNow.mock.calls, [["a"]]);
  });

  it("does not submit again when the reply ends after Send now", async () => {
    const onSendNow = mock((_prompt: string) => {});
    const onSubmit = mock((_prompt: string) => {});
    const utils = renderWithTheme(chat({isStreaming: true, onSendNow, onSubmit}));
    await queue(utils, "a");
    await press(utils.getByTestId("gpt-send-now"));

    utils.rerender(chat({isStreaming: false, onSendNow, onSubmit}));

    assert.equal(onSubmit.mock.calls.length, 0);
    assert.equal(onSendNow.mock.calls.length, 1);
  });

  it("renders a Stopped caption under an interrupted assistant message", () => {
    const utils = renderWithTheme(
      chat({
        currentMessages: [
          {content: "Plan a trip", role: "user"},
          {content: "Here are three options", isInterrupted: true, role: "assistant"},
        ],
      })
    );

    const caption = utils.getByTestId("gpt-message-stopped-1");
    assert.include(JSON.stringify(caption.props.children), "Stopped");
    assert.isNull(utils.queryByTestId("gpt-message-stopped-0"));
  });

  it("renders no Stopped caption for a message that was not interrupted", () => {
    const utils = renderWithTheme(
      chat({currentMessages: [{content: "All done", role: "assistant"}]})
    );

    assert.isNull(utils.queryByTestId("gpt-message-stopped-0"));
  });
});

describe("GPTChat tool row labels and status", () => {
  const loadSkillCall = (): GPTChatMessage => ({
    content: "",
    role: "tool-call",
    toolCall: {args: {name: "house-style"}, toolCallId: "call_1", toolName: "load_skill"},
  });

  const loadSkillDone = (): GPTChatMessage[] => [
    loadSkillCall(),
    {
      content: "",
      role: "tool-result",
      toolResult: {result: {name: "house-style"}, toolCallId: "call_1", toolName: "load_skill"},
    },
  ];

  it("shows the tool name when no toolLabel is given", () => {
    const {getByLabelText, getByText} = renderChat({currentMessages: loadSkillDone()});

    assert.isOk(getByText("load_skill"));
    assert.isOk(getByLabelText("Tool: load_skill"));
  });

  it("gives each tool row the testID gpt-tool-call-{toolName}", () => {
    const {getByTestId} = renderChat({currentMessages: [loadSkillCall()]});

    assert.isOk(getByTestId("gpt-tool-call-load_skill"));
  });

  it("shows the toolLabel text and uses it as the accessibility label", () => {
    const {getByLabelText, getByText, queryByText} = renderChat({
      currentMessages: [loadSkillCall()],
      toolLabel: () => "Used skill house-style",
    });

    assert.isOk(getByText("Used skill house-style"));
    assert.isOk(getByLabelText("Used skill house-style"));
    assert.isNull(queryByText("load_skill"));
  });

  it("passes toolName and args to toolLabel", () => {
    const toolLabel = mock(
      ({args, toolName}: {args: Record<string, unknown>; toolName: string}) =>
        `${toolName}:${String(args.name)}`
    );
    const {getByText} = renderChat({currentMessages: [loadSkillCall()], toolLabel});

    assert.isOk(getByText("load_skill:house-style"));
  });

  it("falls back to the tool name when toolLabel returns undefined", () => {
    const {getByLabelText, getByText} = renderChat({
      currentMessages: loadSkillDone(),
      toolLabel: () => undefined,
    });

    assert.isOk(getByText("load_skill"));
    assert.isOk(getByLabelText("Tool: load_skill"));
  });

  it("shows the error text of a tool result that has an error string", () => {
    const messages: GPTChatMessage[] = [
      {
        content: "",
        role: "tool-call",
        toolCall: {args: {prompt: "a cat"}, toolCallId: "call_2", toolName: "generate_image"},
      },
      {
        content: "",
        role: "tool-result",
        toolResult: {
          result: {error: "Image limit reached for this turn"},
          toolCallId: "call_2",
          toolName: "generate_image",
        },
      },
    ];
    const {getByText} = renderChat({currentMessages: messages});

    assert.isOk(getByText(/Image limit reached for this turn/));
  });

  it("passes result to toolLabel only once the tool result arrives", () => {
    const toolLabel = ({result}: {result?: unknown}): string =>
      result === undefined ? "Generating image…" : "Generated image";
    const call: GPTChatMessage = {
      content: "",
      role: "tool-call",
      toolCall: {args: {prompt: "a cat"}, toolCallId: "call_3", toolName: "generate_image"},
    };
    const pending = renderChat({currentMessages: [call], toolLabel});
    assert.isOk(pending.getByText("Generating image…"));
    pending.unmount();

    const done = renderChat({
      currentMessages: [
        call,
        {
          content: "",
          role: "tool-result",
          toolResult: {result: {url: "file:abc"}, toolCallId: "call_3", toolName: "generate_image"},
        },
      ],
      toolLabel,
    });
    assert.isOk(done.getByText("Generated image"));
    assert.isNull(done.queryByText("Generating image…"));
  });

  it("shows a tool result error on the tool row itself", () => {
    const {getByTestId} = renderChat({
      currentMessages: [
        {
          content: "",
          role: "tool-call",
          toolCall: {args: {prompt: "a cat"}, toolCallId: "call_4", toolName: "generate_image"},
        },
        {
          content: "",
          role: "tool-result",
          toolResult: {
            result: {error: "Image limit reached for this turn"},
            toolCallId: "call_4",
            toolName: "generate_image",
          },
        },
      ],
    });

    assert.isOk(getByTestId("gpt-tool-call-error-generate_image"));
    assert.isOk(getByTestId("gpt-tool-call-generate_image"));
  });

  it("gives each image part gpt-message-image-{messageIndex}-{partIndex}", () => {
    const messages: GPTChatMessage[] = [
      {content: "Make two cats", role: "user"},
      {
        content: "Here you go",
        contentParts: [
          {mimeType: "image/png", type: "image", url: "https://example.com/a.png"},
          {mimeType: "image/png", type: "image", url: "https://example.com/b.png"},
        ],
        role: "assistant",
      },
    ];
    const {getByTestId} = renderChat({currentMessages: messages});

    assert.isOk(getByTestId("gpt-message-image-1-0"));
    assert.isOk(getByTestId("gpt-message-image-1-1"));
  });

  it("shows a file a tool sent on that tool's row, paired or alone, with no reply row", () => {
    const report: MessageContentPart = {
      filename: "report.csv",
      mimeType: "text/csv",
      type: "file",
      url: "https://example.com/report.csv",
    };
    const messages: GPTChatMessage[] = [
      {content: "Export it", role: "user"},
      {
        content: "",
        role: "tool-call",
        toolCall: {args: {}, toolCallId: "c1", toolName: "export"},
      },
      {
        content: "",
        contentParts: [report],
        role: "tool-result",
        toolResult: {result: {ok: true}, toolCallId: "c1", toolName: "export"},
      },
      {
        content: "",
        contentParts: [{...report, filename: "late.csv"}],
        role: "tool-result",
        toolResult: {result: {ok: true}, toolCallId: "c9", toolName: "export"},
      },
    ];
    const {getByTestId, getByText} = renderChat({currentMessages: messages});

    // The paired result's file shows under its call's row, at the result's message index.
    assert.isOk(getByTestId("gpt-message-file-2-0-clickable"));
    assert.isOk(getByText("report.csv"));
    // A result with no call row before it shows its own file.
    assert.isOk(getByTestId("gpt-message-file-3-0-clickable"));
    assert.isOk(getByText("late.csv"));
  });
});
