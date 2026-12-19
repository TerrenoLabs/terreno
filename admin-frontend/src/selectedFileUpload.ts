import type {SelectedFile} from "@terreno/ui";
import {Platform} from "react-native";

/**
 * The non-image types document storage accepts by default. Photos come through Photo Library
 * and Take Photo instead, so the document picker offers only these.
 */
export const DOCUMENT_UPLOAD_TYPES = [
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];

/** Longest side, in pixels, a picked photo is scaled to before upload. */
export const UPLOAD_MAX_IMAGE_DIMENSION = 2560;

const BYTES_PER_MB = 1024 * 1024;

/** "Up to 25 MB per file" from a byte limit; one decimal when the limit is not whole megabytes. */
export const uploadSizeLimitText = (bytes: number): string => {
  const megabytes = bytes / BYTES_PER_MB;
  const shown = Number.isInteger(megabytes) ? String(megabytes) : megabytes.toFixed(1);
  return `Up to ${shown} MB per file`;
};

/** True when the picker reported a size and it is over a positive limit. */
export const isOverSizeLimit = ({
  file,
  maxFileSize,
}: {
  file: SelectedFile;
  maxFileSize?: number | null;
}): boolean =>
  typeof maxFileSize === "number" &&
  maxFileSize > 0 &&
  typeof file.size === "number" &&
  file.size > maxFileSize;

/**
 * Adds a picked file to a multipart form as `file`. Web reads the `data:` URL into a Blob;
 * native passes React Native's `{uri, name, type}` part, so the declared type reaches the server
 * even when a `file://` blob would carry none.
 */
export const appendSelectedFile = async ({
  file,
  form,
  platformOS = Platform.OS,
}: {
  file: SelectedFile;
  form: Pick<FormData, "append">;
  platformOS?: string;
}): Promise<void> => {
  if (platformOS === "web") {
    const blob = await (await fetch(file.uri)).blob();
    form.append("file", blob, file.name);
    return;
  }
  form.append("file", {name: file.name, type: file.mimeType, uri: file.uri} as unknown as Blob);
};
