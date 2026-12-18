import {useDocumentLinksApi as useRealDocumentLinksApi} from "../useDocumentLinksApi";

// Copied at load: `mock.module` rewrites live import bindings, which would make the double call itself.
const realUseDocumentLinksApi = useRealDocumentLinksApi;

// Shared double for `useDocumentLinksApi`. Test files register it with
// `mock.module("../useDocumentLinksApi", ...)` so one state object serves every file in a run.
export interface DocumentLinksMockState {
  requestCalls: unknown[];
  shareCalls: unknown[];
  requestImpl: (body: unknown) => Promise<unknown>;
  shareImpl: (body: unknown) => Promise<unknown>;
  isLoading: boolean;
}

export const documentLinksMock: DocumentLinksMockState = {
  isLoading: false,
  requestCalls: [],
  requestImpl: async () => ({url: "http://localhost:8082/upload/req-token"}),
  shareCalls: [],
  shareImpl: async () => ({url: "http://localhost:8082/share/abc123"}),
};

export const resetDocumentLinksMock = (): void => {
  documentLinksMock.isLoading = false;
  documentLinksMock.requestCalls = [];
  documentLinksMock.shareCalls = [];
  documentLinksMock.requestImpl = async () => ({url: "http://localhost:8082/upload/req-token"});
  documentLinksMock.shareImpl = async () => ({url: "http://localhost:8082/share/abc123"});
};

export const createDocumentLinksApiDouble = () => ({
  // Keeps the real list, activity and revoke hooks: `mock.module` is process-wide, so other
  // suites (DocumentLinksList) still resolve this module and need those hooks.
  useDocumentLinksApi: (basePath: string) => ({
    useActivityQuery: (id: string | null) => realUseDocumentLinksApi(basePath).useActivityQuery(id),
    useCreateRequestMutation: () => [
      (body: unknown) => ({
        unwrap: async () => {
          documentLinksMock.requestCalls.push(body);
          return documentLinksMock.requestImpl(body);
        },
      }),
      {isLoading: documentLinksMock.isLoading},
    ],
    useCreateShareMutation: () => [
      (body: unknown) => ({
        unwrap: async () => {
          documentLinksMock.shareCalls.push(body);
          return documentLinksMock.shareImpl(body);
        },
      }),
      {isLoading: documentLinksMock.isLoading},
    ],
    useLinksQuery: (page?: number) => realUseDocumentLinksApi(basePath).useLinksQuery(page),
    useRevokeMutation: () => realUseDocumentLinksApi(basePath).useRevokeMutation(),
  }),
});
