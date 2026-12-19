import {Box, Button, Heading, Spinner, Text, useTheme} from "@terreno/ui";
import {DateTime} from "luxon";
import React, {useCallback, useState} from "react";
import {Text as NativeText} from "react-native";

import {readLinkError} from "./documentLinkFormParts";
import {
  type DocumentLinkActivityRow,
  type DocumentLinkRow,
  useDocumentLinksApi,
} from "./useDocumentLinksApi";

const STATUS_LABELS: Record<
  DocumentLinkRow["status"],
  {label: string; surface: "success" | "warning" | "error" | "primary"}
> = {
  active: {label: "Active", surface: "success"},
  expired: {label: "Expired", surface: "warning"},
  locked: {label: "Locked", surface: "error"},
  revoked: {label: "Revoked", surface: "error"},
  used: {label: "Used", surface: "primary"},
};

const ACTION_LABELS: Record<string, string> = {
  codeSent: "Code sent",
  created: "Created",
  downloaded: "Downloaded",
  fileReceived: "File received",
  locked: "Locked",
  opened: "Opened",
  refused: "Refused",
  revoked: "Revoked",
  verified: "Verified",
};

interface StatusBadgeProps {
  status: DocumentLinkRow["status"];
  testID?: string;
}

// A pill with the label as a plain string child, so tests and screen readers read it directly.
export const StatusBadge: React.FC<StatusBadgeProps> = ({status, testID}) => {
  const {theme} = useTheme();
  const meta = STATUS_LABELS[status];
  return (
    <NativeText
      style={{
        backgroundColor: theme.surface[meta.surface],
        borderRadius: 10,
        color: theme.text.inverted,
        fontSize: 11,
        fontWeight: "700",
        overflow: "hidden",
        paddingHorizontal: 8,
        paddingVertical: 2,
      }}
      testID={testID}
    >
      {meta.label}
    </NativeText>
  );
};

export const formatLinkTime = (value: string): string => {
  const parsed = DateTime.fromISO(value);
  return parsed.isValid ? parsed.toLocaleString(DateTime.DATETIME_MED) : value;
};

interface DocumentLinkDetailProps {
  basePath: string;
  link: DocumentLinkRow;
  onBack: () => void;
  onRevoked: (link: DocumentLinkRow) => void;
}

export const DocumentLinkDetail: React.FC<DocumentLinkDetailProps> = ({
  basePath,
  link,
  onBack,
  onRevoked,
}) => {
  const {useActivityQuery, useRevokeMutation} = useDocumentLinksApi(basePath);
  const activity = useActivityQuery(link._id);
  const [revoke, {isLoading: isRevoking}] = useRevokeMutation();
  const [isConfirming, setIsConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRevoke = link.status !== "revoked";

  const handleRevoke = useCallback(async (): Promise<void> => {
    if (isRevoking) {
      return;
    }
    setError(null);
    try {
      const result = (await revoke(link._id).unwrap()) as Partial<DocumentLinkRow>;
      onRevoked({...link, ...result, status: "revoked"});
      setIsConfirming(false);
    } catch (caught) {
      setError(readLinkError(caught).title ?? "Could not revoke the link. Please try again.");
    }
  }, [isRevoking, link, onRevoked, revoke]);

  return (
    <Box gap={3} padding={4} testID="link-detail">
      <Box alignItems="center" direction="row" gap={2}>
        <Button onClick={onBack} testID="link-detail-back" text="Back" variant="outline" />
        <Heading size="md">
          {link.kind === "request" ? "Request" : (link.fileName ?? "File")}
        </Heading>
        <StatusBadge status={link.status} />
      </Box>
      {/* Recipient, IP and raw action strings stay plain text: none becomes a mailto or web link. */}
      <Text skipLinking>{link.recipientEmail}</Text>
      <Text color="secondaryLight">{`Expires ${formatLinkTime(link.expiresAt)}`}</Text>
      {canRevoke && !isConfirming ? (
        <Box alignSelf="start">
          <Button
            onClick={() => setIsConfirming(true)}
            testID="link-revoke-button"
            text="Revoke"
            variant="destructive"
          />
        </Box>
      ) : null}
      {canRevoke && isConfirming ? (
        <Box gap={2}>
          <Text>Revoke this link? The recipient will no longer be able to use it.</Text>
          <Box direction="row" gap={2}>
            <Button
              disabled={isRevoking}
              loading={isRevoking}
              onClick={handleRevoke}
              testID="link-revoke-confirm"
              text="Revoke link"
              variant="destructive"
            />
            <Button
              onClick={() => setIsConfirming(false)}
              testID="link-revoke-cancel"
              text="Cancel"
              variant="outline"
            />
          </Box>
        </Box>
      ) : null}
      {error ? <Text color="error">{error}</Text> : null}
      <Heading size="sm">Activity</Heading>
      {activity.isLoading ? <Spinner /> : null}
      {activity.isError ? (
        <Text color="error">
          {readLinkError(activity.error).title ?? "Could not load activity"}
        </Text>
      ) : null}
      {(activity.data ?? []).map((row: DocumentLinkActivityRow, index: number) => (
        <Box
          direction="row"
          gap={3}
          key={`${row.created}-${index}`}
          testID={`link-activity-row-${index}`}
        >
          <Text bold skipLinking>
            {ACTION_LABELS[row.shareAction] ?? row.shareAction}
          </Text>
          <Text color="secondaryLight">{formatLinkTime(row.created)}</Text>
          {row.ip ? (
            <Text color="secondaryLight" skipLinking>
              {row.ip}
            </Text>
          ) : null}
        </Box>
      ))}
    </Box>
  );
};
