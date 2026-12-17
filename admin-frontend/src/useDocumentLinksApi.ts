import {unwrapAdminEnvelope, useAdminRpc, useAdminRpcMutation} from "./useAdminRpc";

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

/** Share-link and request-link creation. The links router is mounted at `/document-links`. */
export const useDocumentLinksApi = (_basePath: string) => {
  const rpc = useAdminRpc();
  const options = {invalidatesTags: DOCUMENT_LINK_TAGS, transformResponse: unwrapAdminEnvelope};
  return {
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
  };
};
