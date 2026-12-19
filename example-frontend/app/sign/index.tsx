import {baseUrl} from "@terreno/syncdb/config";
import {
  Box,
  Button,
  Heading,
  Review,
  type ReviewFinishInput,
  Spinner,
  Text,
  TextField,
} from "@terreno/ui";
import * as Linking from "expo-linking";
import type React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {Platform} from "react-native";

import {
  declineRequest,
  fetchFinalCopy,
  GuestApiError,
  type GuestIdentity,
  type GuestReview,
  isInvitationShape,
  loadReview,
  recoverLink,
  requestCode,
  submitSignature,
  verifyCode,
} from "@/store/signingGuestClient";
import {createNativeGuestClient, extractInvitation} from "@/store/signingNativeClient";
import {shareSignedCopy} from "@/store/signingShare";

type Stage =
  | "request"
  | "code"
  | "loading"
  | "unavailable"
  | "review"
  | "done"
  | "declined"
  | "expired";

const newRequestId = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `req-${Math.random().toString(36).slice(2)}-${Date.now()}`;

const saveBlob = (blob: Blob): void => {
  if (Platform.OS !== "web") {
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "signed-document.pdf";
  link.click();
  URL.revokeObjectURL(url);
};

// The invitation is a secret carried in the URL fragment, which browsers never send to a server or
// in a Referer. Read it once, then scrub it from the address bar and history entry.
const takeInvitationFromFragment = (): string => {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return "";
  }
  const fragment = window.location.hash.replace(/^#/, "");
  if (fragment.length > 0) {
    window.history.replaceState(null, "", window.location.pathname);
  }
  return fragment;
};

// Web keeps the session in an HttpOnly cookie. A phone cannot, so it holds a PKCE-bound bearer in
// memory and reaches the same routes through this one shape.
interface GuestApi {
  decline: (who: GuestIdentity, requestId: string) => Promise<unknown>;
  fetchFinal: (who: GuestIdentity) => Promise<Blob | Uint8Array>;
  loadReview: (who: GuestIdentity) => Promise<GuestReview>;
  recover: (invitation: string) => Promise<void>;
  requestCode: (invitation: string) => Promise<void>;
  sign: (
    who: GuestIdentity,
    input: Parameters<typeof submitSignature>[1]
  ) => Promise<{status: string}>;
  verify: (invitation: string, code: string) => Promise<GuestIdentity>;
}

const webApi: GuestApi = {
  decline: declineRequest,
  fetchFinal: fetchFinalCopy,
  loadReview,
  recover: recoverLink,
  requestCode,
  sign: submitSignature,
  verify: verifyCode,
};

const createNativeApi = (): GuestApi => {
  const client = createNativeGuestClient({baseUrl});
  return {
    decline: (_who, id) => client.decline(id),
    fetchFinal: () => client.fetchFinalCopy(),
    loadReview: () => client.loadReview(),
    recover: (invitation) => client.recoverLink(invitation),
    requestCode: (invitation) => client.requestCode(invitation),
    sign: (_who, input) => client.sign(input),
    verify: (invitation, code) => client.verifyCode(invitation, code),
  };
};

const shareFromCache = async (bytes: Uint8Array): Promise<void> => {
  const [{File, Paths}, Sharing] = await Promise.all([
    import("expo-file-system"),
    import("expo-sharing"),
  ]);
  await shareSignedCopy({
    bytes,
    cacheDir: Paths.cache.uri,
    ports: {
      deleteFile: async (uri) => {
        const file = new File(uri);
        if (file.exists) {
          file.delete();
        }
      },
      share: (uri, options) =>
        Sharing.shareAsync(uri, {mimeType: options.mimeType, UTI: "com.adobe.pdf"}),
      writeFile: async (uri, data) => {
        new File(uri).write(data);
      },
    },
  });
};

const Shell: React.FC<{children: React.ReactNode; testID: string; title: string}> = ({
  children,
  testID,
  title,
}) => (
  <Box alignSelf="center" gap={4} maxWidth={640} padding={4} scroll testID={testID} width="100%">
    <Heading size="lg">{title}</Heading>
    {children}
  </Box>
);

const SignGuestScreen: React.FC = () => {
  // Lazy state keeps the secret across re-renders after the fragment has been scrubbed.
  const [webInvitation, setWebInvitation] = useState<string>(takeInvitationFromFragment);
  // On a phone the link arrives through the OS (universal link or app scheme), possibly after
  // first render. The latest valid invitation wins, so opening a recovery link replaces an old one.
  const linkUrl = Linking.useLinkingURL();
  const [nativeInvitation, setNativeInvitation] = useState<string>("");
  const invitation = Platform.OS === "web" ? webInvitation : nativeInvitation;
  const api = useMemo<GuestApi>(() => (Platform.OS === "web" ? webApi : createNativeApi()), []);
  const [stage, setStage] = useState<Stage>(isInvitationShape(invitation) ? "request" : "expired");
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | undefined>();
  const [identity, setIdentity] = useState<GuestIdentity | undefined>();
  const [reviewData, setReviewData] = useState<GuestReview | undefined>();
  const [isBusy, setIsBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | undefined>();
  const [isFinal, setIsFinal] = useState(false);
  const [isRecoverySent, setIsRecoverySent] = useState(false);
  // One request id per signing attempt, so a retry or double press is the same decision.
  const requestId = useRef<string>(newRequestId());
  const inFlight = useRef(false);

  // Puts the flow back at its first step for a link that arrived after this screen was shown.
  const restartFlow = useCallback((): void => {
    setCode("");
    setCodeError(undefined);
    setErrorText(undefined);
    setIdentity(undefined);
    setReviewData(undefined);
    setIsRecoverySent(false);
    setStage("request");
  }, []);

  // A newly opened invitation link restarts the flow with a clean session on this device.
  useEffect(() => {
    if (Platform.OS === "web" || !linkUrl) {
      return;
    }
    const found = extractInvitation(linkUrl);
    if (!found) {
      return;
    }
    setNativeInvitation(found);
    restartFlow();
  }, [linkUrl, restartFlow]);

  // In a browser, opening another invitation in this tab only changes the fragment, which does
  // not reload the page. Take the new link (scrubbing it) and restart, as a fresh load would.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") {
      return;
    }
    const handleHashChange = (): void => {
      const found = takeInvitationFromFragment();
      if (!isInvitationShape(found)) {
        return;
      }
      setWebInvitation(found);
      restartFlow();
    };
    window.addEventListener("hashchange", handleHashChange);
    return (): void => window.removeEventListener("hashchange", handleHashChange);
  }, [restartFlow]);

  const handleRequestCode = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    setCodeError(undefined);
    try {
      await api.requestCode(invitation);
      setStage("code");
    } catch (error) {
      console.warn("Could not request a signing code", error);
      setStage("expired");
    } finally {
      setIsBusy(false);
    }
  }, [api, invitation]);

  // Loads the spots and every frozen page. The review opens only once all of it is here, so
  // nobody signs a document they could not see; a failure offers a retry instead.
  const loadDocument = useCallback(
    async (who: GuestIdentity, {quiet = false}: {quiet?: boolean} = {}): Promise<void> => {
      if (!quiet) {
        setStage("loading");
      }
      try {
        setReviewData(await api.loadReview(who));
        setStage("review");
      } catch (error) {
        if (error instanceof GuestApiError && error.status === 401) {
          setStage("expired");
          return;
        }
        console.warn("Could not load the document to review", error);
        setReviewData(undefined);
        setStage("unavailable");
      }
    },
    [api]
  );

  const handleVerify = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    setCodeError(undefined);
    let who: GuestIdentity;
    try {
      who = await api.verify(invitation, code.trim());
    } catch (error) {
      console.warn("Could not verify the signing code", error);
      setCodeError("That code is not valid. Check it or request a new one.");
      setIsBusy(false);
      return;
    }
    setIdentity(who);
    await loadDocument(who);
    setIsBusy(false);
  }, [api, code, invitation, loadDocument]);

  const handleRetryDocument = useCallback(async (): Promise<void> => {
    if (!identity) {
      return;
    }
    setIsBusy(true);
    await loadDocument(identity);
    setIsBusy(false);
  }, [identity, loadDocument]);

  // A page that would not display is fetched again without discarding the marks already made.
  const handleReloadPages = useCallback((): void => {
    if (identity) {
      void loadDocument(identity, {quiet: true});
    }
  }, [identity, loadDocument]);

  const handleFinish = useCallback(
    async (input: ReviewFinishInput): Promise<void> => {
      if (!identity || !reviewData || inFlight.current) {
        return;
      }
      inFlight.current = true;
      setIsBusy(true);
      setErrorText(undefined);
      try {
        const result = await api.sign(identity, {
          ...input,
          digest: reviewData.digest,
          previewDigest: reviewData.previewDigest,
          requestId: requestId.current,
        });
        setIsFinal(result.status === "completed");
        setStage("done");
      } catch (error) {
        if (error instanceof GuestApiError && error.status === 401) {
          setStage("expired");
        } else {
          console.warn("Could not finish signing", error);
          setErrorText(
            error instanceof GuestApiError ? error.message : "Signing failed. Try again."
          );
        }
      } finally {
        inFlight.current = false;
        setIsBusy(false);
      }
    },
    [api, identity, reviewData]
  );

  const handleDecline = useCallback(async (): Promise<void> => {
    if (!identity || inFlight.current) {
      return;
    }
    inFlight.current = true;
    setIsBusy(true);
    try {
      await api.decline(identity, requestId.current);
      setStage("declined");
    } catch (error) {
      if (error instanceof GuestApiError && error.status === 401) {
        setStage("expired");
      } else {
        setErrorText("Declining failed. Try again.");
      }
    } finally {
      inFlight.current = false;
      setIsBusy(false);
    }
  }, [api, identity]);

  const handleRecover = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    try {
      await api.recover(invitation);
    } catch (error) {
      console.warn("Recover request failed", error);
    } finally {
      // The answer never says whether the link matched anyone.
      setIsRecoverySent(true);
      setIsBusy(false);
    }
  }, [api, invitation]);

  const handleDownload = useCallback(async (): Promise<void> => {
    if (!identity) {
      return;
    }
    try {
      const copy = await api.fetchFinal(identity);
      if (copy instanceof Uint8Array) {
        await shareFromCache(copy);
      } else {
        saveBlob(copy);
      }
    } catch (error) {
      console.warn("Could not download the final copy", error);
      setErrorText("The final copy is not available yet.");
    }
  }, [api, identity]);

  if (stage === "expired") {
    return (
      <Shell testID="sign-expired-root" title="This link has expired">
        <Text>
          Request a new link and we will email it to the address this request was sent to.
        </Text>
        {isRecoverySent ? (
          <Text testID="sign-recover-sent">
            If this request is still open, a fresh link is on its way.
          </Text>
        ) : (
          <Button
            loading={isBusy}
            onClick={handleRecover}
            testID="sign-recover-button"
            text="Email me a new link"
          />
        )}
      </Shell>
    );
  }

  if (stage === "declined") {
    return (
      <Shell testID="sign-declined-root" title="You declined to sign">
        <Text>The request is closed. The sender has been told.</Text>
      </Shell>
    );
  }

  if (stage === "done") {
    return (
      <Shell testID="sign-done-root" title="You have signed">
        {isFinal ? (
          <>
            <Text>Everyone has signed. Keep a copy of the final document.</Text>
            <Button
              onClick={handleDownload}
              testID="sign-download-button"
              text={Platform.OS === "web" ? "Download final copy" : "Share signed copy"}
            />
          </>
        ) : (
          <Text testID="sign-pending-copy">
            Your signature is recorded. The final copy will be emailed to you when everyone has
            signed.
          </Text>
        )}
        {Boolean(errorText) && <Text color="error">{errorText}</Text>}
      </Shell>
    );
  }

  if (stage === "loading") {
    return (
      <Shell testID="sign-loading-root" title="Loading the document">
        <Spinner />
      </Shell>
    );
  }

  if (stage === "unavailable") {
    return (
      <Shell testID="sign-document-error-root" title="The document could not be loaded">
        <Text>
          You can sign only after every page is shown. Check your connection and try again.
        </Text>
        <Button
          loading={isBusy}
          onClick={handleRetryDocument}
          testID="sign-document-retry-button"
          text="Try again"
        />
      </Shell>
    );
  }

  if (stage === "review" && reviewData) {
    return (
      <Box alignSelf="center" maxWidth={640} scroll width="100%">
        <Review
          assignments={reviewData.assignments}
          disclosureText={
            reviewData.disclosure
              ? `${reviewData.disclosure.text} ${reviewData.intent ?? ""} (Disclosure version ${reviewData.disclosure.version})`
              : undefined
          }
          errorText={errorText}
          isSubmitting={isBusy}
          onDecline={handleDecline}
          onFinish={handleFinish}
          onReloadPages={handleReloadPages}
          pages={reviewData.pages}
          requirePageImages
        />
      </Box>
    );
  }

  if (stage === "code") {
    return (
      <Shell testID="sign-code-root" title="Enter your code">
        <Text>We emailed a six-digit code to the address this request was sent to.</Text>
        <TextField
          errorText={codeError}
          onChange={setCode}
          testID="sign-code-input"
          title="Code"
          value={code}
        />
        {Boolean(codeError) && (
          <Text color="error" testID="sign-code-error">
            {codeError}
          </Text>
        )}
        <Button
          disabled={code.trim().length === 0}
          loading={isBusy}
          onClick={handleVerify}
          testID="sign-verify-button"
          text="Verify"
        />
      </Shell>
    );
  }

  return (
    <Shell testID="sign-request-root" title="Sign a document">
      <Text>
        You were asked to sign a document. We will email a one-time code to confirm it is you.
      </Text>
      <Button
        loading={isBusy}
        onClick={handleRequestCode}
        testID="sign-request-code-button"
        text="Email me a code"
      />
      {isBusy && <Spinner />}
    </Shell>
  );
};

export default SignGuestScreen;
