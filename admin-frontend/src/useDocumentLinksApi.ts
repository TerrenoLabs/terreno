import {
  unwrapAdminEnvelope,
  useAdminRpc,
  useAdminRpcMutation,
  useAdminRpcQuery,
} from "./useAdminRpc";

/** Links per page of the owner's Links view. A full page means another page may follow. */
export const LINKS_PAGE_SIZE = 50;

const DOCUMENT_LINK_TAGS = ["documentLinks"] as const;

export type CreateShareBody = {
  key: string;
  recipientEmail: string;
  expiresInHours: number;
  maxDownloads: number | null;
  sendEmail: boolean;
  note?: string;
};

export type CreateRequestBody = {
  recipientEmail: string;
  expiresInHours: number;
  maxFiles: number;
  sendEmail: boolean;
  note?: string;
};

export interface DocumentLinkRow {
  _id: string;
  created: string;
  downloadCount: number;
  expiresAt: string;
  fileName?: string | null;
  filesReceived: number;
  kind: "share" | "request";
  maxDownloads: number | null;
  maxFiles: number | null;
  note?: string | null;
  recipientEmail: string;
  revokedAt: string | null;
  status: "active" | "expired" | "revoked" | "used" | "locked";
}

export interface DocumentLinkActivityRow {
  created: string;
  ip?: string;
  recipientEmail?: string;
  shareAction: string;
}

const asRows = <T>(value: unknown): T[] => {
  if (Array.isArray(value)) {
    return value as T[];
  }
  const data = (value as {data?: unknown} | undefined)?.data;
  return Array.isArray(data) ? (data as T[]) : [];
};

/** Share-link and request-link creation. The links router is mounted at `/document-links`. */
export const useDocumentLinksApi = (_basePath: string) => {
  const rpc = useAdminRpc();
  const options = {invalidatesTags: DOCUMENT_LINK_TAGS, transformResponse: unwrapAdminEnvelope};
  return {
    useActivityQuery: (id: string | null) => {
      const query = useAdminRpcQuery<DocumentLinkActivityRow[]>({
        providesTags: DOCUMENT_LINK_TAGS,
        rpc,
        skip: !id,
        transformResponse: asRows,
        url: `/document-links/${id}/activity`,
      });
      return query;
    },
    useCreateRequestMutation: () => {
      const [trigger, meta] = useAdminRpcMutation(rpc, options);
      return [
        (body: CreateRequestBody) =>
          trigger({body, method: "POST", url: "/document-links/request"}),
        meta,
      ] as const;
    },
    useCreateShareMutation: () => {
      const [trigger, meta] = useAdminRpcMutation(rpc, options);
      return [
        (body: CreateShareBody) => trigger({body, method: "POST", url: "/document-links/share"}),
        meta,
      ] as const;
    },
    useLinksQuery: (page = 1) =>
      useAdminRpcQuery<DocumentLinkRow[]>({
        providesTags: DOCUMENT_LINK_TAGS,
        rpc,
        transformResponse: asRows,
        url: `/document-links?limit=${LINKS_PAGE_SIZE}&page=${page}`,
      }),
    useRevokeMutation: () => {
      const [trigger, meta] = useAdminRpcMutation(rpc, options);
      return [
        (id: string) => trigger({method: "POST", url: `/document-links/${id}/revoke`}),
        meta,
      ] as const;
    },
  };
};
