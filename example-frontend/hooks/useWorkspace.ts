import {useSession} from "@terreno/syncdb/auth";
import {useApiClient} from "@terreno/syncdb/react";
import {useStoredState} from "@terreno/ui";
import {useCallback, useEffect, useMemo, useSyncExternalStore} from "react";

import {type UsersWorkspacesRes, useUsersWorkspacesQuery} from "@/store/apiSdk";
import {
  getActiveWorkspaceId,
  getIsWorkspaceHydrated,
  setActiveWorkspaceId,
  subscribeToWorkspace,
  WORKSPACE_STORAGE_KEY,
} from "@/store/workspace";

/** One option in the workspace picker. `null` is Personal. */
export interface WorkspaceOption {
  id: string | null;
  name: string;
}

export const PERSONAL_WORKSPACE_NAME = "Personal";

export interface UseWorkspaceResult {
  /** True until the stored choice is read; requests wait so they reach the right workspace. */
  isLoading: boolean;
  /** Personal first, then each org the user is an active member of. */
  options: WorkspaceOption[];
  setWorkspaceId: (organizationId: string | null) => void;
  workspaceId: string | null;
  /** The picked org's name; undefined for Personal. */
  workspaceName?: string;
}

/** The workspaces route answers an array; tolerate a list envelope too. */
const workspacesOf = (data: unknown): UsersWorkspacesRes => {
  if (Array.isArray(data)) {
    return data as UsersWorkspacesRes;
  }
  const wrapped = (data as {data?: unknown} | undefined)?.data;
  return Array.isArray(wrapped) ? (wrapped as UsersWorkspacesRes) : [];
};

/**
 * The workspace the Studio and AI tabs work in. The choice is kept with `useStoredState` and
 * mirrored into `store/workspace`, which the request client and the chat stream read for
 * `X-Organization-Id`. Every screen using this hook sees the same live value.
 */
export const useWorkspace = (): UseWorkspaceResult => {
  const apiClient = useApiClient();
  const {userId} = useSession();
  const [storedWorkspaceId, setStoredWorkspaceId, isStoredLoading] = useStoredState<string | null>(
    WORKSPACE_STORAGE_KEY,
    null
  );
  const workspaceId = useSyncExternalStore(
    subscribeToWorkspace,
    getActiveWorkspaceId,
    getActiveWorkspaceId
  );
  const isHydrated = useSyncExternalStore(
    subscribeToWorkspace,
    getIsWorkspaceHydrated,
    getIsWorkspaceHydrated
  );
  const {data, isSuccess} = useUsersWorkspacesQuery(undefined, {skip: !userId});
  const workspaces = useMemo(() => workspacesOf(data), [data]);

  // Load the stored choice once per app session; later changes go through setWorkspaceId.
  useEffect(() => {
    if (!isStoredLoading && !getIsWorkspaceHydrated()) {
      setActiveWorkspaceId(storedWorkspaceId ?? null);
    }
  }, [isStoredLoading, storedWorkspaceId]);

  const setWorkspaceId = useCallback(
    (organizationId: string | null): void => {
      if ((organizationId || null) === getActiveWorkspaceId()) {
        return;
      }
      setActiveWorkspaceId(organizationId);
      void setStoredWorkspaceId(organizationId || null);
      // Cached artifact reads belong to the previous workspace.
      apiClient.invalidateTags(["artifacts"]);
    },
    [apiClient, setStoredWorkspaceId]
  );

  // A stored org the user no longer belongs to (or another account's choice) falls back to Personal.
  useEffect(() => {
    if (!isHydrated || !isSuccess || !workspaceId) {
      return;
    }
    if (!workspaces.some((workspace) => workspace._id === workspaceId)) {
      setWorkspaceId(null);
    }
  }, [isHydrated, isSuccess, setWorkspaceId, workspaceId, workspaces]);

  const options = useMemo(
    (): WorkspaceOption[] => [
      {id: null, name: PERSONAL_WORKSPACE_NAME},
      ...workspaces.map((workspace) => ({id: workspace._id, name: workspace.name})),
    ],
    [workspaces]
  );

  const workspaceName = workspaceId
    ? workspaces.find((workspace) => workspace._id === workspaceId)?.name
    : undefined;

  return {isLoading: !isHydrated, options, setWorkspaceId, workspaceId, workspaceName};
};
