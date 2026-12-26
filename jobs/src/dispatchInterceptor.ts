import type {DispatchOptions} from "./defineJob";
import type {JobDocument} from "./modelTypes";

export interface InterceptedDispatch {
  name: string;
  options: Record<string, unknown>;
  payload: unknown;
}

export type DispatchInterceptor = (dispatch: InterceptedDispatch) => JobDocument;

let activeInterceptor: DispatchInterceptor | undefined;

export const getDispatchInterceptor = (): DispatchInterceptor | undefined => activeInterceptor;

export const setDispatchInterceptor = (interceptor: DispatchInterceptor | undefined): void => {
  activeInterceptor = interceptor;
};

/** Options as recorded for a typed dispatch: only the keys the caller set. */
export const toRecordedOptions = (opts: DispatchOptions | undefined): Record<string, unknown> => ({
  ...opts,
});
