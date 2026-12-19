import {Box, Button, Modal, Text} from "@terreno/ui";
import React, {useCallback, useEffect, useRef, useState} from "react";

import {
  DEFAULT_EXPIRY_HOURS,
  isValidEmail,
  LabeledCheckbox,
  LinkResult,
  readLinkError,
  SharedFields,
} from "./documentLinkFormParts";
import {useDocumentLinksApi} from "./useDocumentLinksApi";

interface ShareDocumentModalProps {
  basePath: string;
  fileKey: string;
  fileName: string;
  onDismiss: () => void;
  visible: boolean;
}

const shareErrorMessage = (error: unknown): string => {
  const {status, title} = readLinkError(error);
  if (status === 404) {
    return "That file is no longer available";
  }
  return title ?? "Could not create the link. Please try again.";
};

export const ShareDocumentModal: React.FC<ShareDocumentModalProps> = ({
  basePath,
  fileKey,
  fileName,
  onDismiss,
  visible,
}) => {
  const {useCreateShareMutation} = useDocumentLinksApi(basePath);
  const [createShare, {isLoading}] = useCreateShareMutation();
  const [recipient, setRecipient] = useState("");
  const [expiry, setExpiry] = useState(DEFAULT_EXPIRY_HOURS);
  const [singleDownload, setSingleDownload] = useState(true);
  const [sendEmail, setSendEmail] = useState(true);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [emailWarning, setEmailWarning] = useState<string | null>(null);
  // Counts dialog instances: a reply that arrives after a reopen belongs to a past one.
  const instanceRef = useRef(0);

  // Start every open (and every different file) from a fresh form so a previous link never shows.
  useEffect(() => {
    instanceRef.current += 1;
    setRecipient("");
    setExpiry(DEFAULT_EXPIRY_HOURS);
    setSingleDownload(true);
    setSendEmail(true);
    setNote("");
    setError(null);
    setUrl(null);
    setEmailWarning(null);
  }, [visible, fileKey]);

  const handleCreate = useCallback(async (): Promise<void> => {
    if (isLoading) {
      return;
    }
    if (!isValidEmail(recipient)) {
      setError("Enter a valid email");
      return;
    }
    setError(null);
    const instance = instanceRef.current;
    const trimmedNote = note.trim();
    try {
      const result = (await createShare({
        expiresInHours: Number(expiry),
        key: fileKey,
        maxDownloads: singleDownload ? 1 : null,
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
      setError(shareErrorMessage(err));
    }
  }, [createShare, expiry, fileKey, isLoading, note, recipient, sendEmail, singleDownload]);

  return (
    <Modal
      onDismiss={onDismiss}
      secondaryButtonOnClick={onDismiss}
      secondaryButtonText={url ? "Done" : "Cancel"}
      size="sm"
      testID="share-modal"
      title={`Share "${fileName}"`}
      visible={visible}
    >
      <Box gap={3}>
        {url ? (
          <LinkResult
            copyTestID="share-copy-button"
            emailWarning={emailWarning}
            linkTestID="share-link-text"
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
              prefix="share"
              recipient={recipient}
              sendEmail={sendEmail}
            />
            <LabeledCheckbox
              label="Single download"
              onChange={setSingleDownload}
              testID="share-single-download-checkbox"
              value={singleDownload}
            />
            {error ? (
              <Box testID="share-error-text">
                <Text color="error">{error}</Text>
              </Box>
            ) : null}
            <Button
              disabled={isLoading}
              loading={isLoading}
              onClick={handleCreate}
              testID="share-create-button"
              text="Create link"
            />
          </>
        )}
      </Box>
    </Modal>
  );
};
