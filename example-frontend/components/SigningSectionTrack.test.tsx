import {describe, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {fireEvent, render, waitFor} from "@testing-library/react-native";
import {assert} from "chai";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";
import type {ReactTestInstance} from "react-test-renderer";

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

interface Fixture {
  envelopeStatus: string;
  participants: {deliveryFailed?: boolean; id: string; name?: string; signed: boolean}[];
  retrying?: boolean;
  failResend?: boolean;
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}, status});

const renderTracker = (fixture: Fixture) => {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({body: init?.body ? JSON.parse(String(init.body)) : undefined, method, path});
    if (path === "/signing/mine") {
      return jsonResponse(200, {
        data: [
          {
            id: "env1",
            pageCount: 1,
            participantCount: fixture.participants.length,
            revision: 3,
            status: fixture.envelopeStatus,
          },
          {id: "drf1", pageCount: 1, participantCount: 1, revision: 1, status: "draft"},
        ],
      });
    }
    if (path === "/signing/env1/status") {
      return jsonResponse(200, {
        data: {
          participants: fixture.participants,
          retrying: fixture.retrying ?? false,
          status: fixture.envelopeStatus,
        },
      });
    }
    if (path === "/signing/env1/void" && method === "POST") {
      fixture.envelopeStatus = "voided";
      return jsonResponse(200, {data: {status: "voided"}});
    }
    if (path === "/signing/env1/resend" && fixture.failResend) {
      return jsonResponse(502, {title: "The code could not be sent. Try again."});
    }
    return jsonResponse(200, {data: {status: fixture.envelopeStatus}});
  }) as unknown as typeof fetch;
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
  return {calls, view};
};

// Sibling suites (NotificationCenter.test.tsx) replace @terreno/ui with host stand-ins through
// Bun's process-global mock.module, and those stand-ins have no press handler. Firing `click`
// reaches the Button's own onClick prop with either the real component or the stand-in.
const press = (element: ReactTestInstance): void => {
  fireEvent(element, "click");
};

// Concatenates every string rendered under an element, so assertions do not depend on how
// the row splits its text across components.
const textOf = (element: ReactTestInstance | string): string => {
  if (typeof element === "string") {
    return element;
  }
  return element.children.map((child) => textOf(child)).join(" ");
};

const openTracker = async (view: ReturnType<typeof renderTracker>["view"]): Promise<void> => {
  await waitFor(() => assert.exists(view.getByTestId("signing-open-button-env1")));
  press(view.getByTestId("signing-open-button-env1"));
  await waitFor(() => assert.exists(view.getByTestId("signing-track")));
};

const PENDING_AND_SIGNED = [
  {id: "p1", name: "Alex Lee", signed: true},
  {id: "p2", name: "Jo Ray", signed: false},
];

describe("SigningSection sender tracking", () => {
  it("offers to open a sent request but keeps Resume for drafts only", async (): Promise<void> => {
    const {view} = renderTracker({envelopeStatus: "sent", participants: PENDING_AND_SIGNED});
    await waitFor(() => assert.exists(view.getByTestId("signing-open-button-env1")));
    assert.isNull(view.queryByTestId("signing-open-button-drf1"));
    assert.exists(view.getByTestId("signing-resume-button"));
  });

  it("shows each recipient as signed or pending with no premature download", async (): Promise<void> => {
    const {view} = renderTracker({envelopeStatus: "sent", participants: PENDING_AND_SIGNED});
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-recipient-p1-status")));
    assert.match(
      JSON.stringify(view.getByTestId("signing-recipient-p1-status").props.children),
      /signed/i
    );
    assert.match(
      JSON.stringify(view.getByTestId("signing-recipient-p2-status").props.children),
      /pending/i
    );
    assert.isNull(view.queryByTestId("signing-download-final-button"));
    assert.isNull(view.queryByTestId("signing-download-receipt-button"));
    assert.isNull(view.queryByTestId("signing-export-button"));
  });

  it("names each recipient on their row so the sender sees who is still pending", async (): Promise<void> => {
    const {view} = renderTracker({envelopeStatus: "sent", participants: PENDING_AND_SIGNED});
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-recipient-p1")));
    const signedRow = textOf(view.getByTestId("signing-recipient-p1"));
    const pendingRow = textOf(view.getByTestId("signing-recipient-p2"));
    assert.include(signedRow, "Alex Lee");
    assert.match(signedRow, /signed/i);
    assert.notInclude(signedRow, "Jo Ray");
    assert.include(pendingRow, "Jo Ray");
    assert.notInclude(pendingRow, "Alex Lee");
    assert.notMatch(textOf(view.getByTestId("signing-track")), /Recipient \d/);
  });

  it("offers resend only for recipients who have not signed", async (): Promise<void> => {
    const {view} = renderTracker({envelopeStatus: "sent", participants: PENDING_AND_SIGNED});
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-resend-p2-button")));
    assert.isNull(view.queryByTestId("signing-resend-p1-button"));
    assert.exists(view.getByTestId("signing-void-button"));
  });

  it("resends to the chosen recipient through the resend action", async (): Promise<void> => {
    const {calls, view} = renderTracker({
      envelopeStatus: "sent",
      participants: PENDING_AND_SIGNED,
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-resend-p2-button")));
    press(view.getByTestId("signing-resend-p2-button"));
    await waitFor(() =>
      assert.isTrue(
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.path === "/signing/env1/resend" &&
            JSON.stringify(c.body) === JSON.stringify({participantId: "p2"})
        )
      )
    );
  });

  it("shows the failure when a resend is not delivered and keeps the retry", async (): Promise<void> => {
    const {view} = renderTracker({
      envelopeStatus: "sent",
      failResend: true,
      participants: PENDING_AND_SIGNED,
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-resend-p2-button")));
    press(view.getByTestId("signing-resend-p2-button"));
    await waitFor(() => assert.exists(view.getByTestId("signing-error")));
    assert.exists(view.getByTestId("signing-resend-p2-button"));
  });

  it("shows finalizing as in progress with no download yet", async (): Promise<void> => {
    const {view} = renderTracker({
      envelopeStatus: "finalizing",
      participants: [
        {id: "p1", signed: true},
        {id: "p2", signed: true},
      ],
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-track-finalizing")));
    assert.isNull(view.queryByTestId("signing-download-final-button"));
    assert.isNull(view.queryByTestId("signing-export-button"));
  });

  it("lets the sender download the final copy, the receipt and the evidence once completed", async (): Promise<void> => {
    const {calls, view} = renderTracker({
      envelopeStatus: "completed",
      participants: [
        {id: "p1", signed: true},
        {id: "p2", signed: true},
      ],
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-download-final-button")));
    assert.isNull(view.queryByTestId("signing-resend-p1-button"));
    assert.isNull(view.queryByTestId("signing-void-button"));
    press(view.getByTestId("signing-download-final-button"));
    await waitFor(() =>
      assert.isTrue(
        calls.some(
          (c) =>
            c.path === "/signing/env1/retrieve" &&
            JSON.stringify(c.body) === JSON.stringify({kind: "final"})
        )
      )
    );
    press(view.getByTestId("signing-export-button"));
    await waitFor(() =>
      assert.isTrue(
        calls.some(
          (c) =>
            c.path === "/signing/env1/retrieve" &&
            JSON.stringify(c.body) === JSON.stringify({kind: "evidence"})
        )
      )
    );
    assert.exists(view.getByTestId("signing-download-receipt-button"));
  });

  it("offers no actions on a voided request", async (): Promise<void> => {
    const {view} = renderTracker({envelopeStatus: "voided", participants: PENDING_AND_SIGNED});
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-track-status")));
    assert.isNull(view.queryByTestId("signing-resend-p2-button"));
    assert.isNull(view.queryByTestId("signing-void-button"));
    assert.isNull(view.queryByTestId("signing-download-final-button"));
    assert.isNull(view.queryByTestId("signing-export-button"));
  });

  it("flags a recipient whose invitation mail failed and keeps resend available", async (): Promise<void> => {
    const {calls, view} = renderTracker({
      envelopeStatus: "sent",
      participants: [
        {id: "p1", signed: true},
        {deliveryFailed: true, id: "p2", signed: false},
      ],
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-recipient-p2-delivery-failed")));
    assert.isNull(view.queryByTestId("signing-recipient-p1-delivery-failed"));
    press(view.getByTestId("signing-resend-p2-button"));
    await waitFor(() =>
      assert.isTrue(calls.some((c) => c.method === "POST" && c.path === "/signing/env1/resend"))
    );
  });

  it("shows no failed-delivery flag when every invitation was delivered", async (): Promise<void> => {
    const {view} = renderTracker({envelopeStatus: "sent", participants: PENDING_AND_SIGNED});
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-recipient-p2-status")));
    assert.isNull(view.queryByTestId("signing-recipient-p2-delivery-failed"));
  });

  it("shows retrying while finalization is retried, with no download", async (): Promise<void> => {
    const {view} = renderTracker({
      envelopeStatus: "finalizing",
      participants: [
        {id: "p1", signed: true},
        {id: "p2", signed: true},
      ],
      retrying: true,
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-track-retrying")));
    assert.isNull(view.queryByTestId("signing-download-final-button"));
    assert.isNull(view.queryByTestId("signing-export-button"));
  });

  it("does not show retrying for a plain finalizing request", async (): Promise<void> => {
    const {view} = renderTracker({
      envelopeStatus: "finalizing",
      participants: [
        {id: "p1", signed: true},
        {id: "p2", signed: true},
      ],
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-track-finalizing")));
    assert.isNull(view.queryByTestId("signing-track-retrying"));
  });

  it("voids only after confirmation, then shows the voided status", async (): Promise<void> => {
    const {calls, view} = renderTracker({
      envelopeStatus: "sent",
      participants: PENDING_AND_SIGNED,
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-void-button")));
    press(view.getByTestId("signing-void-button"));
    assert.exists(view.getByTestId("signing-void-confirm-button"));
    assert.isFalse(calls.some((c) => c.path === "/signing/env1/void"));
    press(view.getByTestId("signing-void-confirm-button"));
    await waitFor(() =>
      assert.isTrue(calls.some((c) => c.method === "POST" && c.path === "/signing/env1/void"))
    );
    await waitFor(() =>
      assert.match(
        JSON.stringify(view.getByTestId("signing-track-status").props.children),
        /voided/i
      )
    );
    assert.isNull(view.queryByTestId("signing-void-button"));
    assert.isNull(view.queryByTestId("signing-resend-p2-button"));
  });

  it("keeps the request when the sender backs out of voiding", async (): Promise<void> => {
    const {calls, view} = renderTracker({
      envelopeStatus: "sent",
      participants: PENDING_AND_SIGNED,
    });
    await openTracker(view);
    await waitFor(() => assert.exists(view.getByTestId("signing-void-button")));
    press(view.getByTestId("signing-void-button"));
    press(view.getByTestId("signing-void-cancel-button"));
    assert.exists(view.getByTestId("signing-void-button"));
    assert.isNull(view.queryByTestId("signing-void-confirm-button"));
    assert.isFalse(calls.some((c) => c.path === "/signing/env1/void"));
    assert.exists(view.getByTestId("signing-resend-p2-button"));
  });
});
