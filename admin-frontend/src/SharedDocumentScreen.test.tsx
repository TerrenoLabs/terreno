import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {act, fireEvent} from "@testing-library/react-native";
import {DateTime} from "luxon";
import React from "react";
import {Platform} from "react-native";
import type {ReactTestInstance} from "react-test-renderer";
import {renderWithTheme} from "../../ui/src/test-utils";
import {SharedDocumentScreen} from "./SharedDocumentScreen";

interface FetchCall {
  body: Record<string, unknown> | undefined;
  headers: Record<string, string>;
  method: string;
  url: string;
}

interface Reply {
  body?: unknown;
  status: number;
}

const API = "http://api.test";
const TOKEN = "tok-abc123";

const verifiedLink = {
  contentType: "text/plain",
  downloadsLeft: 1,
  expiresAt: "2026-12-24T10:00:00.000Z",
  fileName: "note.txt",
  note: "Here is the form",
  senderName: "Pat",
  size: 12288,
};

interface Backend {
  calls: FetchCall[];
  downloads: () => FetchCall[];
}

let realFetch: typeof globalThis.fetch;
let realPlatformOS: typeof Platform.OS;
let isDocumentStubbed = false;
let realCreateObjectURL: typeof URL.createObjectURL;
let realRevokeObjectURL: typeof URL.revokeObjectURL;

const installBackend = ({
  download = {body: "hello", status: 200},
  start = {body: {data: {sent: true}}, status: 202},
  status = {body: {data: {kind: "share", status: "active"}}, status: 200},
  statusAfterVerify,
  verify = {body: {data: {link: verifiedLink, session: "sess-1"}}, status: 200},
}: {
  download?: Reply;
  start?: Reply;
  status?: Reply;
  statusAfterVerify?: Reply;
  verify?: Reply;
} = {}): Backend => {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const raw = init?.body;
    calls.push({
      body: typeof raw === "string" ? JSON.parse(raw) : undefined,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      method: init?.method ?? "GET",
      url,
    });
    let reply: Reply = {body: {title: "unexpected"}, status: 500};
    if (url.endsWith("/document-links/access/status")) {
      const hasVerified = calls.some((c) => c.url.endsWith("/document-links/access/verify"));
      reply = hasVerified && statusAfterVerify ? statusAfterVerify : status;
    } else if (url.endsWith("/document-links/access/start")) {
      reply = start;
    } else if (url.endsWith("/document-links/access/verify")) {
      reply = verify;
    } else if (url.endsWith("/links/download")) {
      reply = download;
    }
    const isText = typeof reply.body === "string";
    return new Response(isText ? (reply.body as string) : JSON.stringify(reply.body ?? {}), {
      headers: {"content-type": isText ? "text/plain" : "application/json"},
      status: reply.status,
    });
  }) as typeof globalThis.fetch;
  return {
    calls,
    downloads: () => calls.filter((c) => c.url.endsWith("/links/download")),
  };
};

// The shape the API's error handler sends for a refused link (APIError with meta.status).
const refusal = (status: string, title: string): Reply => ({
  body: {detail: status, meta: {status}, status: 410, title},
  status: 410,
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const renderScreen = async () => {
  const utils = renderWithTheme(<SharedDocumentScreen apiBaseUrl={API} token={TOKEN} />);
  await flush();
  return utils;
};

const submitEmail = async (utils: Awaited<ReturnType<typeof renderScreen>>, email: string) => {
  fireEvent.changeText(utils.getByTestId("share-email-input"), email);
  fireEvent.press(utils.getByTestId("share-send-code-button"));
  await flush();
};

const submitCode = async (utils: Awaited<ReturnType<typeof renderScreen>>, code: string) => {
  fireEvent.changeText(utils.getByTestId("share-code-input"), code);
  fireEvent.press(utils.getByTestId("share-verify-button"));
  await flush();
};

const textOf = (node: {props: {children?: unknown}}): string =>
  [node.props.children].flat(Infinity).join("");

describe("SharedDocumentScreen", () => {
  beforeEach(() => {
    realFetch = globalThis.fetch;
    realCreateObjectURL = URL.createObjectURL;
    realRevokeObjectURL = URL.revokeObjectURL;
    realPlatformOS = Platform.OS;
    Platform.OS = "web";
    if (typeof document === "undefined") {
      (globalThis as {document?: unknown}).document = {
        body: {appendChild: () => undefined},
        createElement: () => ({click: () => undefined, remove: () => undefined}),
        head: {appendChild: () => undefined},
      };
      isDocumentStubbed = true;
    }
    URL.createObjectURL = (() => "blob:test") as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => undefined) as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    Platform.OS = realPlatformOS;
    if (isDocumentStubbed) {
      delete (globalThis as {document?: unknown}).document;
      isDocumentStubbed = false;
    }
    globalThis.fetch = realFetch;
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
  });

  it("shows the email step for an active link, checks status with the token in the body", async () => {
    const backend = installBackend();
    const {getByTestId, queryByTestId} = await renderScreen();
    expect(getByTestId("share-screen")).toBeDefined();
    expect(getByTestId("share-email-input")).toBeDefined();
    expect(getByTestId("share-send-code-button")).toBeDefined();
    expect(queryByTestId("share-code-input")).toBeNull();
    const statusCall = backend.calls.find((c) => c.url.endsWith("/document-links/access/status"));
    expect(statusCall?.method).toBe("POST");
    expect(statusCall?.body).toEqual({token: TOKEN});
    // Secrets never ride in a URL.
    expect(backend.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
  });

  it("sends the code and shows the same message for any email", async () => {
    const backend = installBackend();
    const utils = await renderScreen();
    await submitEmail(utils, "anyone@example.com");
    const startCall = backend.calls.find((c) => c.url.endsWith("/document-links/access/start"));
    expect(startCall?.method).toBe("POST");
    expect(startCall?.body).toEqual({email: "anyone@example.com", token: TOKEN});
    expect(textOf(utils.getByTestId("share-sent-text"))).toBe(
      "If that address matches, we sent a code. It expires in 10 minutes."
    );
    expect(utils.getByTestId("share-code-input")).toBeDefined();
  });

  it("shows the revoked message, not a sent code, when start answers 410", async () => {
    installBackend({start: refusal("revoked", "Link revoked")});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    expect(utils.getByTestId("share-status-revoked")).toBeDefined();
    expect(utils.queryByTestId("share-sent-text")).toBeNull();
  });

  it("shows an error, not a sent code, when start answers 429", async () => {
    installBackend({start: {body: {title: "Too many requests"}, status: 429}});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    expect(utils.queryByTestId("share-sent-text")).toBeNull();
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "Could not send the code. Please try again."
    );
  });

  it("shows 'That code didn't work' on a 400 verify and keeps the code step", async () => {
    const backend = installBackend({
      verify: {body: {title: "Invalid code"}, status: 400},
    });
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "000000");
    const verifyCall = backend.calls.find((c) => c.url.endsWith("/document-links/access/verify"));
    expect(verifyCall?.body).toEqual({code: "000000", email: "r@example.com", token: TOKEN});
    expect(textOf(utils.getByTestId("share-error-text"))).toBe("That code didn't work");
    expect(utils.getByTestId("share-code-input")).toBeDefined();
    expect(utils.queryByTestId("share-download-button")).toBeNull();
  });

  it("shows the locked message when the failing code locked the link", async () => {
    installBackend({
      statusAfterVerify: refusal("locked", "Link locked"),
      verify: {body: {title: "Invalid code"}, status: 400},
    });
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "000000");
    expect(utils.getByTestId("share-status-locked")).toBeDefined();
    expect(utils.queryByTestId("share-code-input")).toBeNull();
  });

  it("shows the locked message and no form on a 410 verify", async () => {
    installBackend({verify: refusal("locked", "Link locked")});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "000000");
    expect(utils.getByTestId("share-status-locked")).toBeDefined();
    expect(utils.queryByTestId("share-code-input")).toBeNull();
    expect(utils.queryByTestId("share-email-input")).toBeNull();
  });

  for (const end of ["expired", "revoked", "used"]) {
    it(`shows the ${end} message, not locked, when verify answers 410 with meta.status ${end}`, async () => {
      installBackend({verify: refusal(end, "Link unavailable")});
      const utils = await renderScreen();
      await submitEmail(utils, "r@example.com");
      await submitCode(utils, "000000");
      expect(utils.getByTestId(`share-status-${end}`)).toBeDefined();
      expect(utils.queryByTestId("share-status-locked")).toBeNull();
      expect(utils.queryByTestId("share-code-input")).toBeNull();
      expect(utils.queryByTestId("share-email-input")).toBeNull();
    });
  }

  it("shows the file details after verifying", async () => {
    installBackend();
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    expect(textOf(utils.getByTestId("share-file-name"))).toContain("note.txt");
    expect(utils.getByTestId("share-download-button")).toBeDefined();
    const {toJSON} = utils;
    const rendered = JSON.stringify(toJSON());
    expect(rendered).toContain("Pat");
    expect(rendered).toContain("Here is the form");
    expect(rendered).toContain("12 KB");
    const expectedExpiry = DateTime.fromISO("2026-12-24T10:00:00.000Z").toLocaleString(
      DateTime.DATE_MED
    );
    expect(rendered).toContain(`Expires ${expectedExpiry}`);
    expect(rendered).toContain("1 download left");
  });

  it("downloads once with the session header", async () => {
    const backend = installBackend();
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    fireEvent.press(utils.getByTestId("share-download-button"));
    await flush();
    const downloads = backend.downloads();
    expect(downloads).toHaveLength(1);
    expect(downloads[0].method).toBe("POST");
    expect(downloads[0].headers.authorization).toBe("DocumentLink sess-1");
    expect(downloads[0].url.includes(TOKEN)).toBe(false);
    expect(downloads[0].url.includes("sess-1")).toBe(false);
  });

  it("drops the verified session and details when the screen is given another link", async () => {
    const backend = installBackend();
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    expect(utils.getByTestId("share-download-button")).toBeDefined();
    utils.rerender(<SharedDocumentScreen apiBaseUrl={API} token="tok-other" />);
    await flush();
    expect(utils.queryByTestId("share-download-button")).toBeNull();
    expect(utils.queryByTestId("share-file-name")).toBeNull();
    expect(utils.getByTestId("share-email-input")).toBeDefined();
    expect(backend.downloads()).toHaveLength(0);
  });

  it("sends no download request on native and points to a browser", async () => {
    const backend = installBackend();
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    Platform.OS = "ios";
    fireEvent.press(utils.getByTestId("share-download-button"));
    await flush();
    expect(backend.downloads()).toHaveLength(0);
    expect(textOf(utils.getByTestId("share-error-text"))).toContain("web browser");
  });

  it("shows the used message after a refused download (410 used)", async () => {
    installBackend({download: refusal("used", "Link already used")});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    fireEvent.press(utils.getByTestId("share-download-button"));
    await flush();
    expect(utils.getByTestId("share-status-used")).toBeDefined();
  });

  it("shows the revoked message when the download answers 410 with meta.status revoked", async () => {
    installBackend({download: refusal("revoked", "Link revoked")});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    fireEvent.press(utils.getByTestId("share-download-button"));
    await flush();
    expect(utils.getByTestId("share-status-revoked")).toBeDefined();
    expect(utils.queryByTestId("share-status-used")).toBeNull();
    expect(utils.queryByTestId("share-download-button")).toBeNull();
  });

  for (const end of ["expired", "revoked", "used"]) {
    it(`renders the ${end} message and no inputs`, async () => {
      installBackend({status: {body: {data: {kind: "share", status: end}}, status: 200}});
      const utils = await renderScreen();
      expect(utils.getByTestId(`share-status-${end}`)).toBeDefined();
      expect(utils.queryByTestId("share-email-input")).toBeNull();
      expect(utils.queryByTestId("share-code-input")).toBeNull();
      expect(utils.queryByTestId("share-send-code-button")).toBeNull();
    });
  }

  // The status action refuses a locked link with a 410 (meta.status "locked"); it never
  // answers 200 {status: "locked"}.
  it("renders the locked message and no inputs when status answers 410 locked", async () => {
    installBackend({status: refusal("locked", "Link locked")});
    const utils = await renderScreen();
    expect(utils.getByTestId("share-status-locked")).toBeDefined();
    expect(utils.queryByTestId("share-error-text")).toBeNull();
    expect(utils.queryByTestId("share-email-input")).toBeNull();
    expect(utils.queryByTestId("share-code-input")).toBeNull();
    expect(utils.queryByTestId("share-send-code-button")).toBeNull();
  });

  it("renders notfound for an unknown token", async () => {
    installBackend({status: {body: {title: "Link not found"}, status: 404}});
    const utils = await renderScreen();
    expect(utils.getByTestId("share-status-notfound")).toBeDefined();
    expect(utils.queryByTestId("share-email-input")).toBeNull();
  });

  it("does not render the email step for a request link", async () => {
    installBackend({status: {body: {data: {kind: "request", status: "active"}}, status: 200}});
    const utils = await renderScreen();
    expect(utils.queryByTestId("share-download-button")).toBeNull();
  });
  it("removes its no-referrer meta tag when it unmounts", async () => {
    installBackend();
    const removed: string[] = [];
    const realCreateElement = document.createElement.bind(document);
    const createElement = (tag: string): HTMLElement => {
      const element = realCreateElement(tag);
      const realRemove = element.remove?.bind(element);
      element.remove = (): void => {
        removed.push(tag);
        realRemove?.();
      };
      return element;
    };
    const original = document.createElement;
    document.createElement = createElement as typeof document.createElement;
    try {
      const utils = await renderScreen();
      utils.unmount();
    } finally {
      document.createElement = original;
    }
    expect(removed).toContain("meta");
  });

  it("shows a retry message and no form when the status check answers 500", async () => {
    installBackend({status: {body: {title: "Server error"}, status: 500}});
    const utils = await renderScreen();
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "Could not check this link. Please try again."
    );
    expect(utils.queryByTestId("share-email-input")).toBeNull();
  });

  it("shows a retry message when the status check cannot reach the API", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    globalThis.fetch = (async (): Promise<Response> => {
      throw new TypeError("Network request failed");
    }) as unknown as typeof globalThis.fetch;
    const utils = await renderScreen();
    warn.mockRestore();
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "Could not check this link. Please try again."
    );
  });

  it("shows a retry message and keeps the download button when the download answers 500", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    installBackend({download: {body: {title: "Server error"}, status: 500}});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    fireEvent.press(utils.getByTestId("share-download-button"));
    await flush();
    warn.mockRestore();
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "The download failed. Please try again."
    );
    expect(utils.getByTestId("share-download-button")).toBeDefined();
  });

  for (const [size, label] of [
    [512, "512 B"],
    [3 * 1024 * 1024, "3.0 MB"],
  ] as const) {
    it(`shows a ${label} file size and leaves out a missing expiry and download count`, async () => {
      installBackend({
        verify: {
          body: {data: {link: {fileName: "scan.pdf", size}, session: "sess-1"}},
          status: 200,
        },
      });
      const utils = await renderScreen();
      await submitEmail(utils, "r@example.com");
      await submitCode(utils, "123456");
      expect(textOf(utils.getByTestId("share-file-name"))).toBe(`scan.pdf · ${label}`);
      const rendered = JSON.stringify(utils.toJSON());
      expect(rendered).not.toContain("Expires");
      expect(rendered).not.toMatch(/downloads? left/);
    });
  }

  it("names a file without a name or size File", async () => {
    installBackend({verify: {body: {data: {link: {}, session: "sess-1"}}, status: 200}});
    const utils = await renderScreen();
    await submitEmail(utils, "r@example.com");
    await submitCode(utils, "123456");
    expect(textOf(utils.getByTestId("share-file-name"))).toBe("File");
  });

  it("ignores a status answer for a link the screen no longer shows", async () => {
    installBackend();
    const backendFetch = globalThis.fetch;
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let statusCalls = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith("/document-links/access/status")) {
        statusCalls += 1;
        if (statusCalls === 1) {
          await firstHeld;
          return new Response(JSON.stringify({title: "Not found"}), {
            headers: {"content-type": "application/json"},
            status: 404,
          });
        }
      }
      return backendFetch(input as string, init);
    }) as typeof globalThis.fetch;
    const utils = renderWithTheme(<SharedDocumentScreen apiBaseUrl={API} token={TOKEN} />);
    utils.rerender(<SharedDocumentScreen apiBaseUrl={API} token="tok-other" />);
    await flush();
    releaseFirst();
    await flush();
    expect(utils.queryByTestId("share-status-notfound")).toBeNull();
    expect(utils.getByTestId("share-email-input")).toBeDefined();
  });

  for (const outcome of ["success", "failure"] as const) {
    it(`drops a download ${outcome} that lands after the screen moved to another link`, async () => {
      installBackend();
      const backendFetch = globalThis.fetch;
      let releaseDownload: () => void = () => undefined;
      const downloadHeld = new Promise<void>((resolve) => {
        releaseDownload = resolve;
      });
      let saved = 0;
      URL.createObjectURL = (() => {
        saved += 1;
        return "blob:test";
      }) as typeof URL.createObjectURL;
      globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
        if (String(input).endsWith("/links/download")) {
          await downloadHeld;
          if (outcome === "failure") {
            return new Response(JSON.stringify({title: "Server error"}), {
              headers: {"content-type": "application/json"},
              status: 500,
            });
          }
        }
        return backendFetch(input as string, init);
      }) as typeof globalThis.fetch;
      const utils = await renderScreen();
      await submitEmail(utils, "r@example.com");
      await submitCode(utils, "123456");
      fireEvent.press(utils.getByTestId("share-download-button"));
      await flush();
      utils.rerender(<SharedDocumentScreen apiBaseUrl={API} token="tok-other" />);
      await flush();
      releaseDownload();
      await flush();
      expect(saved).toBe(0);
      expect(utils.queryByTestId("share-error-text")).toBeNull();
      expect(utils.getByTestId("share-email-input")).toBeDefined();
    });
  }

  describe("security", () => {
    const EVIL_URL = "https://evil.example.com/pay";

    // Every string a host node renders below `node`, including nested link children.
    const nodeText = (node: ReactTestInstance): string =>
      node.children.map((child) => (typeof child === "string" ? child : nodeText(child))).join("");

    // Text the Hyperlink wrapper turned into a pressable link (an RN Text with onPress).
    const linkedTexts = (
      utils: Awaited<ReturnType<typeof renderScreen>>,
      needle: string
    ): string[] =>
      utils.UNSAFE_root.findAll(
        (node) =>
          (node.type as unknown) === "Text" &&
          typeof node.props.onPress === "function" &&
          nodeText(node).includes(needle)
      ).map(nodeText);

    const verifyWith = async (link: Record<string, unknown>) => {
      installBackend({verify: {body: {data: {link, session: "sess-1"}}, status: 200}});
      const utils = await renderScreen();
      await submitEmail(utils, "r@example.com");
      await submitCode(utils, "123456");
      return utils;
    };

    it("never renders the token or session anywhere on the screen", async () => {
      installBackend();
      const utils = await renderScreen();
      expect(JSON.stringify(utils.toJSON())).not.toContain(TOKEN);
      await submitEmail(utils, "r@example.com");
      expect(JSON.stringify(utils.toJSON())).not.toContain(TOKEN);
      await submitCode(utils, "123456");
      const verified = JSON.stringify(utils.toJSON());
      expect(utils.getByTestId("share-download-button")).toBeDefined();
      expect(verified).not.toContain(TOKEN);
      expect(verified).not.toContain("sess-1");
      // The code step is gone once the code worked, so the code is not left on screen.
      expect(utils.queryByTestId("share-code-input")).toBeNull();
      expect(verified).not.toContain("123456");
    });

    it("shows no file name, sender or note before the code, even if the status answer has them", async () => {
      installBackend({
        status: {
          body: {
            data: {
              fileName: "secret-diagnosis.pdf",
              kind: "share",
              note: "private note",
              senderName: "Dr Owner",
              status: "active",
            },
          },
          status: 200,
        },
      });
      const utils = await renderScreen();
      await submitEmail(utils, "r@example.com");
      const rendered = JSON.stringify(utils.toJSON());
      for (const detail of ["secret-diagnosis.pdf", "private note", "Dr Owner"]) {
        expect(rendered).not.toContain(detail);
      }
    });

    for (const end of ["expired", "revoked", "used", "locked"] as const) {
      it(`shows only the fixed ${end} message when a 410 names the file and sender`, async () => {
        installBackend({
          status: {
            body: {
              data: {fileName: "secret-diagnosis.pdf", senderName: "Dr Owner"},
              detail: "secret-diagnosis.pdf from Dr Owner",
              meta: {fileName: "secret-diagnosis.pdf", status: end},
              status: 410,
              title: "secret-diagnosis.pdf from Dr Owner",
            },
            status: 410,
          },
        });
        const utils = await renderScreen();
        expect(utils.getByTestId(`share-status-${end}`)).toBeDefined();
        const rendered = JSON.stringify(utils.toJSON());
        expect(rendered).not.toContain("secret-diagnosis.pdf");
        expect(rendered).not.toContain("Dr Owner");
      });
    }

    it("renders the sender, note and file name as plain text, never as links", async () => {
      const utils = await verifyWith({
        fileName: "https://evil.example.com.pdf",
        note: `Pay at ${EVIL_URL}`,
        senderName: "Support https://evil.example.com",
      });
      const rendered = JSON.stringify(utils.toJSON());
      expect(rendered).toContain(EVIL_URL);
      expect(rendered).toContain("https://evil.example.com.pdf");
      expect(linkedTexts(utils, "evil.example.com")).toEqual([]);
    });

    // Stored names are reduced to [a-zA-Z0-9._-] by the server (linkBytes.ts safeName and the
    // owner upload route); this pins that an unusual name the API still sends cannot break the page.
    it("renders an RTL-override, zero-width, 300-character file name as one plain text node", async () => {
      const tricky = `invoice\u202Efdp.exe\u200B${"a".repeat(300)}.txt`;
      const utils = await verifyWith({fileName: tricky, size: 10});
      expect(textOf(utils.getByTestId("share-file-name"))).toBe(`${tricky} · 10 B`);
      expect(utils.getByTestId("share-download-button")).toBeDefined();
    });

    it("stores the token, code and session nowhere on the device through verify and download", async () => {
      const writes: string[] = [];
      const store = {
        clear: (): void => undefined,
        getItem: (): null => null,
        key: (): null => null,
        length: 0,
        removeItem: (): void => undefined,
        setItem: (key: string, value: string): void => {
          writes.push(`${key}=${value}`);
        },
      };
      const globals = globalThis as {localStorage?: unknown; sessionStorage?: unknown};
      const hadLocal = "localStorage" in globals;
      const hadSession = "sessionStorage" in globals;
      const realLocal = globals.localStorage;
      const realSession = globals.sessionStorage;
      globals.localStorage = store;
      globals.sessionStorage = store;
      const asyncStore = AsyncStorage as unknown as Record<
        "mergeItem" | "multiSet" | "setItem",
        {mock: {calls: unknown[][]}}
      >;
      const before = {
        mergeItem: asyncStore.mergeItem.mock.calls.length,
        multiSet: asyncStore.multiSet.mock.calls.length,
        setItem: asyncStore.setItem.mock.calls.length,
      };
      try {
        const backend = installBackend();
        const utils = await renderScreen();
        await submitEmail(utils, "r@example.com");
        await submitCode(utils, "123456");
        fireEvent.press(utils.getByTestId("share-download-button"));
        await flush();
        expect(backend.downloads()).toHaveLength(1);
        const asyncWrites = (["mergeItem", "multiSet", "setItem"] as const).flatMap((name) =>
          asyncStore[name].mock.calls.slice(before[name]).map((args) => Bun.inspect(args))
        );
        const stored = [...writes, ...asyncWrites].join("\n");
        for (const secret of [TOKEN, "sess-1", "123456"]) {
          expect(stored).not.toContain(secret);
        }
      } finally {
        if (hadLocal) {
          globals.localStorage = realLocal;
        } else {
          delete globals.localStorage;
        }
        if (hadSession) {
          globals.sessionStorage = realSession;
        } else {
          delete globals.sessionStorage;
        }
      }
    });

    it("saves the download as an attachment through a blob URL, ignoring any URL the API sends", async () => {
      const anchors: Array<Record<string, unknown>> = [];
      const blobs: Blob[] = [];
      const revoked: string[] = [];
      URL.createObjectURL = ((blob: Blob): string => {
        blobs.push(blob);
        return "blob:test-download";
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string): void => {
        revoked.push(url);
      }) as typeof URL.revokeObjectURL;
      const realCreateElement = document.createElement;
      const realAppend = document.body.appendChild;
      document.createElement = ((tag: string) => {
        if (tag !== "a") {
          return realCreateElement.call(document, tag);
        }
        const anchor: Record<string, unknown> = {clicks: 0, tag};
        anchor.click = (): void => {
          anchor.clicks = (anchor.clicks as number) + 1;
        };
        anchor.remove = (): void => undefined;
        anchors.push(anchor);
        return anchor;
      }) as typeof document.createElement;
      document.body.appendChild = (<T,>(node: T): T => node) as typeof document.body.appendChild;
      try {
        const backend = installBackend({
          verify: {
            body: {
              data: {
                link: {...verifiedLink, downloadUrl: EVIL_URL, fileName: "../\u202Eevil.txt"},
                session: "sess-1",
                url: EVIL_URL,
              },
            },
            status: 200,
          },
        });
        const utils = await renderScreen();
        await submitEmail(utils, "r@example.com");
        await submitCode(utils, "123456");
        fireEvent.press(utils.getByTestId("share-download-button"));
        await flush();
        expect(backend.calls.every((c) => !c.url.includes("evil.example.com"))).toBe(true);
        expect(backend.downloads()).toHaveLength(1);
        expect(anchors).toHaveLength(1);
        expect(anchors[0].href).toBe("blob:test-download");
        expect(anchors[0].download).toBe("../\u202Eevil.txt");
        expect(anchors[0].clicks).toBe(1);
        expect(await blobs[0].text()).toBe("hello");
        expect(revoked).toEqual(["blob:test-download"]);
      } finally {
        document.createElement = realCreateElement;
        document.body.appendChild = realAppend;
      }
    });

    it("writes the token and session to no log when every request fails", async () => {
      const spies = (["debug", "error", "info", "log", "warn"] as const).map((level) =>
        spyOn(console, level).mockImplementation(() => undefined)
      );
      try {
        const failing = installBackend({download: {body: {title: "Server error"}, status: 500}});
        const utils = await renderScreen();
        await submitEmail(utils, "r@example.com");
        await submitCode(utils, "123456");
        fireEvent.press(utils.getByTestId("share-download-button"));
        await flush();
        expect(failing.downloads()).toHaveLength(1);
        utils.unmount();
        // A status check that never reaches the API logs the thrown error.
        globalThis.fetch = (async (): Promise<Response> => {
          throw new TypeError(`Network request failed`);
        }) as unknown as typeof globalThis.fetch;
        const offline = await renderScreen();
        expect(offline.getByTestId("share-error-text")).toBeDefined();
        const calls = spies.flatMap((spy) => spy.mock.calls);
        expect(calls.length).toBeGreaterThan(0);
        const logged = calls.map((args) => Bun.inspect(args)).join("\n");
        expect(logged).not.toContain(TOKEN);
        expect(logged).not.toContain("sess-1");
        expect(logged).not.toContain("123456");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });
  });
});
