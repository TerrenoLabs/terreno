import {apiFetch, isApiError} from "@terreno/syncdb/api";
import {Box, FilePickerButton, Heading, type SelectedFile, Spinner, Text} from "@terreno/ui";
import React, {useCallback, useEffect, useRef, useState} from "react";

import {
  LinkVerificationSteps,
  postLinkJson,
  refusalOf,
  type VerifiedAccess,
} from "./LinkVerificationSteps";
import {
  appendSelectedFile,
  DOCUMENT_UPLOAD_TYPES,
  isOverSizeLimit,
  UPLOAD_MAX_IMAGE_DIMENSION,
  uploadSizeLimitText,
} from "./selectedFileUpload";

interface DocumentUploadRequestScreenProps {
  apiBaseUrl: string;
  /** Where the document storage routes are mounted. */
  documentsPath?: string;
  token: string;
}

type EndStatus = "expired" | "revoked" | "used" | "locked" | "notfound";

interface UploadRow {
  message?: string;
  name: string;
  status: "sending" | "sent" | "failed";
}

const END_MESSAGES: Record<EndStatus, string> = {
  expired: "This request has expired. Ask the sender for a new one.",
  locked: "This request is locked after too many wrong codes. Ask the sender for a new one.",
  notfound: "We couldn't find this request. Check that you copied the whole address.",
  revoked: "The sender turned this request off. Ask them for a new one.",
  used: "This request is complete",
};

const END_STATUSES = Object.keys(END_MESSAGES) as EndStatus[];

const isEndStatus = (value: unknown): value is EndStatus =>
  END_STATUSES.includes(value as EndStatus);

const TOO_LARGE_MESSAGE = "This file is too large";

const MISMATCH_MESSAGE = "This file couldn't be sent: its content doesn't match its type";

const filesLeftText = (count: number): string =>
  `You can send ${count} more file${count === 1 ? "" : "s"}`;

const failureMessage = (error: {data: {title: string}; status: number}): string => {
  if (error.status === 413) {
    return TOO_LARGE_MESSAGE;
  }
  if (error.status === 400 && error.data.title === "File content does not match its type") {
    return MISMATCH_MESSAGE;
  }
  // Other 400s (HEIC, unreadable image) carry a server-written reason the sender can act on.
  if (error.status === 400 && error.data.title) {
    return error.data.title;
  }
  return "This file couldn't be sent. Please try again.";
};

/** Public page a recipient opens from an emailed request link: verify the email, then send files. */
export const DocumentUploadRequestScreen: React.FC<DocumentUploadRequestScreenProps> = ({
  apiBaseUrl,
  documentsPath = "/documents",
  token,
}) => {
  const [isChecking, setIsChecking] = useState(true);
  const [endStatus, setEndStatus] = useState<EndStatus | null>(null);
  const [access, setAccess] = useState<VerifiedAccess | null>(null);
  const [filesLeft, setFilesLeft] = useState<number | null>(null);
  const [maxFileSize, setMaxFileSize] = useState<number | null>(null);
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The link and origin the screen currently shows; a response for another scope is dropped.
  const scopeRef = useRef("");
  const [isSending, setIsSending] = useState(false);

  // Ask the API what state the link is in before showing any form.
  useEffect(() => {
    // A new link or API origin starts clean, so the previous recipient's session and details
    // are gone before anything for the new one shows.
    scopeRef.current = `${apiBaseUrl}|${token}`;
    setAccess(null);
    setEndStatus(null);
    setError(null);
    setIsChecking(true);
    let isCurrent = true;
    setFilesLeft(null);
    setMaxFileSize(null);
    setRows([]);
    setIsSending(false);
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
        } else if (status === 200 && info?.kind === "share") {
          // Share links are handled by the shared document screen.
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

  const handleVerified = useCallback((verified: VerifiedAccess): void => {
    setAccess(verified);
    setFilesLeft(typeof verified.link.filesLeft === "number" ? verified.link.filesLeft : null);
    const limit = verified.link.maxFileSize;
    setMaxFileSize(typeof limit === "number" && limit > 0 ? limit : null);
  }, []);

  const updateRow = useCallback((index: number, patch: Partial<UploadRow>): void => {
    setRows((current) => current.map((row, i) => (i === index ? {...row, ...patch} : row)));
  }, []);

  const sendFile = useCallback(
    async ({file, index}: {file: SelectedFile; index: number}): Promise<boolean> => {
      if (!access) {
        return false;
      }
      const scope = scopeRef.current;
      try {
        const form = new FormData();
        await appendSelectedFile({file, form});
        await apiFetch({
          body: form,
          headers: {Authorization: `DocumentLink ${access.session}`},
          method: "POST",
          parseAs: "json",
          url: `${apiBaseUrl}${documentsPath}/links/upload`,
        });
        if (scope !== scopeRef.current) {
          return true;
        }
        updateRow(index, {status: "sent"});
        setFilesLeft((left) => (left === null ? left : Math.max(0, left - 1)));
        return false;
      } catch (err) {
        // The screen moved to another link, so this result belongs to nobody on screen.
        if (scope !== scopeRef.current) {
          return true;
        }
        if (isApiError(err) && err.status === 410) {
          const refusal = refusalOf(err);
          // The row keeps its place, so earlier results stay visible beside the end message.
          updateRow(index, {message: "This file wasn't sent.", status: "failed"});
          setEndStatus(isEndStatus(refusal) ? refusal : "used");
          return true;
        }
        if (isApiError(err) && err.status > 0) {
          updateRow(index, {message: failureMessage(err), status: "failed"});
          return false;
        }
        console.warn("Failed to upload file:", err);
        updateRow(index, {
          message: "This file couldn't be sent. Please try again.",
          status: "failed",
        });
        return false;
      }
    },
    [access, apiBaseUrl, documentsPath, updateRow]
  );

  const handleFilesSelected = useCallback(
    async (files: SelectedFile[]): Promise<void> => {
      const start = rows.length;
      const scopeAtStart = scopeRef.current;
      // The server stays authoritative; a size the picker reports only saves a doomed upload.
      const isTooLarge = files.map((file) => isOverSizeLimit({file, maxFileSize}));
      setError(null);
      setRows((current) => [
        ...current,
        ...files.map(
          (file, offset): UploadRow =>
            isTooLarge[offset]
              ? {message: TOO_LARGE_MESSAGE, name: file.name, status: "failed"}
              : {name: file.name, status: "sending"}
        ),
      ]);
      // One at a time, so the server's remaining-file count is never raced.
      setIsSending(true);
      try {
        const scope = scopeRef.current;
        for (const [offset, file] of files.entries()) {
          if (isTooLarge[offset]) {
            continue;
          }
          const isTerminal = await sendFile({file, index: start + offset});
          if (scope !== scopeRef.current) {
            break;
          }
          if (isTerminal) {
            // A terminal refusal ends the batch; the rest are marked unsent, not left spinning.
            for (let rest = offset + 1; rest < files.length; rest++) {
              if (isTooLarge[rest]) {
                continue;
              }
              updateRow(start + rest, {message: "This file wasn't sent.", status: "failed"});
            }
            break;
          }
        }
      } finally {
        if (scopeAtStart === scopeRef.current) {
          setIsSending(false);
        }
      }
    },
    [maxFileSize, rows.length, sendFile, updateRow]
  );

  const handlePickError = useCallback((message: string): void => setError(message), []);

  const renderBody = (): React.ReactNode => {
    if (isChecking) {
      return <Spinner />;
    }
    if (endStatus && !access) {
      return <Text testID={`upload-status-${endStatus}`}>{END_MESSAGES[endStatus]}</Text>;
    }
    if (access) {
      const {link} = access;
      // The last permitted file ends the request the same way the server's "used" refusal does.
      const finishedStatus = endStatus ?? (filesLeft === 0 ? "used" : null);
      return (
        <Box gap={3}>
          {/* Owner-supplied strings stay plain text: a URL in them must not become a link. */}
          {link.senderName ? <Text skipLinking>{`From ${link.senderName}`}</Text> : null}
          {link.note ? <Text skipLinking>{link.note}</Text> : null}
          {filesLeft === null ? null : (
            <Text testID="upload-files-left">{filesLeftText(filesLeft)}</Text>
          )}
          {maxFileSize === null || finishedStatus ? null : (
            <Text color="secondaryDark" size="sm" testID="upload-size-limit-text">
              {uploadSizeLimitText(maxFileSize)}
            </Text>
          )}
          {finishedStatus ? (
            <Text testID={`upload-status-${finishedStatus}`}>{END_MESSAGES[finishedStatus]}</Text>
          ) : isSending ? null : (
            <FilePickerButton
              documentTypes={DOCUMENT_UPLOAD_TYPES}
              includeCamera
              maxImageDimension={UPLOAD_MAX_IMAGE_DIMENSION}
              multiple
              onError={handlePickError}
              onFilesSelected={handleFilesSelected}
              testID="upload-pick-button"
              text="Choose file"
            />
          )}
          {rows.map((row, index) => (
            <Box
              direction="row"
              gap={2}
              key={`${row.name}-${index}`}
              testID={`upload-file-row-${index}`}
            >
              <Text>{row.name}</Text>
              <Text
                color={row.status === "failed" ? "error" : undefined}
                testID={`upload-file-status-${index}`}
              >
                {row.status === "sent"
                  ? "Sent"
                  : row.status === "sending"
                    ? "Sending…"
                    : row.message}
              </Text>
            </Box>
          ))}
          {error ? (
            <Text color="error" testID="upload-error-text">
              {error}
            </Text>
          ) : null}
        </Box>
      );
    }
    if (error) {
      return (
        <Text color="error" testID="upload-error-text">
          {error}
        </Text>
      );
    }
    return (
      <LinkVerificationSteps
        apiBaseUrl={apiBaseUrl}
        onLocked={handleLocked}
        onVerified={handleVerified}
        token={token}
      />
    );
  };

  return (
    <Box alignSelf="center" gap={4} maxWidth={480} padding={4} testID="upload-screen" width="100%">
      <Heading>Send files</Heading>
      {renderBody()}
    </Box>
  );
};
