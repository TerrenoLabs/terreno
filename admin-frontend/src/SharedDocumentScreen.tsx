import {apiFetch, isApiError} from "@terreno/syncdb/api";
import {Box, Button, Heading, Spinner, Text} from "@terreno/ui";
import {DateTime} from "luxon";
import React, {useCallback, useEffect, useRef, useState} from "react";
import {Platform} from "react-native";

import {
  LinkVerificationSteps,
  postLinkJson,
  refusalOf,
  type VerifiedAccess,
} from "./LinkVerificationSteps";

interface SharedDocumentScreenProps {
  apiBaseUrl: string;
  /** Where the document storage routes are mounted. */
  documentsPath?: string;
  token: string;
}

type EndStatus = "expired" | "revoked" | "used" | "locked" | "notfound";

const END_MESSAGES: Record<EndStatus, string> = {
  expired: "This link has expired. Ask the sender for a new one.",
  locked: "This link is locked after too many wrong codes. Ask the sender for a new one.",
  notfound: "We couldn't find this link. Check that you copied the whole address.",
  revoked: "The sender turned this link off. Ask them for a new one.",
  used: "This link has already been used. Ask the sender for a new one.",
};

const END_STATUSES = Object.keys(END_MESSAGES) as EndStatus[];

const isEndStatus = (value: unknown): value is EndStatus =>
  END_STATUSES.includes(value as EndStatus);

const formatSize = (bytes?: number): string => {
  if (bytes === undefined) {
    return "";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const canSaveFiles = (): boolean => Platform.OS === "web" && typeof document !== "undefined";

const saveBlob = ({blob, fileName}: {blob: Blob; fileName: string}): void => {
  if (!canSaveFiles()) {
    return;
  }
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
};

/** Public page a recipient opens from an emailed link: verify the email, then download once. */
export const SharedDocumentScreen: React.FC<SharedDocumentScreenProps> = ({
  apiBaseUrl,
  documentsPath = "/documents",
  token,
}) => {
  const [isChecking, setIsChecking] = useState(true);
  const [endStatus, setEndStatus] = useState<EndStatus | null>(null);
  const [access, setAccess] = useState<VerifiedAccess | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The link and origin the screen currently shows; a response for another scope is dropped.
  const scopeRef = useRef("");

  // Keep the token out of the Referer header on every request this page makes.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") {
      return;
    }
    const meta = document.createElement("meta");
    meta.name = "referrer";
    meta.content = "no-referrer";
    document.head.appendChild(meta);
    return () => {
      meta.remove();
    };
  }, []);

  // Ask the API what state the link is in before showing any form.
  useEffect(() => {
    // A new link or API origin starts clean, so the previous recipient's session and details
    // are gone before anything for the new one shows.
    scopeRef.current = `${apiBaseUrl}|${token}`;
    setAccess(null);
    setEndStatus(null);
    setError(null);
    setIsDownloading(false);
    setIsChecking(true);
    let isCurrent = true;
    const check = async (): Promise<void> => {
      try {
        const {data, refusal, status} = await postLinkJson({
          apiBaseUrl,
          body: {token},
          path: "status",
        });
        if (!isCurrent) {
          return;
        }
        const info = data as {kind?: string; status?: string} | undefined;
        if (status === 404) {
          setEndStatus("notfound");
        } else if (status === 410) {
          setEndStatus(isEndStatus(refusal) ? refusal : "expired");
        } else if (status === 200 && info?.kind === "request") {
          // Request links are handled by the upload screen.
          setEndStatus("notfound");
        } else if (status === 200 && isEndStatus(info?.status)) {
          setEndStatus(info.status);
        } else if (status !== 200) {
          setError("Could not check this link. Please try again.");
        }
      } catch (err) {
        console.warn("Failed to check link status:", err);
        if (isCurrent) {
          setError("Could not check this link. Please try again.");
        }
      } finally {
        if (isCurrent) {
          setIsChecking(false);
        }
      }
    };
    void check();
    return () => {
      isCurrent = false;
    };
  }, [apiBaseUrl, token]);

  const handleLocked = useCallback(
    (refusal?: string): void => setEndStatus(isEndStatus(refusal) ? refusal : "locked"),
    []
  );

  const handleDownload = useCallback(async (): Promise<void> => {
    if (!access || isDownloading) {
      return;
    }
    // Native has nowhere to save the bytes, and a request would spend one of the downloads.
    if (!canSaveFiles()) {
      setError("Open this link in a web browser to download the file.");
      return;
    }
    const scope = scopeRef.current;
    setIsDownloading(true);
    setError(null);
    try {
      const {result} = await apiFetch({
        headers: {Authorization: `DocumentLink ${access.session}`},
        method: "POST",
        parseAs: "blob",
        url: `${apiBaseUrl}${documentsPath}/links/download`,
      });
      // The screen moved to another link while the bytes were coming, so they are not saved.
      if (scope !== scopeRef.current) {
        return;
      }
      saveBlob({blob: result as Blob, fileName: access.link.fileName ?? "download"});
    } catch (err) {
      if (scope !== scopeRef.current) {
        return;
      }
      if (isApiError(err) && err.status === 410) {
        const refusal = refusalOf(err);
        setEndStatus(isEndStatus(refusal) ? refusal : "used");
        return;
      }
      console.warn("Failed to download:", err);
      setError("The download failed. Please try again.");
    } finally {
      if (scope === scopeRef.current) {
        setIsDownloading(false);
      }
    }
  }, [access, apiBaseUrl, documentsPath, isDownloading]);

  const renderBody = (): React.ReactNode => {
    if (isChecking) {
      return <Spinner />;
    }
    if (endStatus) {
      return <Text testID={`share-status-${endStatus}`}>{END_MESSAGES[endStatus]}</Text>;
    }
    if (access) {
      const {link} = access;
      const expires = link.expiresAt
        ? DateTime.fromISO(link.expiresAt).toLocaleString(DateTime.DATE_MED)
        : null;
      return (
        <Box gap={3}>
          {/* Owner-supplied strings stay plain text: a URL in them must not become a link. */}
          <Text bold skipLinking testID="share-file-name">
            {`${link.fileName ?? "File"}${link.size === undefined ? "" : ` · ${formatSize(link.size)}`}`}
          </Text>
          {link.senderName ? <Text skipLinking>{`From ${link.senderName}`}</Text> : null}
          {link.note ? <Text skipLinking>{`Note: "${link.note}"`}</Text> : null}
          <Text>
            {[
              expires ? `Expires ${expires}` : null,
              typeof link.downloadsLeft === "number"
                ? `${link.downloadsLeft} download${link.downloadsLeft === 1 ? "" : "s"} left`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          {error ? (
            <Text color="error" testID="share-error-text">
              {error}
            </Text>
          ) : null}
          <Button
            disabled={isDownloading}
            loading={isDownloading}
            onClick={handleDownload}
            testID="share-download-button"
            text="Download"
          />
        </Box>
      );
    }
    if (error) {
      return (
        <Text color="error" testID="share-error-text">
          {error}
        </Text>
      );
    }
    return (
      <LinkVerificationSteps
        apiBaseUrl={apiBaseUrl}
        onLocked={handleLocked}
        onVerified={setAccess}
        token={token}
      />
    );
  };

  return (
    <Box alignSelf="center" gap={4} maxWidth={480} padding={4} testID="share-screen" width="100%">
      <Heading>Shared document</Heading>
      {renderBody()}
    </Box>
  );
};
