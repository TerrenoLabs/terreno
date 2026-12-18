import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {FilePickerButton, type SelectedFile} from "@terreno/ui";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {Platform} from "react-native";
import type {ReactTestInstance} from "react-test-renderer";
import {renderWithTheme} from "../../ui/src/test-utils";
import {DocumentUploadRequestScreen} from "./DocumentUploadRequestScreen";

interface FetchCall {
  headers: Record<string, string>;
  method: string;
  body: unknown;
  url: string;
}

interface Reply {
  body?: unknown;
  status: number;
}

const API = "http://api.test";
const TOKEN = "tok-upload123";

const requestLink = (filesLeft: number, maxFileSize: number | null = null) => ({
  expiresAt: "2026-12-24T10:00:00.000Z",
  filesLeft,
  maxFileSize,
  note: "Please send the signed form",
  senderName: "Pat",
});

interface Backend {
  calls: FetchCall[];
  uploads: () => FetchCall[];
}

let realFetch: typeof globalThis.fetch;

const installBackend = ({
  status = {body: {data: {kind: "request", status: "active"}}, status: 200},
  uploads = [{body: {data: {name: "form.pdf", size: 9}}, status: 201}],
  verify = {body: {data: {link: requestLink(2), session: "sess-up"}}, status: 200},
}: {
  status?: Reply;
  uploads?: Reply[];
  verify?: Reply;
} = {}): Backend => {
  const calls: FetchCall[] = [];
  let uploadIndex = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    // The picked files are data: URLs; reading them back is not an API call.
    if (url.startsWith("data:")) {
      return realFetch(input as string, init);
    }
    const raw = init?.body;
    calls.push({
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      method: init?.method ?? "GET",
      url,
    });
    let reply: Reply = {body: {title: "unexpected"}, status: 500};
    if (url.endsWith("/document-links/access/status")) {
      reply = status;
    } else if (url.endsWith("/document-links/access/start")) {
      reply = {body: {data: {sent: true}}, status: 202};
    } else if (url.endsWith("/document-links/access/verify")) {
      reply = verify;
    } else if (url.endsWith("/links/upload")) {
      reply = uploads[Math.min(uploadIndex, uploads.length - 1)];
      uploadIndex += 1;
    }
    return new Response(JSON.stringify(reply.body ?? {}), {
      headers: {"content-type": "application/json"},
      status: reply.status,
    });
  }) as typeof globalThis.fetch;
  return {
    calls,
    uploads: () => calls.filter((c) => c.url.endsWith("/links/upload")),
  };
};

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

type Utils = ReturnType<typeof renderWithTheme>;

const renderScreen = async (): Promise<Utils> => {
  const utils = renderWithTheme(<DocumentUploadRequestScreen apiBaseUrl={API} token={TOKEN} />);
  await flush();
  return utils;
};

const verifyAs = async (utils: Utils, email = "family@example.com"): Promise<void> => {
  fireEvent.changeText(utils.getByTestId("share-email-input"), email);
  fireEvent.press(utils.getByTestId("share-send-code-button"));
  await flush();
  fireEvent.changeText(utils.getByTestId("share-code-input"), "123456");
  fireEvent.press(utils.getByTestId("share-verify-button"));
  await flush();
};

const toDataUrl = (text: string, mime: string): string =>
  `data:${mime};base64,${Buffer.from(text).toString("base64")}`;

const pick = async (utils: Utils, files: SelectedFile[]): Promise<void> => {
  const picker = utils.UNSAFE_getByType(FilePickerButton);
  await act(async () => {
    picker.props.onFilesSelected(files);
  });
  await flush();
};

const pdf = (name = "form.pdf"): SelectedFile => ({
  mimeType: "application/pdf",
  name,
  size: 9,
  uri: toDataUrl("%PDF-1.4\n", "application/pdf"),
});

const textOf = (node: {props: {children?: unknown}}): string =>
  [node.props.children].flat(Infinity).join("");

describe("DocumentUploadRequestScreen", () => {
  const originalPlatformOS = Platform.OS;

  beforeEach(() => {
    realFetch = globalThis.fetch;
    // The upload portal is a web page; the native form part has its own test below.
    Object.defineProperty(Platform, "OS", {configurable: true, value: "web"});
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    Object.defineProperty(Platform, "OS", {configurable: true, value: originalPlatformOS});
  });

  it("checks the token in the body and shows the verification steps, not the picker", async () => {
    const backend = installBackend();
    const utils = await renderScreen();
    expect(utils.getByTestId("upload-screen")).toBeDefined();
    expect(utils.getByTestId("share-email-input")).toBeDefined();
    expect(utils.queryByTestId("upload-pick-button")).toBeNull();
    const statusCall = backend.calls.find((c) => c.url.endsWith("/document-links/access/status"));
    expect(statusCall?.method).toBe("POST");
    expect(statusCall?.body).toEqual({token: TOKEN});
    expect(backend.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
  });

  it("after verifying, shows the sender's note and how many files are left", async () => {
    installBackend();
    const utils = await renderScreen();
    await verifyAs(utils);
    expect(utils.getByTestId("upload-pick-button")).toBeDefined();
    expect(utils.queryByTestId("share-email-input")).toBeNull();
    expect(textOf(utils.getByTestId("upload-files-left"))).toBe("You can send 2 more files");
    expect(utils.getByText("Please send the signed form")).toBeDefined();
  });

  it("counts down after a 201 and sends the file with the session header", async () => {
    const backend = installBackend();
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(backend.uploads()).toHaveLength(1);
    const call = backend.uploads()[0];
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBe("DocumentLink sess-up");
    expect(call.body).toBeInstanceOf(FormData);
    expect(((call.body as FormData).get("file") as File).name).toBe("form.pdf");
    expect(textOf(utils.getByTestId("upload-files-left"))).toBe("You can send 1 more file");
    expect(utils.getByTestId("upload-file-row-0")).toBeDefined();
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("Sent");
  });

  it("drops the verified session and sent rows when the screen is given another link", async () => {
    installBackend();
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(utils.getByTestId("upload-file-row-0")).toBeDefined();
    utils.rerender(<DocumentUploadRequestScreen apiBaseUrl={API} token="tok-other" />);
    await flush();
    expect(utils.queryByTestId("upload-pick-button")).toBeNull();
    expect(utils.queryByTestId("upload-file-row-0")).toBeNull();
    expect(utils.getByTestId("share-email-input")).toBeDefined();
  });

  it("shows the complete message and keeps the sent rows after the last permitted file", async () => {
    installBackend();
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf("a.pdf"), pdf("b.pdf")]);
    expect(utils.getByTestId("upload-status-used")).toBeDefined();
    expect(utils.queryByTestId("upload-pick-button")).toBeNull();
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("Sent");
    expect(textOf(utils.getByTestId("upload-file-status-1"))).toBe("Sent");
  });

  it("lists each file as sent or failed", async () => {
    installBackend({
      uploads: [
        {body: {data: {name: "a.pdf", size: 9}}, status: 201},
        {body: {title: "Bad"}, status: 400},
      ],
    });
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf("a.pdf")]);
    await pick(utils, [pdf("b.pdf")]);
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("Sent");
    expect(textOf(utils.getByTestId("upload-file-status-1"))).not.toBe("Sent");
  });

  it("shows the content-mismatch message on a 400 and does not count the file", async () => {
    installBackend({
      uploads: [
        {
          body: {status: 400, title: "File content does not match its type"},
          status: 400,
        },
      ],
    });
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe(
      "This file couldn't be sent: its content doesn't match its type"
    );
    expect(textOf(utils.getByTestId("upload-files-left"))).toBe("You can send 2 more files");
  });

  it("shows the server's reason for other 400s, such as a refused HEIC photo", async () => {
    const title = "HEIC photos are not supported. Upload a JPEG or PNG.";
    installBackend({uploads: [{body: {status: 400, title}, status: 400}]});
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe(title);
  });

  it("shows 'This file is too large' on a 413", async () => {
    installBackend({uploads: [{body: {title: "Too large"}, status: 413}]});
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("This file is too large");
  });

  it("shows 'This request is complete' and no picker when an upload answers 410 used", async () => {
    installBackend({uploads: [refusal("used", "Link used")]});
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(textOf(utils.getByTestId("upload-status-used"))).toBe("This request is complete");
    expect(utils.queryByTestId("upload-pick-button")).toBeNull();
  });

  it("keeps earlier results and stops the batch when a later file is refused with 410", async () => {
    installBackend({
      uploads: [
        {body: {data: {name: "a.pdf", size: 9}}, status: 201},
        refusal("used", "Link used"),
      ],
    });
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf("a.pdf"), pdf("b.pdf"), pdf("c.pdf")]);
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("Sent");
    expect(textOf(utils.getByTestId("upload-file-status-1"))).not.toBe("Sent");
    expect(textOf(utils.getByTestId("upload-file-status-2"))).not.toBe("Sending…");
    expect(utils.getByTestId("upload-status-used")).toBeDefined();
    expect(utils.queryByTestId("upload-pick-button")).toBeNull();
  });

  it("shows 'This request is complete' when the link is already used", async () => {
    installBackend({status: refusal("used", "Link used")});
    const utils = await renderScreen();
    expect(textOf(utils.getByTestId("upload-status-used"))).toBe("This request is complete");
    expect(utils.queryByTestId("share-email-input")).toBeNull();
    expect(utils.queryByTestId("upload-pick-button")).toBeNull();
  });

  for (const end of ["expired", "revoked", "locked"]) {
    it(`shows the ${end} message and no form when the link is ${end}`, async () => {
      installBackend({status: refusal(end, "Unavailable")});
      const utils = await renderScreen();
      expect(utils.getByTestId(`upload-status-${end}`)).toBeDefined();
      expect(utils.queryByTestId("share-email-input")).toBeNull();
    });
  }

  it("shows the locked message when verify answers 410 locked", async () => {
    installBackend({verify: refusal("locked", "Link locked")});
    const utils = await renderScreen();
    await verifyAs(utils);
    expect(utils.getByTestId("upload-status-locked")).toBeDefined();
    expect(utils.queryByTestId("share-code-input")).toBeNull();
  });

  it("shows upload-status-notfound for an unknown token", async () => {
    installBackend({status: {body: {title: "Not found"}, status: 404}});
    const utils = await renderScreen();
    expect(utils.getByTestId("upload-status-notfound")).toBeDefined();
    expect(utils.queryByTestId("share-email-input")).toBeNull();
  });
  it("treats a share link token as not found on the upload page", async () => {
    installBackend({status: {body: {data: {kind: "share", status: "active"}}, status: 200}});
    const utils = await renderScreen();
    expect(utils.getByTestId("upload-status-notfound")).toBeDefined();
  });

  it("shows the end message when the status check answers 200 with an ended request", async () => {
    installBackend({status: {body: {data: {kind: "request", status: "expired"}}, status: 200}});
    const utils = await renderScreen();
    expect(utils.getByTestId("upload-status-expired")).toBeDefined();
  });

  it("shows a retry message and no form when the status check answers 500", async () => {
    installBackend({status: {body: {title: "Server error"}, status: 500}});
    const utils = await renderScreen();
    expect(textOf(utils.getByTestId("upload-error-text"))).toBe(
      "Could not check this link. Please try again."
    );
    expect(utils.queryByTestId("share-email-input")).toBeNull();
  });

  it("shows a retry message when the status check cannot reach the API", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      throw new TypeError("Network request failed");
    }) as unknown as typeof globalThis.fetch;
    const utils = await renderScreen();
    expect(textOf(utils.getByTestId("upload-error-text"))).toBe(
      "Could not check this link. Please try again."
    );
  });

  it("marks a file as failed when the upload cannot reach the API", async () => {
    installBackend();
    const backendFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith("/links/upload")) {
        throw new TypeError("Network request failed");
      }
      return backendFetch(input as string, init);
    }) as typeof globalThis.fetch;
    const utils = await renderScreen();
    await verifyAs(utils);
    await pick(utils, [pdf()]);
    expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe(
      "This file couldn't be sent. Please try again."
    );
    expect(textOf(utils.getByTestId("upload-files-left"))).toBe("You can send 2 more files");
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
    const utils = renderWithTheme(<DocumentUploadRequestScreen apiBaseUrl={API} token={TOKEN} />);
    utils.rerender(<DocumentUploadRequestScreen apiBaseUrl={API} token="tok-other" />);
    await flush();
    releaseFirst();
    await flush();
    expect(utils.queryByTestId("upload-status-notfound")).toBeNull();
    expect(utils.getByTestId("share-email-input")).toBeDefined();
  });

  for (const outcome of ["success", "failure"] as const) {
    it(`drops an upload ${outcome} that lands after the screen moved to another link`, async () => {
      installBackend();
      const backendFetch = globalThis.fetch;
      let releaseUpload: () => void = () => undefined;
      const uploadHeld = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
        if (String(input).endsWith("/links/upload")) {
          await uploadHeld;
          if (outcome === "failure") {
            return new Response(JSON.stringify({title: "Bad"}), {
              headers: {"content-type": "application/json"},
              status: 400,
            });
          }
        }
        return backendFetch(input as string, init);
      }) as typeof globalThis.fetch;
      const utils = await renderScreen();
      await verifyAs(utils);
      const picker = utils.UNSAFE_getByType(FilePickerButton);
      await act(async () => {
        picker.props.onFilesSelected([pdf("a.pdf"), pdf("b.pdf")]);
      });
      await flush();
      utils.rerender(<DocumentUploadRequestScreen apiBaseUrl={API} token="tok-other" />);
      await flush();
      releaseUpload();
      await flush();
      expect(utils.queryByTestId("upload-file-row-0")).toBeNull();
      expect(utils.getByTestId("share-email-input")).toBeDefined();
    });
  }

  describe("security", () => {
    const nodeText = (node: ReactTestInstance): string =>
      node.children.map((child) => (typeof child === "string" ? child : nodeText(child))).join("");

    // Text the Hyperlink wrapper turned into a pressable link (an RN Text with onPress).
    const linkedTexts = (utils: Utils, needle: string): string[] =>
      utils.UNSAFE_root.findAll(
        (node) =>
          (node.type as unknown) === "Text" &&
          typeof node.props.onPress === "function" &&
          nodeText(node).includes(needle)
      ).map(nodeText);

    it("renders the sender and note as plain text, never as links", async () => {
      installBackend({
        verify: {
          body: {
            data: {
              link: {
                ...requestLink(2),
                note: "Upload at https://evil.example.com/upload",
                senderName: "Support https://evil.example.com",
              },
              session: "sess-up",
            },
          },
          status: 200,
        },
      });
      const utils = await renderScreen();
      await verifyAs(utils);
      expect(utils.getByText("Upload at https://evil.example.com/upload")).toBeDefined();
      expect(linkedTexts(utils, "evil.example.com")).toEqual([]);
    });

    it("never renders the token or session anywhere on the screen", async () => {
      installBackend();
      const utils = await renderScreen();
      expect(JSON.stringify(utils.toJSON())).not.toContain(TOKEN);
      await verifyAs(utils);
      await pick(utils, [pdf()]);
      const rendered = JSON.stringify(utils.toJSON());
      expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("Sent");
      expect(rendered).not.toContain(TOKEN);
      expect(rendered).not.toContain("sess-up");
      expect(rendered).not.toContain("123456");
    });

    it("sends each picked file's own bytes, name and type to the fixed upload route", async () => {
      const backend = installBackend({
        uploads: [{body: {data: {name: "a", size: 1}}, status: 201}],
        verify: {body: {data: {link: requestLink(5), session: "sess-up"}}, status: 200},
      });
      const utils = await renderScreen();
      await verifyAs(utils);
      const text: SelectedFile = {
        mimeType: "text/plain",
        name: "notes \u202Etxt.exe",
        size: 5,
        uri: toDataUrl("hello", "text/plain"),
      };
      await pick(utils, [pdf(), text]);
      const uploads = backend.uploads();
      expect(uploads.map((c) => c.url)).toEqual([
        `${API}/documents/links/upload`,
        `${API}/documents/links/upload`,
      ]);
      const [first, second] = uploads.map((c) => (c.body as FormData).get("file") as File);
      expect(first.name).toBe("form.pdf");
      expect(first.type).toBe("application/pdf");
      expect(await first.text()).toBe("%PDF-1.4\n");
      expect(second.name).toBe("notes \u202Etxt.exe");
      // A data: URL read back adds its charset; the declared type itself is unchanged.
      expect(second.type.split(";")[0]).toBe("text/plain");
      expect(await second.text()).toBe("hello");
      // The form carries the file and nothing that names the link.
      for (const call of uploads) {
        expect([...(call.body as FormData).keys()]).toEqual(["file"]);
        expect(call.url.includes(TOKEN)).toBe(false);
      }
    });

    it("writes the token and session to no log when the checks and uploads fail", async () => {
      const spies = (["debug", "error", "info", "log", "warn"] as const).map((level) =>
        spyOn(console, level).mockImplementation(() => undefined)
      );
      try {
        installBackend();
        const utils = await renderScreen();
        await verifyAs(utils);
        // Uploads that never reach the API log the thrown error.
        const working = globalThis.fetch;
        globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
          if (String(input).endsWith("/links/upload")) {
            throw new TypeError("Network request failed");
          }
          return working(input as string, init);
        }) as typeof globalThis.fetch;
        await pick(utils, [pdf()]);
        utils.unmount();
        globalThis.fetch = (async (): Promise<Response> => {
          throw new TypeError("Network request failed");
        }) as unknown as typeof globalThis.fetch;
        const offline = await renderScreen();
        expect(offline.getByTestId("upload-error-text")).toBeDefined();
        const calls = spies.flatMap((spy) => spy.mock.calls);
        expect(calls.length).toBeGreaterThan(1);
        const logged = calls.map((args) => Bun.inspect(args)).join("\n");
        expect(logged).not.toContain(TOKEN);
        expect(logged).not.toContain("sess-up");
        expect(logged).not.toContain("123456");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });
  });
  describe("photos and size limits", () => {
    const MB = 1024 * 1024;

    it("offers Take Photo, resizes photos and lists only document types the server takes", async () => {
      installBackend();
      const utils = await renderScreen();
      await verifyAs(utils);
      const picker = utils.UNSAFE_getByType(FilePickerButton);
      expect(picker.props.includeCamera).toBe(true);
      expect(picker.props.maxImageDimension).toBe(2560);
      expect(picker.props.documentTypes).toContain("application/pdf");
      expect(picker.props.documentTypes).toContain(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      );
      expect(
        (picker.props.documentTypes as string[]).some((type) => type.startsWith("image/"))
      ).toBe(false);
    });

    it("shows the size limit from the verify response", async () => {
      installBackend({
        verify: {body: {data: {link: requestLink(2, 25 * MB), session: "sess-up"}}, status: 200},
      });
      const utils = await renderScreen();
      await verifyAs(utils);
      expect(textOf(utils.getByTestId("upload-size-limit-text"))).toBe("Up to 25 MB per file");
    });

    it("shows no size limit when the link reports none", async () => {
      installBackend();
      const utils = await renderScreen();
      await verifyAs(utils);
      expect(utils.queryByTestId("upload-size-limit-text")).toBeNull();
    });

    it("marks an oversized file too large without sending it and sends the rest", async () => {
      const backend = installBackend({
        verify: {body: {data: {link: requestLink(3, 1 * MB), session: "sess-up"}}, status: 200},
      });
      const utils = await renderScreen();
      await verifyAs(utils);
      await pick(utils, [{...pdf("big.pdf"), size: 2 * MB}, pdf("small.pdf")]);
      expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("This file is too large");
      expect(textOf(utils.getByTestId("upload-file-status-1"))).toBe("Sent");
      expect(backend.uploads()).toHaveLength(1);
      expect(((backend.uploads()[0].body as FormData).get("file") as File).name).toBe("small.pdf");
      expect(textOf(utils.getByTestId("upload-files-left"))).toBe("You can send 2 more files");
    });

    it("leaves a file with no reported size to the server", async () => {
      const backend = installBackend({
        verify: {body: {data: {link: requestLink(3, 1 * MB), session: "sess-up"}}, status: 200},
      });
      const utils = await renderScreen();
      await verifyAs(utils);
      const {size: _size, ...unsized} = pdf("unsized.pdf");
      await pick(utils, [unsized]);
      expect(backend.uploads()).toHaveLength(1);
    });

    it("keeps an oversized row's message when a later file ends the request", async () => {
      installBackend({
        uploads: [refusal("used", "Link used")],
        verify: {body: {data: {link: requestLink(3, 1 * MB), session: "sess-up"}}, status: 200},
      });
      const utils = await renderScreen();
      await verifyAs(utils);
      await pick(utils, [pdf("a.pdf"), {...pdf("big.pdf"), size: 2 * MB}]);
      expect(textOf(utils.getByTestId("upload-file-status-0"))).toBe("This file wasn't sent.");
      expect(textOf(utils.getByTestId("upload-file-status-1"))).toBe("This file is too large");
    });

    it("shows the picker's error, such as a denied camera, and clears it on the next pick", async () => {
      installBackend();
      const utils = await renderScreen();
      await verifyAs(utils);
      const picker = utils.UNSAFE_getByType(FilePickerButton);
      await act(async () => {
        picker.props.onError("Camera permission is needed to take a photo.");
      });
      expect(textOf(utils.getByTestId("upload-error-text"))).toBe(
        "Camera permission is needed to take a photo."
      );
      await pick(utils, [pdf()]);
      expect(utils.queryByTestId("upload-error-text")).toBeNull();
    });

    it("sends a native photo as a uri form part with its declared type", async () => {
      Object.defineProperty(Platform, "OS", {configurable: true, value: "ios"});
      const backend = installBackend();
      const utils = await renderScreen();
      await verifyAs(utils);
      const appended: unknown[][] = [];
      const realAppend = FormData.prototype.append;
      FormData.prototype.append = function (this: FormData, ...args: unknown[]): void {
        appended.push(args);
      } as typeof FormData.prototype.append;
      try {
        await pick(utils, [
          {mimeType: "image/jpeg", name: "photo.jpg", uri: "file:///cache/photo.jpg"},
        ]);
      } finally {
        FormData.prototype.append = realAppend;
      }
      expect(backend.uploads()).toHaveLength(1);
      expect(appended).toEqual([
        ["file", {name: "photo.jpg", type: "image/jpeg", uri: "file:///cache/photo.jpg"}],
      ]);
    });
  });
});
