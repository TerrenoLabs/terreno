import {APIError} from "@terreno/api";

const BYTES_PER_MB = 1024 * 1024;

const megabytesToBytes = (name: string, raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const megabytes = Number(raw);
  if (!Number.isFinite(megabytes) || megabytes <= 0) {
    throw new APIError({
      detail: `${name} is "${raw}"`,
      status: 500,
      title: `${name} must be a positive number of megabytes`,
    });
  }
  return Math.floor(megabytes * BYTES_PER_MB);
};

/**
 * Upload size limits for `DocumentStorageApp`, read from `DOCUMENT_MAX_FILE_SIZE_MB` (owner
 * uploads) and `DOCUMENT_LINK_MAX_UPLOAD_MB` (request-link uploads). Unset values keep the
 * package defaults; anything that is not a positive number stops the server at startup.
 */
export const documentUploadLimitsFromEnv = (
  env: NodeJS.ProcessEnv
): {maxFileSize?: number; maxUploadFileSize?: number} => {
  const maxFileSize = megabytesToBytes("DOCUMENT_MAX_FILE_SIZE_MB", env.DOCUMENT_MAX_FILE_SIZE_MB);
  const maxUploadFileSize = megabytesToBytes(
    "DOCUMENT_LINK_MAX_UPLOAD_MB",
    env.DOCUMENT_LINK_MAX_UPLOAD_MB
  );
  return {
    ...(maxFileSize !== undefined ? {maxFileSize} : {}),
    ...(maxUploadFileSize !== undefined ? {maxUploadFileSize} : {}),
  };
};
