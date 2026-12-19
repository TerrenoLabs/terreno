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
import type React from "react";
import {useCallback, useRef, useState} from "react";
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

type Stage = "request" | "code" | "review" | "done" | "declined" | "expired";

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
  const [invitation] = useState<string>(takeInvitationFromFragment);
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

  const handleRequestCode = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    setCodeError(undefined);
    try {
      await requestCode(invitation);
      setStage("code");
    } catch (error) {
      console.warn("Could not request a signing code", error);
      setStage("expired");
    } finally {
      setIsBusy(false);
    }
  }, [invitation]);

  const handleVerify = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    setCodeError(undefined);
    try {
      const who = await verifyCode(invitation, code.trim());
      const data = await loadReview(who);
      setIdentity(who);
      setReviewData(data);
      setStage("review");
    } catch (error) {
      console.warn("Could not verify the signing code", error);
      setCodeError("That code is not valid. Check it or request a new one.");
    } finally {
      setIsBusy(false);
    }
  }, [code, invitation]);

  const handleFinish = useCallback(
    async (input: ReviewFinishInput): Promise<void> => {
      if (!identity || !reviewData || inFlight.current) {
        return;
      }
      inFlight.current = true;
      setIsBusy(true);
      setErrorText(undefined);
      try {
        const result = await submitSignature(identity, {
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
    [identity, reviewData]
  );

  const handleDecline = useCallback(async (): Promise<void> => {
    if (!identity || inFlight.current) {
      return;
    }
    inFlight.current = true;
    setIsBusy(true);
    try {
      await declineRequest(identity, requestId.current);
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
  }, [identity]);

  const handleRecover = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    try {
      await recoverLink(invitation);
    } catch (error) {
      console.warn("Recover request failed", error);
    } finally {
      // The answer never says whether the link matched anyone.
      setIsRecoverySent(true);
      setIsBusy(false);
    }
  }, [invitation]);

  const handleDownload = useCallback(async (): Promise<void> => {
    if (!identity) {
      return;
    }
    try {
      saveBlob(await fetchFinalCopy(identity));
    } catch (error) {
      console.warn("Could not download the final copy", error);
      setErrorText("The final copy is not available yet.");
    }
  }, [identity]);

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
            {Platform.OS === "web" && (
              <Button
                onClick={handleDownload}
                testID="sign-download-button"
                text="Download final copy"
              />
            )}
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

  if (stage === "review" && reviewData) {
    return (
      <Box alignSelf="center" maxWidth={640} scroll width="100%">
        <Review
          assignments={reviewData.assignments}
          errorText={errorText}
          isSubmitting={isBusy}
          onDecline={handleDecline}
          onFinish={handleFinish}
          pages={reviewData.pages}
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
