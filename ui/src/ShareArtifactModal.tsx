import type React from "react";
import {useCallback, useMemo, useState} from "react";

import {Box} from "./Box";
import {Button} from "./Button";
import {FieldTitle} from "./fieldElements/FieldTitle";
import {Modal} from "./Modal";
import {SegmentedControl} from "./SegmentedControl";
import {SelectField} from "./SelectField";
import {Text} from "./Text";
import {TextField} from "./TextField";

/** The role a shared person gets on an artifact. */
export type ShareArtifactRole = "viewer" | "editor";

/** Who can see an artifact besides the people on its access list. */
export type ShareArtifactVisibility = "workspace" | "restricted";

/** One person on an artifact's access list. */
export interface ShareArtifactAccessEntry {
  email: string;
  role: ShareArtifactRole;
  /** Present for people the server already resolved; new entries carry only an email. */
  userId?: string;
}

/** What **Save** sends: the full access list and the visibility. */
export interface ShareArtifactPayload {
  access: {email: string; role: ShareArtifactRole}[];
  visibility: ShareArtifactVisibility;
}

/** The artifact being shared. */
export interface ShareArtifactModalArtifact {
  _id: string;
  access?: ShareArtifactAccessEntry[];
  name: string;
  /** Set for workspace artifacts. Personal artifacts have neither this nor `workspaceName`. */
  organizationId?: string | null;
  visibility: ShareArtifactVisibility;
  workspaceName?: string;
}

export interface ShareArtifactModalProps {
  artifact: ShareArtifactModalArtifact;
  onDismiss: () => void;
  /** Saves the access list. Reject to keep the modal open and show the error inline. */
  onSave: (payload: ShareArtifactPayload) => Promise<void>;
  visible: boolean;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VISIBILITY_OPTIONS: ShareArtifactVisibility[] = ["workspace", "restricted"];
const VISIBILITY_LABELS = ["Everyone in workspace", "Only people listed"];
const ROLE_OPTIONS = [
  {label: "Editor", value: "editor"},
  {label: "Viewer", value: "viewer"},
];
const ROLE_LABELS: Record<ShareArtifactRole, string> = {editor: "Editor", viewer: "Viewer"};
const FALLBACK_ERROR = "Couldn't save sharing";

const errorText = (error: unknown): string => {
  const candidate = error as {data?: {title?: unknown}; message?: unknown} | undefined;
  if (typeof candidate?.data?.title === "string" && candidate.data.title) {
    return candidate.data.title;
  }
  if (typeof candidate?.message === "string" && candidate.message) {
    return candidate.message;
  }
  return FALLBACK_ERROR;
};

const ShareArtifactModalContent: React.FC<Omit<ShareArtifactModalProps, "visible">> = ({
  artifact,
  onDismiss,
  onSave,
}) => {
  const isWorkspaceArtifact = Boolean(artifact.organizationId || artifact.workspaceName);
  const [visibility, setVisibility] = useState<ShareArtifactVisibility>(artifact.visibility);
  const [access, setAccess] = useState<ShareArtifactAccessEntry[]>(artifact.access ?? []);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ShareArtifactRole>("editor");
  const [saveError, setSaveError] = useState<string | undefined>();
  const [isSaving, setIsSaving] = useState(false);

  const normalizedEmail = email.trim().toLowerCase();
  const isAlreadyListed = access.some((entry) => entry.email.toLowerCase() === normalizedEmail);
  const canAdd = EMAIL_PATTERN.test(normalizedEmail) && !isAlreadyListed;

  const handleAdd = useCallback((): void => {
    if (!canAdd) {
      return;
    }
    setAccess((current) => [...current, {email: normalizedEmail, role}]);
    setEmail("");
  }, [canAdd, normalizedEmail, role]);

  const handleRemove = useCallback((removedEmail: string): void => {
    setAccess((current) => current.filter((entry) => entry.email !== removedEmail));
  }, []);

  const handleRoleChange = useCallback((value: string): void => {
    setRole(value === "viewer" ? "viewer" : "editor");
  }, []);

  const handleVisibilityChange = useCallback((index: number): void => {
    setVisibility(VISIBILITY_OPTIONS[index] ?? "workspace");
  }, []);

  const handleSave = useCallback(async (): Promise<void> => {
    setIsSaving(true);
    setSaveError(undefined);
    try {
      await onSave({
        access: access.map((entry) => ({email: entry.email, role: entry.role})),
        visibility,
      });
    } catch (error) {
      setSaveError(errorText(error));
      setIsSaving(false);
      return;
    }
    setIsSaving(false);
    onDismiss();
  }, [access, onDismiss, onSave, visibility]);

  const emailError = useMemo((): string | undefined => {
    if (normalizedEmail && isAlreadyListed) {
      return "Already on the list";
    }
    return undefined;
  }, [isAlreadyListed, normalizedEmail]);

  return (
    <Modal
      onDismiss={onDismiss}
      primaryButtonDisabled={isSaving}
      primaryButtonOnClick={handleSave}
      primaryButtonText="Save"
      secondaryButtonOnClick={onDismiss}
      secondaryButtonText="Cancel"
      testIDs={{primaryButton: "share-save", secondaryButton: "share-cancel"}}
      title={`Share "${artifact.name}"`}
      visible
    >
      <Box gap={4}>
        {isWorkspaceArtifact ? (
          <Box gap={2}>
            <Text>Who can see it</Text>
            <SegmentedControl
              items={VISIBILITY_LABELS}
              onChange={handleVisibilityChange}
              selectedIndex={Math.max(0, VISIBILITY_OPTIONS.indexOf(visibility))}
              size="sm"
              testID="share-visibility"
            />
          </Box>
        ) : null}
        <Box alignItems="end" direction="row" gap={2} wrap>
          <Box flex="grow" minWidth={200}>
            <TextField
              errorText={emailError}
              onChange={setEmail}
              placeholder="Email address"
              testID="share-email"
              title="Add people"
              type="email"
              value={email}
            />
          </Box>
          <Box width={140}>
            <FieldTitle text="Role" />
            {/* On web the picker drops the field's testID, so the trigger's wrapper carries it. */}
            <Box testID="share-role">
              <SelectField
                disableSearch
                onChange={handleRoleChange}
                options={ROLE_OPTIONS}
                placeholder="Role"
                requireValue
                value={role}
              />
            </Box>
          </Box>
          <Button
            disabled={!canAdd}
            onClick={handleAdd}
            testID="share-add"
            text="Add"
            variant="secondary"
          />
        </Box>
        {access.length === 0 ? (
          <Text color="secondaryLight" size="sm">
            No one else has access yet.
          </Text>
        ) : (
          <Box gap={2}>
            {access.map((entry) => (
              <Box
                alignItems="center"
                direction="row"
                gap={2}
                key={entry.email}
                testID={`share-entry-${entry.email}`}
              >
                <Box flex="grow">
                  <Text>{entry.email}</Text>
                </Box>
                <Text color="secondaryLight" size="sm">
                  {ROLE_LABELS[entry.role]}
                </Text>
                <Button
                  accessibilityLabel={`Remove ${entry.email}`}
                  onClick={() => handleRemove(entry.email)}
                  size="sm"
                  testID={`share-remove-${entry.email}`}
                  text="Remove"
                  variant="outline"
                />
              </Box>
            ))}
          </Box>
        )}
        {saveError ? (
          <Text color="error" testID="share-error">
            {saveError}
          </Text>
        ) : null}
      </Box>
    </Modal>
  );
};

/**
 * Share an artifact: choose who can see it (workspace artifacts only), add people by email as
 * Editor or Viewer, and remove people. **Save** sends the whole list; a rejected save shows the
 * server's error inline and keeps the modal open.
 */
export const ShareArtifactModal: React.FC<ShareArtifactModalProps> = ({visible, ...props}) => {
  // Mounting the content only while open resets the draft list each time the modal opens.
  if (!visible) {
    return null;
  }
  return <ShareArtifactModalContent {...props} />;
};
