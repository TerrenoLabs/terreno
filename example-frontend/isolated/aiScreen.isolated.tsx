/**
 * Screen-level checks of the AI screen's prompt routing: the screen itself decides where a prompt
 * that was still reading its attachments goes, through its own effects and handlers, with the
 * real conversation hook posting to a fake server.
 */
import {afterAll, beforeAll, describe, expect, it, mock} from "bun:test";
import {TerrenoProvider} from "@terreno/ui";
import {act, render} from "@testing-library/react-native";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";

const SAFE_AREA_METRICS = {
  frame: {height: 900, width: 1280, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

interface ChatProps {
  onAttachFiles?: (files: Array<{mimeType?: string; name: string; uri: string}>) => void;
  onCreateHistory: () => void;
  onSelectHistory: (id: string) => void;
  onSubmit: (prompt: string) => Promise<void> | void;
}

// The props the screen last gave the chat, so the test acts as the user through them.
let chat: ChatProps | undefined;
// The saved histories the synced collection holds.
let historyRows: Array<Record<string, unknown>> = [];

const actualUi = await import("@terreno/ui");
mock.module("@terreno/ui", () => ({
  ...actualUi,
  GPTChat: (props: ChatProps): null => {
    chat = props;
    return null;
  },
}));

const authProvider = {
  getToken: async (): Promise<string> => "tok-u1",
  getUserId: async (): Promise<string> => "u1",
  onAuthChange: (): (() => void) => () => {},
};
mock.module("@/store/syncdb", () => ({authProvider, GPT_HISTORIES_COLLECTION: "gpt/histories"}));
mock.module("@/hooks/useSyncDbReady", () => ({useSyncDbReady: (): boolean => true}));

// One client for every render, as the provider gives one: the screen's callbacks depend on it.
const apiClient = {invalidateTags: (): void => {}};
const actualReact = await import("@terreno/syncdb/react");
mock.module("@terreno/syncdb/react", () => ({
  ...actualReact,
  useApiClient: () => apiClient,
  useMutate: () => ({remove: async (): Promise<void> => {}, update: async (): Promise<void> => {}}),
  useQuery: () => historyRows,
}));
const actualAuth = await import("@terreno/syncdb/auth");
mock.module("@terreno/syncdb/auth", () => ({
  ...actualAuth,
  useSession: () => ({isLoading: false, userId: "u1"}),
}));
mock.module("@terreno/syncdb/flags", () => ({
  useFeatureFlags: () => ({flags: {}, isLoading: false}),
}));
mock.module("@terreno/syncdb/mcp", () => ({useMCPTools: () => ({tools: []})}));

const actualSdk = await import("@/store/apiSdk");
const noopTrigger = (): {unwrap: () => Promise<undefined>} => ({
  unwrap: async (): Promise<undefined> => undefined,
});
mock.module("@/store/apiSdk", () => ({
  ...actualSdk,
  useAiModelsQuery: () => ({data: undefined}),
  useLazyGetGptDatasetsByIdQuery: () => [noopTrigger],
  useLazyPhotoLibraryUrlQuery: () => [noopTrigger],
  usePatchGptHistoriesByIdRatingMutation: () => [noopTrigger],
  usePostAiObservabilityTracesByIdFeedbackMutation: () => [noopTrigger],
  usePostFilesUploadMutation: () => [noopTrigger],
  usePostGptActionsMutation: () => [noopTrigger],
}));

const {default: AiScreen} = await import("@/app/(tabs)/ai");

const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
  <TerrenoProvider>
    <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>{children}</SafeAreaProvider>
  </TerrenoProvider>
);

const encoder = new TextEncoder();
const sse = (data: object): string => `data: ${JSON.stringify(data)}\n\n`;

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

const deferred = (): Deferred => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {promise, resolve};
};

// File reads the test releases one by one, as a slow device does.
const fileReads = new Map<string, Deferred>();
// Every prompt the server received, in order.
let prompts: Array<{attachments?: unknown; historyId?: string; prompt?: string}> = [];

const originalFetch = globalThis.fetch;
const originalFileReader = (globalThis as {FileReader?: unknown}).FileReader;

/** Reads a blob as a data URL, as the browser's FileReader does. */
class TestFileReader {
  onerror: ((error: unknown) => void) | null = null;
  onloadend: (() => void) | null = null;
  result: string | null = null;

  readAsDataURL(blob: Blob): void {
    void blob.text().then((text) => {
      this.result = `data:${blob.type || "text/plain"};base64,${btoa(text)}`;
      this.onloadend?.();
    });
  }
}

const installServer = (): void => {
  prompts = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const read = fileReads.get(url);
    if (read) {
      await read.promise;
      return new Response(new Blob(["file"], {type: "text/plain"}));
    }
    if (url.endsWith("/gpt/prompt")) {
      const body = JSON.parse(String(init?.body)) as (typeof prompts)[number];
      prompts.push(body);
      const requestId = new Headers(init?.headers).get("x-request-id");
      const frames = [
        sse({historyId: body.historyId, requestId, started: true, streamId: `s${prompts.length}`}),
        sse({
          view: {
            historyId: body.historyId,
            messages: [
              {text: body.prompt, type: "user"},
              {status: "complete", text: "ok", type: "assistant"},
            ],
            queued: 0,
            savedCount: 2,
            status: "idle",
          },
        }),
        sse({done: true, historyId: body.historyId}),
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller): void => {
            for (const frame of frames) {
              controller.enqueue(encoder.encode(frame));
            }
            controller.close();
          },
        }),
        {headers: {"content-type": "text/event-stream"}, status: 200}
      );
    }
    return new Response(JSON.stringify({title: "Not found"}), {status: 404});
  }) as typeof fetch;
};

/** Lets the screen's effects, the hook's frames and pending reads settle. */
const settle = async (ms = 30): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

const attach = async (name: string): Promise<void> => {
  const uri = `file:///${name}`;
  fileReads.set(uri, deferred());
  await act(async () => {
    chat?.onAttachFiles?.([{mimeType: "text/plain", name, uri}]);
  });
};

describe("AiScreen prompt routing", () => {
  beforeAll(() => {
    (globalThis as {FileReader?: unknown}).FileReader = TestFileReader;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    (globalThis as {FileReader?: unknown}).FileReader = originalFileReader;
  });

  it("sends a prompt typed in a new chat to that chat after the user left and reopened it", async () => {
    installServer();
    historyRows = [];
    const view = render(<AiScreen />, {wrapper: Wrapper});
    await settle();
    expect(chat).toBeDefined();

    // Two prompts typed in a new chat; both still read their files, so the chat has no id yet.
    await attach("a.txt");
    await act(async () => {
      void chat?.onSubmit("first");
    });
    await attach("b.txt");
    await act(async () => {
      void chat?.onSubmit("second");
    });
    await settle();
    expect(prompts).toHaveLength(0);

    // The first file is read: the first prompt goes out and the new chat gets its id.
    fileReads.get("file:///a.txt")?.resolve();
    await settle(80);
    expect(prompts.map((sent) => sent.prompt)).toEqual(["first"]);
    const chatId = prompts[0]?.historyId;
    expect(chatId).toMatch(/^[0-9a-f]{24}$/);

    // The user opens a new chat, then the first chat again from the history list.
    await act(async () => {
      chat?.onCreateHistory();
    });
    await settle();
    historyRows = [
      {
        _id: chatId,
        id: chatId,
        prompts: [
          {text: "first", type: "user"},
          {status: "complete", text: "ok", type: "assistant"},
        ],
        title: "first",
        updated: "2026-12-11T00:00:00.000Z",
      },
    ];
    view.rerender(<AiScreen />);
    await settle();
    await act(async () => {
      chat?.onSelectHistory(String(chatId));
    });
    await settle();

    // The second file is read: the prompt goes to the chat it was typed in, not to a new one.
    fileReads.get("file:///b.txt")?.resolve();
    await settle(120);
    expect(prompts.map((sent) => sent.prompt)).toEqual(["first", "second"]);
    expect(prompts[1]?.historyId).toBe(chatId);
    view.unmount();
  });
});

/** Runs `body` with every console level recorded, and returns what it printed. */
const capturingConsole = async (body: () => Promise<void>): Promise<string> => {
  const logged: unknown[][] = [];
  const record = (...args: unknown[]): void => {
    logged.push(args);
  };
  const {debug, error, info, warn} = console;
  Object.assign(console, {debug: record, error: record, info: record, warn: record});
  try {
    await body();
  } finally {
    Object.assign(console, {debug, error, info, warn});
  }
  return logged.map((args) => args.map((arg) => Bun.inspect(arg)).join(" ")).join("\n");
};

describe("AiScreen failure logging", () => {
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("logs no field data of a prompt the server refused", async () => {
    const secret = "patient-name-secret";
    installServer();
    const acceptingFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith("/gpt/prompt") && prompts.length > 0) {
        return new Response(
          JSON.stringify({
            fields: [{field: "prompt", message: `${secret} is not allowed`}],
            title: `Refused ${secret}`,
          }),
          {headers: {"content-type": "application/json"}, status: 400}
        );
      }
      return acceptingFetch(input as string, init);
    }) as typeof fetch;
    historyRows = [];
    const printed = await capturingConsole(async () => {
      const view = render(<AiScreen />, {wrapper: Wrapper});
      await settle();
      await act(async () => {
        void chat?.onSubmit("first");
      });
      await settle(80);
      expect(prompts).toHaveLength(1);
      await act(async () => {
        void chat?.onSubmit(`hello ${secret}`);
      });
      await settle(80);
      view.unmount();
    });
    expect(printed).toContain("Error sending prompt");
    expect(printed).not.toContain(secret);
  });

  it("logs no field data of an answer refused after the user left its chat", async () => {
    // A field message can quote what the user picked or uploaded, which is PHI.
    const secret = "intake-diagnosis-secret.pdf";
    const answerRefusal = deferred();
    let answers = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (!url.endsWith("/gpt/prompt")) {
        return new Response(JSON.stringify({title: "Not found"}), {status: 404});
      }
      const body = JSON.parse(String(init?.body)) as {askResponse?: unknown; historyId?: string};
      const requestId = new Headers(init?.headers).get("x-request-id");
      if (body.askResponse) {
        answers += 1;
        await answerRefusal.promise;
        return new Response(
          JSON.stringify({
            fields: [{field: "files", message: `${secret} could not be read`}],
            title: `The answer named ${secret}`,
          }),
          {headers: {"content-type": "application/json"}, status: 400}
        );
      }
      const frames = [
        sse({historyId: body.historyId, requestId, started: true, streamId: "s-ask"}),
        sse({
          view: {
            historyId: body.historyId,
            messages: [
              {text: "ask me", type: "user"},
              {
                args: {kind: "files", question: "Upload your form"},
                ask: {kind: "files", status: "pending"},
                text: "",
                toolCallId: "call_ask",
                toolName: "ask",
                type: "tool-call",
              },
            ],
            pendingAsk: {toolCallId: "call_ask", turnTaskId: "turn-ask"},
            queued: 0,
            savedCount: 2,
            status: "idle",
          },
        }),
        sse({done: true, historyId: body.historyId}),
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller): void => {
            for (const frame of frames) {
              controller.enqueue(encoder.encode(frame));
            }
            controller.close();
          },
        }),
        {headers: {"content-type": "text/event-stream"}, status: 200}
      );
    }) as typeof fetch;
    historyRows = [];
    const printed = await capturingConsole(async () => {
      const view = render(<AiScreen />, {wrapper: Wrapper});
      await settle();
      await act(async () => {
        void chat?.onSubmit("ask me");
      });
      await settle(80);
      const askChat = chat as ChatProps & {
        currentHistoryId?: string;
        onAskSubmit?: (submission: unknown) => Promise<void>;
      };
      const historyId = askChat.currentHistoryId;
      expect(historyId).toMatch(/^[0-9a-f]{24}$/);

      // The user answers, then opens a new chat before the server refuses the answer.
      let answering: Promise<void> | undefined;
      await act(async () => {
        answering = askChat.onAskSubmit?.({
          historyId,
          response: {files: [{id: "f1", name: secret}], kind: "files"},
          toolCallId: "call_ask",
          turnTaskId: "turn-ask",
        });
      });
      await settle();
      expect(answers).toBe(1);
      await act(async () => {
        chat?.onCreateHistory();
      });
      await settle();
      answerRefusal.resolve();
      await act(async () => {
        await answering;
      });
      await settle(80);
      view.unmount();
    });
    expect(printed).toContain("Error answering the question");
    expect(printed).not.toContain(secret);
  });
});
