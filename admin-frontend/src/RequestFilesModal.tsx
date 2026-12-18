import {Box, Button, Modal, Text, TextField} from "@terreno/ui";
import React, {useCallback, useEffect, useRef, useState} from "react";

import {
  DEFAULT_EXPIRY_HOURS,
  isValidEmail,
  LinkResult,
  readLinkError,
  SharedFields,
} from "./documentLinkFormParts";
import {useDocumentLinksApi} from "./useDocumentLinksApi";

interface RequestFilesModalProps {
  basePath: string;
  onDismiss: () => void;
  visible: boolean;
}

const MAX_FILES_LIMIT = 20;

export const RequestFilesModal: React.FC<RequestFilesModalProps> = ({
  basePath,
  onDismiss,
  visible,
}) => {
  const {useCreateRequestMutation} = useDocumentLinksApi(basePath);
  const [createRequest, {isLoading}] = useCreateRequestMutation();
  const [recipient, setRecipient] = useState("");
  const [expiry, setExpiry] = useState(DEFAULT_EXPIRY_HOURS);
  const [maxFiles, setMaxFiles] = useState("10");
  const [sendEmail, setSendEmail] = useState(true);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [emailWarning, setEmailWarning] = useState<string | null>(null);
  // Counts dialog instances: a reply that arrives after a reopen belongs to a past one.
  const instanceRef = useRef(0);

  // Start every open from a fresh form so a previous link never shows.
  useEffect(() => {
    instanceRef.current += 1;
    setRecipient("");
    setExpiry(DEFAULT_EXPIRY_HOURS);
    setMaxFiles("10");
    setSendEmail(true);
    setNote("");
    setError(null);
    setUrl(null);
    setEmailWarning(null);
  }, [visible]);

  const handleCreate = useCallback(async (): Promise<void> => {
    if (isLoading) {
      return;
    }
    if (!isValidEmail(recipient)) {
      setError("Enter a valid email");
      return;
    }
    const maxFilesNumber = Number(maxFiles);
    if (
      !Number.isInteger(maxFilesNumber) ||
      maxFilesNumber < 1 ||
      maxFilesNumber > MAX_FILES_LIMIT
    ) {
      setError(`Most files must be a whole number from 1 to ${MAX_FILES_LIMIT}`);
      return;
    }
    setError(null);
    const instance = instanceRef.current;
    const trimmedNote = note.trim();
    try {
      const result = (await createRequest({
        expiresInHours: Number(expiry),
        maxFiles: maxFilesNumber,
        recipientEmail: recipient.trim(),
        sendEmail,
        ...(trimmedNote ? {note: trimmedNote} : {}),
      }).unwrap()) as {link?: {emailError?: string}; url: string};
      if (instance !== instanceRef.current) {
        return;
      }
      setEmailWarning(result.link?.emailError ?? null);
      setUrl(result.url);
    } catch (err) {
      if (instance !== instanceRef.current) {
        return;
      }
      setError(readLinkError(err).title ?? "Could not create the link. Please try again.");
    }
  }, [createRequest, expiry, isLoading, maxFiles, note, recipient, sendEmail]);

  return (
    <Modal
      onDismiss={onDismiss}
      secondaryButtonOnClick={onDismiss}
      secondaryButtonText={url ? "Done" : "Cancel"}
      size="sm"
      testID="request-modal"
      title="Request files"
      visible={visible}
    >
      <Box gap={3}>
        {url ? (
          <LinkResult
            copyTestID="request-copy-button"
            emailWarning={emailWarning}
            linkTestID="request-link-text"
            url={url}
          />
        ) : (
          <>
            <SharedFields
              disabled={isLoading}
              expiry={expiry}
              note={note}
              onExpiry={setExpiry}
              onNote={setNote}
              onRecipient={setRecipient}
              onSendEmail={setSendEmail}
              prefix="request"
              recipient={recipient}
              sendEmail={sendEmail}
            />
            <TextField
              disabled={isLoading}
              onChange={setMaxFiles}
              testID="request-max-files-input"
              title="Most files"
              value={maxFiles}
            />
            {error ? (
              <Box testID="request-error-text">
                <Text color="error">{error}</Text>
              </Box>
            ) : null}
            <Button
              disabled={isLoading}
              loading={isLoading}
              onClick={handleCreate}
              testID="request-create-button"
              text="Create link"
            />
          </>
        )}
      </Box>
    </Modal>
  );
};
