import {baseUrl} from "@terreno/syncdb/config";
import {useApiClient, useApiQuery} from "@terreno/syncdb/react";
import {
  Box,
  Button,
  Card,
  Heading,
  Placement,
  type PlacementPage,
  type PlacementSpot,
  Spinner,
  Text,
  TextField,
} from "@terreno/ui";
import type React from "react";
import {createElement, useCallback, useEffect, useRef, useState} from "react";
import {Platform} from "react-native";
import {SigningTrack} from "@/components/SigningTrack";
import {
  useSigningenvelopesPrepareMutation,
  useSigningenvelopesSaveDraftMutation,
  useSigningenvelopesSendMutation,
  useSigningenvelopesStartMutation,
} from "@/store/apiSdk";
import {getAdminAuthHeaders} from "@/store/syncdb";

interface SigningSectionProps {
  allowUpload: boolean;
}

interface EnvelopeSummary {
  id: string;
  pageCount: number;
  participantCount: number;
  revision: number;
  status: string;
}

interface Recipient {
  id: string;
  name: string;
  email: string;
}

interface DraftState {
  id: string;
  revision: number;
  pageSizes: {width: number; height: number}[];
  recipients: Recipient[];
  spots: PlacementSpot[];
  isLocked: boolean;
}

type Step = "place" | "review";

const FIELD_TYPES = ["signature", "initials", "date", "text"] as const;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const GRID_COLUMNS = 4;
const GRID_ROWS = 14;
const FIELD_W = 0.2;
const FIELD_H = 0.05;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const unwrapData = <T,>(value: unknown): T => {
  const record = value as {data?: unknown} | null;
  return (record && typeof record === "object" && "data" in record ? record.data : value) as T;
};

const errorTitle = (error: unknown, fallback: string): string => {
  const title = (error as {data?: {title?: string}} | null)?.data?.title;
  return title ?? (error instanceof Error && error.message ? error.message : fallback);
};

const overlaps = (a: PlacementSpot, b: PlacementSpot): boolean =>
  a.page === b.page && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// First grid slot on the page that does not touch an existing field, or undefined when full.
const findFreeSlot = ({
  page,
  spots,
}: {
  page: number;
  spots: PlacementSpot[];
}): {x: number; y: number} | undefined => {
  for (let row = 0; row < GRID_ROWS; row += 1) {
    for (let col = 0; col < GRID_COLUMNS; col += 1) {
      const probe = {
        h: FIELD_H,
        id: "probe",
        page,
        participantId: "",
        type: "text",
        w: FIELD_W,
        x: Math.round((0.04 + col * 0.24) * 1000) / 1000,
        y: Math.round((0.04 + row * 0.065) * 1000) / 1000,
      };
      if (!spots.some((s) => overlaps(s, probe))) {
        return {x: probe.x, y: probe.y};
      }
    }
  }
  return undefined;
};

export const SigningSection: React.FC<SigningSectionProps> = ({allowUpload}) => {
  const client = useApiClient();
  const list = useApiQuery<unknown, EnvelopeSummary[]>(
    {method: "GET", url: "/signing/mine"},
    {providesTags: ["signingenvelopes"]}
  );
  const [startEnvelope] = useSigningenvelopesStartMutation();
  const [prepareEnvelope] = useSigningenvelopesPrepareMutation();
  const [saveDraft] = useSigningenvelopesSaveDraftMutation();
  const [sendEnvelope] = useSigningenvelopesSendMutation();

  const [trackId, setTrackId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [pageUrls, setPageUrls] = useState<string[]>([]);
  const [zoom, setZoom] = useState(1);
  const [step, setStep] = useState<Step>("place");
  const [isBusy, setIsBusy] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [savedText, setSavedText] = useState("");
  const idCounter = useRef(0);
  const urlsRef = useRef<string[]>([]);

  // Release page object URLs when the editor closes or the component unmounts.
  useEffect(() => {
    urlsRef.current = pageUrls;
  }, [pageUrls]);
  useEffect(() => {
    return () => {
      for (const url of urlsRef.current) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  const nextId = useCallback((prefix: string): string => {
    idCounter.current += 1;
    return `${prefix}-${Date.now().toString(36)}-${idCounter.current}`;
  }, []);

  const loadPageImages = useCallback(
    async ({id, count}: {id: string; count: number}): Promise<void> => {
      const headers = await getAdminAuthHeaders();
      const urls: string[] = [];
      for (let page = 0; page < count; page += 1) {
        // Images need the bearer header, so pages are fetched as blobs, not <img src>.
        const res = await fetch(`${baseUrl}/signing/${encodeURIComponent(id)}/retrieve`, {
          body: JSON.stringify({page}),
          headers: {...headers, "Content-Type": "application/json"},
          method: "POST",
        });
        if (!res.ok) {
          throw new Error(`Could not load page ${page + 1}`);
        }
        urls.push(URL.createObjectURL(await res.blob()));
      }
      for (const url of urlsRef.current) {
        URL.revokeObjectURL(url);
      }
      setPageUrls(urls);
    },
    []
  );

  const openDraft = useCallback(
    async (id: string): Promise<void> => {
      setIsBusy(true);
      setErrorText("");
      try {
        const body = unwrapData<{
          pages: {height: number; width: number}[];
          participants: Recipient[];
          revision: number;
          spots: PlacementSpot[];
          status: string;
        }>(await client.request({method: "GET", url: `/signing/${encodeURIComponent(id)}/draft`}));
        await loadPageImages({count: body.pages.length, id});
        setDraft({
          id,
          isLocked: body.status !== "draft",
          pageSizes: body.pages,
          recipients: body.participants,
          revision: body.revision,
          spots: body.spots,
        });
        setStep("place");
        setSavedText("");
      } catch (error) {
        setErrorText(errorTitle(error, "Could not open this request"));
      } finally {
        setIsBusy(false);
      }
    },
    [client, loadPageImages]
  );

  const handleFile = useCallback(
    async (file: File | undefined): Promise<void> => {
      if (!file) {
        return;
      }
      setErrorText("");
      if (file.size > MAX_UPLOAD_BYTES) {
        setErrorText("PDF is larger than 20 MiB");
        return;
      }
      setIsBusy(true);
      try {
        const started = unwrapData<{id: string}>(await startEnvelope().unwrap());
        const headers = await getAdminAuthHeaders();
        const upload = await fetch(`${baseUrl}/signing/${encodeURIComponent(started.id)}/upload`, {
          body: await file.arrayBuffer(),
          headers: {...headers, "Content-Type": "application/pdf"},
          method: "PUT",
        });
        if (!upload.ok) {
          throw new Error(
            upload.status === 422 ? "That file is not a PDF" : "The upload was rejected"
          );
        }
        await prepareEnvelope({body: {revision: 0}, id: started.id}).unwrap();
        await openDraft(started.id);
        await list.refetch();
      } catch (error) {
        setErrorText(errorTitle(error, "Could not prepare that PDF"));
      } finally {
        setIsBusy(false);
      }
    },
    [list, openDraft, prepareEnvelope, startEnvelope]
  );

  const updateDraft = useCallback((patch: Partial<DraftState>): void => {
    setDraft((prev) => (prev ? {...prev, ...patch} : prev));
    setSavedText("");
  }, []);

  const handleAddRecipient = useCallback((): void => {
    if (!draft) {
      return;
    }
    updateDraft({recipients: [...draft.recipients, {email: "", id: nextId("p"), name: ""}]});
  }, [draft, nextId, updateDraft]);

  const handleRecipientChange = useCallback(
    ({index, field, value}: {index: number; field: "name" | "email"; value: string}): void => {
      if (!draft) {
        return;
      }
      updateDraft({
        recipients: draft.recipients.map((r, i) => (i === index ? {...r, [field]: value} : r)),
      });
    },
    [draft, updateDraft]
  );

  const handleRemoveRecipient = useCallback(
    (id: string): void => {
      if (!draft) {
        return;
      }
      updateDraft({
        recipients: draft.recipients.filter((r) => r.id !== id),
        spots: draft.spots.filter((s) => s.participantId !== id),
      });
    },
    [draft, updateDraft]
  );

  const handleAddField = useCallback(
    (type: (typeof FIELD_TYPES)[number]): void => {
      if (!draft || draft.recipients.length === 0) {
        setErrorText("Add a recipient before placing fields");
        return;
      }
      const slot = findFreeSlot({page: 0, spots: draft.spots});
      if (!slot) {
        setErrorText("The page has no room for another field");
        return;
      }
      setErrorText("");
      const spot: PlacementSpot = {
        ...slot,
        h: FIELD_H,
        id: nextId("s"),
        label: type,
        page: 0,
        participantId: draft.recipients[0].id,
        type,
        w: FIELD_W,
      };
      updateDraft({spots: [...draft.spots, spot]});
    },
    [draft, nextId, updateDraft]
  );

  const handleSpotsChange = useCallback(
    (spots: PlacementSpot[]): void => updateDraft({spots}),
    [updateDraft]
  );

  const recipientsError = useCallback((): string => {
    if (!draft) {
      return "";
    }
    if (draft.recipients.length === 0) {
      return "Add at least one recipient";
    }
    if (draft.recipients.some((r) => !r.name.trim() || !EMAIL_PATTERN.test(r.email.trim()))) {
      return "Every recipient needs a name and a valid email";
    }
    const emails = draft.recipients.map((r) => r.email.trim().toLowerCase());
    if (new Set(emails).size !== emails.length) {
      return "Each recipient needs a different email";
    }
    for (const r of draft.recipients) {
      const hasSignature = draft.spots.some(
        (s) => s.participantId === r.id && s.type === "signature"
      );
      if (!hasSignature) {
        return `${r.name} needs at least one signature field`;
      }
    }
    return "";
  }, [draft]);

  // Saves the draft and returns the new revision, or undefined after showing the error.
  const persistDraft = useCallback(async (): Promise<number | undefined> => {
    if (!draft) {
      return undefined;
    }
    try {
      const saved = unwrapData<{revision: number}>(
        await saveDraft({
          body: {
            participants: draft.recipients.map((r) => ({
              email: r.email.trim(),
              id: r.id,
              name: r.name.trim(),
            })),
            revision: draft.revision,
            spots: draft.spots,
          },
          id: draft.id,
        }).unwrap()
      );
      setDraft((prev) => (prev ? {...prev, revision: saved.revision} : prev));
      return saved.revision;
    } catch (error) {
      setErrorText(errorTitle(error, "Could not save the draft"));
      return undefined;
    }
  }, [draft, saveDraft]);

  const handleSave = useCallback(async (): Promise<void> => {
    setIsBusy(true);
    setErrorText("");
    const revision = await persistDraft();
    if (revision !== undefined) {
      setSavedText("Draft saved");
    }
    setIsBusy(false);
  }, [persistDraft]);

  const handleReview = useCallback((): void => {
    const problem = recipientsError();
    if (problem) {
      setErrorText(problem);
      return;
    }
    setErrorText("");
    setStep("review");
  }, [recipientsError]);

  const handleSend = useCallback(async (): Promise<void> => {
    if (!draft) {
      return;
    }
    setIsBusy(true);
    setErrorText("");
    const revision = await persistDraft();
    if (revision !== undefined) {
      try {
        await sendEnvelope({body: {revision}, id: draft.id}).unwrap();
        setDraft((prev) => (prev ? {...prev, isLocked: true} : prev));
        await list.refetch();
      } catch (error) {
        setErrorText(errorTitle(error, "Could not send the request"));
      }
    }
    setIsBusy(false);
  }, [draft, list, persistDraft, sendEnvelope]);

  const handleClose = useCallback((): void => {
    setDraft(null);
    setPageUrls([]);
    setErrorText("");
    setSavedText("");
    void list.refetch();
  }, [list]);

  const fileInput =
    Platform.OS === "web"
      ? createElement("input", {
          accept: "application/pdf",
          "aria-label": "Upload PDF",
          "data-testid": "signing-upload-input",
          disabled: isBusy,
          onChange: (event: {target: {files?: FileList | null; value: string}}) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            void handleFile(file);
          },
          type: "file",
        })
      : null;

  const errorBox = errorText ? (
    <Box testID="signing-error">
      <Text color="error">{errorText}</Text>
    </Box>
  ) : null;

  if (draft) {
    const pages: PlacementPage[] = draft.pageSizes.map((size, index) => ({
      height: size.height,
      imageUrl: pageUrls[index],
      width: size.width,
    }));
    const participants = draft.recipients.map((r) => ({
      email: r.email,
      id: r.id,
      name: r.name || r.email || "Recipient",
    }));
    return (
      <Box gap={4} padding={4} scroll testID="signing-section">
        <Box alignItems="center" direction="row" gap={3} justifyContent="between">
          <Heading size="md">Prepare agreement</Heading>
          <Button onClick={handleClose} testID="signing-close-button" text="Back" variant="muted" />
        </Box>
        {errorBox}
        {draft.isLocked && (
          <Box testID="signing-locked">
            <Text bold>
              Sent. Recipients have been invited and this request can no longer be edited.
            </Text>
          </Box>
        )}
        {step === "review" && !draft.isLocked ? (
          <Card padding={4}>
            <Box gap={3}>
              <Heading size="sm">Review and send</Heading>
              <Box gap={1} testID="signing-review-recipients">
                {draft.recipients.map((r) => (
                  <Text key={r.id}>{`${r.name} · ${r.email} · ${
                    draft.spots.filter((s) => s.participantId === r.id).length
                  } fields`}</Text>
                ))}
              </Box>
              <Text color="secondaryDark" size="sm">
                Sending freezes the document, recipients and fields. To change anything afterward,
                void the request and upload again.
              </Text>
              <Box direction="row" gap={2}>
                <Button
                  loading={isBusy}
                  onClick={handleSend}
                  testID="signing-send-button"
                  text="Send for signature"
                />
                <Button
                  onClick={() => setStep("place")}
                  testID="signing-edit-button"
                  text="Keep editing"
                  variant="muted"
                />
              </Box>
            </Box>
          </Card>
        ) : (
          <>
            <Card padding={4}>
              <Box gap={3}>
                <Heading size="sm">Recipients</Heading>
                {draft.recipients.map((r, index) => (
                  <Box
                    direction="row"
                    gap={2}
                    key={r.id}
                    lgDirection="row"
                    smDirection="column"
                    wrap
                  >
                    <Box flex="grow" minWidth={160}>
                      <TextField
                        disabled={draft.isLocked}
                        onChange={(value) => handleRecipientChange({field: "name", index, value})}
                        placeholder="Name"
                        testID={`signing-recipient-${index}-name-input`}
                        title="Name"
                        value={r.name}
                      />
                    </Box>
                    <Box flex="grow" minWidth={200}>
                      <TextField
                        disabled={draft.isLocked}
                        onChange={(value) => handleRecipientChange({field: "email", index, value})}
                        placeholder="Email"
                        testID={`signing-recipient-${index}-email-input`}
                        title="Email"
                        type="email"
                        value={r.email}
                      />
                    </Box>
                    {!draft.isLocked && (
                      <Button
                        onClick={() => handleRemoveRecipient(r.id)}
                        testID={`signing-recipient-${index}-remove-button`}
                        text="Remove"
                        variant="ghost"
                      />
                    )}
                  </Box>
                ))}
                {!draft.isLocked && (
                  <Box alignItems="start">
                    <Button
                      iconName="plus"
                      onClick={handleAddRecipient}
                      testID="signing-add-recipient-button"
                      text="Add recipient"
                      variant="outline"
                    />
                  </Box>
                )}
              </Box>
            </Card>
            {!draft.isLocked && (
              <Box direction="row" gap={2} wrap>
                {FIELD_TYPES.map((type) => (
                  <Button
                    key={type}
                    onClick={() => handleAddField(type)}
                    testID={`signing-add-${type}-button`}
                    text={`Add ${type}`}
                    variant="outline"
                  />
                ))}
              </Box>
            )}
            <Placement
              locked={draft.isLocked}
              onChange={handleSpotsChange}
              onZoomChange={setZoom}
              pages={pages}
              participants={participants}
              spots={draft.spots}
              zoom={zoom}
            />
            {!draft.isLocked && draft.spots.length > 0 && (
              <Card padding={4}>
                <Box gap={3}>
                  <Heading size="sm">Fields</Heading>
                  {draft.spots.map((spot) => (
                    <Box alignItems="center" direction="row" gap={2} key={spot.id} wrap>
                      <Text>{`${spot.type} on page ${spot.page + 1}`}</Text>
                      {Platform.OS === "web"
                        ? createElement(
                            "select",
                            {
                              "aria-label": `Assignee for ${spot.type} field`,
                              "data-testid": "signing-spot-assignee-select",
                              onChange: (event: {target: {value: string}}) =>
                                handleSpotsChange(
                                  draft.spots.map((s) =>
                                    s.id === spot.id ? {...s, participantId: event.target.value} : s
                                  )
                                ),
                              value: spot.participantId,
                            },
                            participants.map((p) =>
                              createElement("option", {key: p.id, value: p.id}, p.name)
                            )
                          )
                        : null}
                      <Button
                        onClick={() =>
                          handleSpotsChange(draft.spots.filter((s) => s.id !== spot.id))
                        }
                        testID="signing-spot-remove-button"
                        text="Remove field"
                        variant="ghost"
                      />
                    </Box>
                  ))}
                </Box>
              </Card>
            )}
            {!draft.isLocked && (
              <Box alignItems="center" direction="row" gap={3}>
                <Button
                  onClick={handleReview}
                  testID="signing-review-button"
                  text="Review and send"
                />
                <Button
                  loading={isBusy}
                  onClick={handleSave}
                  testID="signing-save-draft-button"
                  text="Save draft"
                  variant="outline"
                />
                {savedText ? <Text testID="signing-saved-text">{savedText}</Text> : null}
              </Box>
            )}
          </>
        )}
      </Box>
    );
  }

  if (trackId) {
    return (
      <SigningTrack
        id={trackId}
        onClose={() => {
          setTrackId(null);
          void list.refetch();
        }}
      />
    );
  }

  const envelopes = Array.isArray(list.data) ? list.data : [];
  return (
    <Box gap={4} padding={4} scroll testID="signing-section">
      <Heading size="md">Signing</Heading>
      {allowUpload ? (
        <Box alignItems="start" gap={2}>
          <Button
            loading={isBusy}
            onClick={() => {
              const input = document.querySelector<HTMLInputElement>(
                '[data-testid="signing-upload-input"]'
              );
              input?.click();
            }}
            testID="signing-upload-button"
            text="Upload PDF"
          />
          {fileInput}
        </Box>
      ) : (
        <Box testID="signing-upload-disabled">
          <Text color="secondaryDark">
            Uploads are turned off, so new agreements cannot be prepared. Existing requests stay
            available.
          </Text>
        </Box>
      )}
      {errorBox}
      {list.isLoading && (
        <Box alignItems="center" testID="signing-loading">
          <Spinner />
        </Box>
      )}
      {list.isError && !list.isLoading && (
        <Box gap={2} testID="signing-error">
          <Text color="error">Could not load your signature requests.</Text>
          <Box alignItems="start">
            <Button
              onClick={() => {
                void list.refetch();
              }}
              testID="signing-retry-button"
              text="Retry"
              variant="outline"
            />
          </Box>
        </Box>
      )}
      {!list.isLoading && !list.isError && envelopes.length === 0 && (
        <Box testID="signing-empty">
          <Text color="secondaryDark">No signature requests yet. Upload a PDF to start one.</Text>
        </Box>
      )}
      {envelopes.map((envelope) => (
        <Card key={envelope.id} padding={3}>
          <Box alignItems="center" direction="row" gap={3} justifyContent="between">
            <Text testID={`signing-envelope-${envelope.id}`}>
              {`${envelope.status} · ${envelope.pageCount} pages · ${envelope.participantCount} recipients`}
            </Text>
            {envelope.status === "draft" && envelope.pageCount > 0 && (
              <Button
                onClick={() => openDraft(envelope.id)}
                testID="signing-resume-button"
                text="Resume"
                variant="outline"
              />
            )}
            {envelope.status !== "draft" && (
              <Button
                onClick={() => setTrackId(envelope.id)}
                testID={`signing-open-button-${envelope.id}`}
                text="Open"
                variant="outline"
              />
            )}
          </Box>
        </Card>
      ))}
    </Box>
  );
};
