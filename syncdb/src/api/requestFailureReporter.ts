/** A failed request, as handed to the dev browser-log bridge. */
export interface RequestFailure {
  code?: string;
  hint?: string;
  message: string;
  method: string;
  requestId: string;
  status: number;
  url: string;
}

type RequestFailureReporter = (failure: RequestFailure) => void;

let reporter: RequestFailureReporter | undefined;

/** Registers the single listener for failed requests; pass `undefined` to remove it. */
export const setRequestFailureReporter = (next: RequestFailureReporter | undefined): void => {
  reporter = next;
};

/** Never throws: reporting is a dev aid and must not change how a request fails. */
export const reportRequestFailure = (failure: RequestFailure): void => {
  try {
    reporter?.(failure);
  } catch {
    // Dev-only bridge.
  }
};

/** A uuid for `x-request-id`, with a Math.random fallback for runtimes without `crypto.randomUUID`. */
export const createRequestId = (): string => {
  const cryptoApi = (globalThis as {crypto?: {randomUUID?: () => string}}).crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    return (char === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
};
