/**
 * The workspace the user picked in Studio or AI: **Personal** (`null`) or an organization id.
 * The choice is persisted with `useStoredState` (see `hooks/useWorkspace.ts`); this module holds
 * the live value so the request client and the `/gpt/prompt` stream read the same one.
 */

/** The header the artifact routes and the chat turn read the workspace from. */
export const ORGANIZATION_ID_HEADER = "X-Organization-Id";

/** `useStoredState` key for the picked workspace. */
export const WORKSPACE_STORAGE_KEY = "workspaceOrganizationId";

/** Headers for a workspace: `X-Organization-Id` for an org, none for Personal. */
export const workspaceHeaders = (
  selectedOrganizationId: string | null | undefined
): Record<string, string> => {
  if (!selectedOrganizationId) {
    return {};
  }
  return {[ORGANIZATION_ID_HEADER]: selectedOrganizationId};
};

type Listener = () => void;

let activeWorkspaceId: string | null = null;
let isWorkspaceHydrated = false;
const listeners = new Set<Listener>();

/** The workspace requests go to right now; `null` is Personal. */
export const getActiveWorkspaceId = (): string | null => activeWorkspaceId;

/** True once the stored choice was read, so requests never go out to the wrong workspace. */
export const getIsWorkspaceHydrated = (): boolean => isWorkspaceHydrated;

/** Sets the live workspace and tells every subscribed screen. */
export const setActiveWorkspaceId = (organizationId: string | null | undefined): void => {
  const next = organizationId || null;
  const changed = next !== activeWorkspaceId || !isWorkspaceHydrated;
  activeWorkspaceId = next;
  isWorkspaceHydrated = true;
  if (changed) {
    for (const listener of listeners) {
      listener();
    }
  }
};

export const subscribeToWorkspace = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
};
