import {apiFetch, isApiError} from "@terreno/syncdb/api";
import {Box, Button, Text, TextField} from "@terreno/ui";
import React, {useCallback, useState} from "react";

export interface VerifiedLink {
  contentType?: string;
  downloadsLeft?: number | null;
  expiresAt?: string;
  fileName?: string;
  filesLeft?: number | null;
  /** Request links: the largest file, in bytes, the server accepts per upload. */
  maxFileSize?: number | null;
  note?: string | null;
  senderName?: string;
  size?: number;
}

export interface VerifiedAccess {
  link: VerifiedLink;
  session: string;
}

interface LinkVerificationStepsProps {
  apiBaseUrl: string;
  onLocked: (refusal?: string) => void;
  onVerified: (access: VerifiedAccess) => void;
  token: string;
}

const SENT_MESSAGE = "If that address matches, we sent a code. It expires in 10 minutes.";

/** The refusal status (`expired`, `revoked`, ...) a 410 answer carries in `meta.status`. */
export const refusalOf = (error: {data: {meta?: Record<string, unknown>}}): string | undefined => {
  const status = error.data.meta?.status;
  return typeof status === "string" ? status : undefined;
};

/** Posts the token in the body, so the secret never appears in a URL or a server log. */
export const postLinkJson = async ({
  apiBaseUrl,
  body,
  path,
}: {
  apiBaseUrl: string;
  body: Record<string, unknown>;
  path: string;
}): Promise<{data: unknown; refusal?: string; status: number}> => {
  try {
    const {response, result} = await apiFetch({
      body,
      method: "POST",
      parseAs: "json",
      url: `${apiBaseUrl}/document-links/access/${path}`,
    });
    return {data: (result as {data?: unknown} | null)?.data, status: response.status};
  } catch (error) {
    // An answered refusal is a result for the screen; a request that never got one is thrown.
    if (isApiError(error) && error.status > 0) {
      return {data: undefined, refusal: refusalOf(error), status: error.status};
    }
    throw error;
  }
};

/** Steps 1 and 2 of the recipient flow: email, then the emailed code. */
export const LinkVerificationSteps: React.FC<LinkVerificationStepsProps> = ({
  apiBaseUrl,
  onLocked,
  onVerified,
  token,
}) => {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [isSent, setIsSent] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSend = useCallback(async (): Promise<void> => {
    if (isBusy || !email.trim()) {
      return;
    }
    setIsBusy(true);
    setError(null);
    try {
      const {refusal, status} = await postLinkJson({
        apiBaseUrl,
        body: {email: email.trim(), token},
        path: "start",
      });
      if (status === 410) {
        onLocked(refusal);
        return;
      }
      if (status !== 202) {
        setError("Could not send the code. Please try again.");
        return;
      }
      // The same message for every address, so the screen never reveals who the link is for.
      setIsSent(true);
    } catch (err) {
      console.warn("Failed to start verification:", err);
      setError("Could not send the code. Please try again.");
    } finally {
      setIsBusy(false);
    }
  }, [apiBaseUrl, email, isBusy, onLocked, token]);

  const handleVerify = useCallback(async (): Promise<void> => {
    if (isBusy || !code.trim()) {
      return;
    }
    setIsBusy(true);
    setError(null);
    try {
      const {data, refusal, status} = await postLinkJson({
        apiBaseUrl,
        body: {code: code.trim(), email: email.trim(), token},
        path: "verify",
      });
      if (status === 410) {
        onLocked(refusal);
        return;
      }
      if (status !== 200 || !data) {
        // The wrong code that reaches the limit locks the link but is still answered as a plain
        // failure; the status route says so, so the screen can end instead of inviting a retry.
        const recheck = await postLinkJson({apiBaseUrl, body: {token}, path: "status"}).catch(
          () => undefined
        );
        if (recheck?.status === 410 && recheck.refusal === "locked") {
          onLocked(recheck.refusal);
          return;
        }
        // A rejected code is never left in the field.
        setCode("");
        setError("That code didn't work");
        return;
      }
      onVerified(data as VerifiedAccess);
    } catch (err) {
      console.warn("Failed to verify code:", err);
      setCode("");
      setError("Could not verify the code. Please try again.");
    } finally {
      setIsBusy(false);
    }
  }, [apiBaseUrl, code, email, isBusy, onLocked, onVerified, token]);

  return (
    <Box gap={3}>
      <TextField
        disabled={isBusy || isSent}
        onChange={setEmail}
        testID="share-email-input"
        title="Your email"
        type="email"
        value={email}
      />
      {isSent ? null : (
        <Button
          disabled={isBusy}
          loading={isBusy}
          onClick={handleSend}
          testID="share-send-code-button"
          text="Send code"
        />
      )}
      {isSent ? (
        <>
          <Text testID="share-sent-text">{SENT_MESSAGE}</Text>
          <TextField
            disabled={isBusy}
            onChange={setCode}
            testID="share-code-input"
            title="Code"
            value={code}
          />
          <Button
            disabled={isBusy}
            loading={isBusy}
            onClick={handleVerify}
            testID="share-verify-button"
            text="Verify"
          />
        </>
      ) : null}
      {error ? (
        <Text color="error" testID="share-error-text">
          {error}
        </Text>
      ) : null}
    </Box>
  );
};
