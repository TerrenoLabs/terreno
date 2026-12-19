import {useApiClient, useApiQuery} from "@terreno/syncdb/react";
import {Box, Button, Card, Heading, Spinner, Text} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";
import {Platform} from "react-native";

interface SigningTrackProps {
  id: string;
  onClose: () => void;
}

interface TrackStatus {
  status: string;
  participants: {deliveryFailed?: boolean; id: string; name?: string; signed: boolean}[];
  retrying?: boolean;
}

type RetrieveKind = "final" | "receipt" | "evidence";

const FILE_NAMES: Record<RetrieveKind, string> = {
  evidence: "evidence.json",
  final: "signed.pdf",
  receipt: "receipt.json",
};

const errorTitle = (error: unknown, fallback: string): string => {
  const title = (error as {data?: {title?: string}} | null)?.data?.title;
  return title ?? (error instanceof Error && error.message ? error.message : fallback);
};

// Hands a downloaded blob to the browser; native builds only fetch it.
const saveBlob = ({blob, name}: {blob: Blob; name: string}): void => {
  if (Platform.OS !== "web" || typeof document === "undefined") {
    return;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
};

export const SigningTrack: React.FC<SigningTrackProps> = ({id, onClose}) => {
  const client = useApiClient();
  const path = `/signing/${encodeURIComponent(id)}`;
  const track = useApiQuery<unknown, TrackStatus>(
    {method: "GET", url: `${path}/status`},
    {providesTags: ["signingenvelopes"]}
  );
  const [isBusy, setIsBusy] = useState(false);
  const [isConfirmingVoid, setIsConfirmingVoid] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [noticeText, setNoticeText] = useState("");

  const handleResend = useCallback(
    async (participantId: string): Promise<void> => {
      setIsBusy(true);
      setErrorText("");
      setNoticeText("");
      try {
        await client.request({body: {participantId}, method: "POST", url: `${path}/resend`});
        setNoticeText("A new link was sent");
      } catch (error) {
        setErrorText(errorTitle(error, "Could not resend the request"));
      } finally {
        setIsBusy(false);
      }
    },
    [client, path]
  );

  const handleVoid = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    setErrorText("");
    try {
      await client.request({method: "POST", url: `${path}/void`});
      setIsConfirmingVoid(false);
      await track.refetch();
    } catch (error) {
      setErrorText(errorTitle(error, "Could not void the request"));
    } finally {
      setIsBusy(false);
    }
  }, [client, path, track]);

  const handleDownload = useCallback(
    async (kind: RetrieveKind): Promise<void> => {
      setIsBusy(true);
      setErrorText("");
      try {
        const blob = await client.request<Blob>({
          body: {kind},
          method: "POST",
          parseAs: "blob",
          unwrap: false,
          url: `${path}/retrieve`,
        });
        saveBlob({blob, name: FILE_NAMES[kind]});
      } catch (error) {
        setErrorText(errorTitle(error, "Could not download that file"));
      } finally {
        setIsBusy(false);
      }
    },
    [client, path]
  );

  const data = track.data && typeof track.data === "object" ? track.data : undefined;
  const status = data?.status ?? "";
  const participants = data?.participants ?? [];

  return (
    <Box gap={4} padding={4} scroll testID="signing-track">
      <Box alignItems="center" direction="row" gap={3} justifyContent="between">
        <Heading size="md">Signature request</Heading>
        <Button onClick={onClose} testID="signing-track-close-button" text="Back" variant="muted" />
      </Box>
      {errorText ? (
        <Box testID="signing-error">
          <Text color="error">{errorText}</Text>
        </Box>
      ) : null}
      {noticeText ? <Text testID="signing-track-notice">{noticeText}</Text> : null}
      {track.isLoading && <Spinner />}
      {track.isError && !track.isLoading && <Text color="error">Could not load this request.</Text>}
      {data && (
        <Card padding={4}>
          <Box gap={3}>
            <Text bold testID="signing-track-status">{`Status: ${status}`}</Text>
            {status === "finalizing" && (
              <Text color="secondaryDark" testID="signing-track-finalizing">
                Everyone has signed. The final copy is being prepared.
              </Text>
            )}
            {status === "finalizing" && data.retrying && (
              <Text color="error" testID="signing-track-retrying">
                Preparing the final copy is taking longer than expected. It is being retried.
              </Text>
            )}
            {participants.map((participant) => (
              <Box
                alignItems="center"
                direction="row"
                gap={2}
                justifyContent="between"
                key={participant.id}
                testID={`signing-recipient-${participant.id}`}
                wrap
              >
                <Box alignItems="center" direction="row" gap={2}>
                  <Text bold>{participant.name || "Unnamed recipient"}</Text>
                  <Text testID={`signing-recipient-${participant.id}-status`}>
                    {participant.signed ? "Signed" : "Pending"}
                  </Text>
                </Box>
                {participant.deliveryFailed && !participant.signed && (
                  <Text
                    color="error"
                    testID={`signing-recipient-${participant.id}-delivery-failed`}
                  >
                    Invitation email failed
                  </Text>
                )}
                {status === "sent" && !participant.signed && (
                  <Button
                    disabled={isBusy}
                    onClick={() => handleResend(participant.id)}
                    testID={`signing-resend-${participant.id}-button`}
                    text="Resend"
                    variant="outline"
                  />
                )}
              </Box>
            ))}
            {status === "sent" && (
              <Box direction="row" gap={2}>
                {isConfirmingVoid ? (
                  <>
                    <Button
                      disabled={isBusy}
                      onClick={handleVoid}
                      testID="signing-void-confirm-button"
                      text="Confirm void"
                      variant="destructive"
                    />
                    <Button
                      onClick={() => setIsConfirmingVoid(false)}
                      testID="signing-void-cancel-button"
                      text="Keep request"
                      variant="muted"
                    />
                  </>
                ) : (
                  <Button
                    onClick={() => setIsConfirmingVoid(true)}
                    testID="signing-void-button"
                    text="Void request"
                    variant="destructive"
                  />
                )}
              </Box>
            )}
            {status === "completed" && (
              <Box direction="row" gap={2} wrap>
                <Button
                  disabled={isBusy}
                  onClick={() => handleDownload("final")}
                  testID="signing-download-final-button"
                  text="Download signed PDF"
                />
                <Button
                  disabled={isBusy}
                  onClick={() => handleDownload("receipt")}
                  testID="signing-download-receipt-button"
                  text="Download receipt"
                  variant="outline"
                />
                <Button
                  disabled={isBusy}
                  onClick={() => handleDownload("evidence")}
                  testID="signing-export-button"
                  text="Export evidence"
                  variant="outline"
                />
              </Box>
            )}
          </Box>
        </Card>
      )}
    </Box>
  );
};
