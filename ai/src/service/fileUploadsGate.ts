import {APIError} from "@terreno/api";
import type express from "express";

/** Static switch, or a per-request check (for example a feature flag). */
export type FileUploadsEnabled = boolean | ((req: express.Request) => boolean | Promise<boolean>);

/**
 * Reject the request when file uploads are turned off.
 * Missing or `true` leaves uploads enabled.
 */
export const assertFileUploadsEnabled = async (
  req: express.Request,
  fileUploadsEnabled: FileUploadsEnabled | undefined
): Promise<void> => {
  if (!(await isFileUploadsEnabled(req, fileUploadsEnabled))) {
    throw new APIError({status: 403, title: "File uploads are disabled"});
  }
};

/** Whether the host allows file uploads for this request. Missing or `true` allows them. */
export const isFileUploadsEnabled = async (
  req: express.Request,
  fileUploadsEnabled: FileUploadsEnabled | undefined
): Promise<boolean> => {
  if (fileUploadsEnabled === undefined || fileUploadsEnabled === true) {
    return true;
  }
  return typeof fileUploadsEnabled === "function"
    ? Boolean(await fileUploadsEnabled(req))
    : fileUploadsEnabled;
};
