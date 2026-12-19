import {afterEach, describe, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {fireEvent, render} from "@testing-library/react-native";
import {assert} from "chai";
import type React from "react";
import type {ReactNode} from "react";
import {Platform} from "react-native";
import {SafeAreaProvider} from "react-native-safe-area-context";
import {SigningSection} from "./SigningSection";

const METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};
const session = {
  getSession: async (): Promise<null> => null,
  signOut: async (): Promise<void> => {},
};

interface Call {
  body: unknown;
  method: string;
  path: string;
}

const originalOS = Platform.OS;
const originalFetch = globalThis.fetch;
afterEach(() => {
  Object.assign(Platform, {OS: originalOS});
  globalThis.fetch = originalFetch;
});

const renderEditor = ({
  failSave = false,
  failSend = false,
  failPage = false,
  failUpload = false,
} = {}) => {
  Object.assign(Platform, {OS: "web"});
  const calls: Call[] = [];
  let revision = 3;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input instanceof Request ? input.url : input), "http://localhost")
      .pathname;
    calls.push({
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      method: init?.method ?? "GET",
      path,
    });
    const ok = (data: unknown) => Response.json({data});
    switch (path) {
      case "/signing/mine":
        return ok([{id: "env", pageCount: 1, participantCount: 0, revision, status: "draft"}]);
      case "/signing/env/draft":
        return ok({
          pages: [{height: 800, width: 600}],
          participants: [],
          revision,
          spots: [],
          status: "draft",
        });
      case "/signing/env/retrieve":
        return new Response("page", {status: failPage ? 500 : 200});
      case "/signing/start":
        return ok({id: "env"});
      case "/signing/env/upload":
        return new Response(null, {status: failUpload ? 422 : 200});
      case "/signing/env/prepare":
        return ok({revision});
      case "/signing/env/saveDraft":
        return failSave
          ? Response.json({title: "Stale revision"}, {status: 409})
          : ok({revision: ++revision});
      case "/signing/env/send":
        return failSend
          ? Response.json({title: "Cannot invite"}, {status: 400})
          : ok({status: "sent"});
      default:
        throw new Error(path);
    }
  }) as typeof fetch;
  globalThis.fetch = fetchImpl;
  const client = createApiClient({baseUrl: "http://localhost:4000", fetchImpl});
  const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
    <SessionProvider source={session}>
      <ApiClientProvider client={client}>
        <TerrenoProvider>
          <SafeAreaProvider initialMetrics={METRICS}>{children}</SafeAreaProvider>
        </TerrenoProvider>
      </ApiClientProvider>
    </SessionProvider>
  );
  const view = render(<SigningSection allowUpload />, {wrapper: Wrapper});
  const press = (id: string): void => {
    fireEvent(view.getByTestId(`signing-${id}-button`), "click");
  };
  const recipient = (index: number, name: string, email: string): void => {
    press("add-recipient");
    fireEvent(view.getByTestId(`signing-recipient-${index}-name-input`), "changeText", name);
    fireEvent(view.getByTestId(`signing-recipient-${index}-email-input`), "changeText", email);
  };
  const resume = async (): Promise<void> => {
    await view.findByTestId("signing-resume-button");
    press("resume");
    await view.findByTestId("signing-review-button");
  };
  return {calls, press, recipient, resume, view};
};

describe("Signing editor", () => {
  it("saves a signature and sends the latest revision", async () => {
    const {calls, view, press, recipient, resume} = renderEditor();
    await resume();
    recipient(0, " Alex ", " a@example.com ");
    press("add-signature");
    press("save-draft");
    await view.findByTestId("signing-saved-text");
    press("review");
    press("edit");
    press("review");
    press("send");
    await view.findByTestId("signing-locked");
    assert.isNull(view.queryByTestId("signing-save-draft-button"));
    assert.deepEqual(calls.find((c) => c.path.endsWith("/send"))?.body, {revision: 5});
    press("close");
    assert.exists(view.getByTestId("signing-resume-button"));
  });
  it("requires distinct recipients and a signature for each, removing associated fields with a recipient", async () => {
    const {view, press, recipient, resume} = renderEditor();
    await resume();
    press("add-signature");
    assert.exists(view.getByText("Add a recipient before placing fields"));
    press("review");
    assert.exists(view.getByText("Add at least one recipient"));
    recipient(0, "Alex", "a@example.com");
    press("review");
    assert.exists(view.getByText("Alex needs at least one signature field"));
    press("add-signature");
    recipient(1, "Bob", "invalid");
    press("review");
    assert.exists(view.getByText("Every recipient needs a name and a valid email"));
    const email = view.getByTestId("signing-recipient-1-email-input");
    fireEvent.changeText(email, "A@example.com");
    press("review");
    assert.exists(view.getByText("Each recipient needs a different email"));
    fireEvent.changeText(email, "b@example.com");
    press("add-signature");
    press("review");
    assert.exists(view.getByText("Bob needs at least one signature field"));
    const select = view.root.findAllByType("select")[1];
    fireEvent(select, "change", {target: {value: select.findAllByType("option")[1].props.value}});
    press("review");
    assert.exists(view.getByText("Bob · b@example.com · 1 fields"));
    press("edit");
    press("recipient-1-remove");
    press("spot-remove");
    assert.isNull(view.queryByTestId("signing-spot-remove-button"));
  });
  it("uploads PDF bytes and prepares before opening the editor", async () => {
    const {view, calls} = renderEditor();
    await view.findByTestId("signing-resume-button");
    const pdf = new File(["%PDF"], "doc.pdf");
    fireEvent(view.root.findByType("input"), "change", {target: {files: [pdf]}});
    await view.findByTestId("signing-review-button");
    assert.deepEqual(
      calls.find((c) => c.path.endsWith("/upload")),
      {body: await pdf.arrayBuffer(), method: "PUT", path: "/signing/env/upload"}
    );
    assert.deepEqual(calls.find((c) => c.path.endsWith("/prepare"))?.body, {revision: 0});
  });
  it("reports a rejected PDF without preparing it", async () => {
    const {view, calls} = renderEditor({failUpload: true});
    await view.findByTestId("signing-resume-button");
    fireEvent(view.root.findByType("input"), "change", {
      target: {files: [new File(["bad"], "doc.pdf")]},
    });
    await view.findByText("That file is not a PDF");
    assert.isFalse(calls.some((c) => c.path.endsWith("/prepare")));
  });
  it("keeps the list available if a page cannot load", async () => {
    const {view, press} = renderEditor({failPage: true});
    await view.findByTestId("signing-resume-button");
    press("resume");
    await view.findByText("Could not load page 1");
    assert.exists(view.getByTestId("signing-resume-button"));
  });
  for (const failSave of [true, false]) {
    it(`keeps review open after ${failSave ? "save" : "send"} fails`, async () => {
      const {view, press, recipient, resume, calls} = renderEditor({failSave, failSend: !failSave});
      await resume();
      recipient(0, "Alex", "a@example.com");
      press("add-signature");
      press("review");
      press("send");
      await view.findByTestId("signing-error");
      assert.exists(view.getByTestId("signing-edit-button"));
      assert.equal(
        calls.some((c) => c.path.endsWith("/send")),
        !failSave
      );
    });
  }
});
