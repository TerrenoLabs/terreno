import {isTextFileMimeType, sniffFileBytes} from "@terreno/blocks";

export type UploadByteCheck = {ok: true} | {ok: false; reason: string};

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const OLE_TYPES = new Set(["application/msword", "application/vnd.ms-excel"]);
const IMAGE_AND_PDF_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
// Office files list `[Content_Types].xml` first, so its entry header is inside this window.
const ZIP_ENTRY_WINDOW = 2048;
const ZIP_ENTRY_NAME = "[Content_Types].xml";
const ZIP_LOCAL_HEADER_SIZE = 30;
const ZIP_DATA_DESCRIPTOR_FLAG = 0x0008;

// Walks the ZIP local file headers inside the window and looks for an entry with this exact
// name, so the name appearing inside some entry's data does not count.
const hasZipEntry = (buffer: Buffer, entryName: string): boolean => {
  const windowEnd = Math.min(buffer.length, ZIP_ENTRY_WINDOW);
  let offset = 0;
  while (
    offset + ZIP_LOCAL_HEADER_SIZE <= windowEnd &&
    startsWith(buffer.subarray(offset), ZIP_SIGNATURE)
  ) {
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + ZIP_LOCAL_HEADER_SIZE;
    if (nameStart + nameLength > windowEnd) {
      return false;
    }
    if (buffer.toString("utf8", nameStart, nameStart + nameLength) === entryName) {
      return true;
    }
    // Flag bit 3 means the sizes follow the data, so the next header cannot be located. A zero
    // size without that flag is an ordinary empty entry, such as a directory.
    const usesDataDescriptor = (buffer.readUInt16LE(offset + 6) & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;
    if (usesDataDescriptor && compressedSize === 0) {
      return false;
    }
    offset = nameStart + nameLength + extraLength + compressedSize;
  }
  return false;
};

const startsWith = (buffer: Buffer, signature: number[]): boolean =>
  buffer.length >= signature.length && signature.every((byte, index) => buffer[index] === byte);

const decodeUtf8 = (buffer: Buffer): string | undefined => {
  try {
    return new TextDecoder("utf-8", {fatal: true}).decode(buffer);
  } catch {
    return undefined;
  }
};

const mismatch = (declared: string): UploadByteCheck => ({
  ok: false,
  reason: `The file's content is not ${declared}`,
});

const normalizeType = (mimeType: string): string => mimeType.split(";")[0].trim().toLowerCase();

const CHECKED_TYPES = new Set([
  ...IMAGE_AND_PDF_TYPES,
  ...OLE_TYPES,
  DOCX,
  XLSX,
  "image/svg+xml",
  "application/json",
  "text/plain",
  "text/csv",
]);

/** Whether `checkUploadBytes` knows this type. Owners may still allow types it does not know. */
export const hasByteCheck = (mimeType: string): boolean =>
  CHECKED_TYPES.has(normalizeType(mimeType));

export const MISMATCH_TITLE = "File content does not match its type";

/**
 * Checks that an upload's bytes are what its declared type says, so a renamed or crafted file
 * cannot pass as a type the owner allowed. Types with no check here are refused.
 */
export const checkUploadBytes = ({
  buffer,
  mimeType,
}: {
  buffer: Buffer;
  mimeType: string;
}): UploadByteCheck => {
  const declared = normalizeType(mimeType);
  if (buffer.length === 0) {
    return {ok: false, reason: "The file is empty"};
  }
  if (IMAGE_AND_PDF_TYPES.has(declared)) {
    return sniffFileBytes(buffer) === declared ? {ok: true} : mismatch(declared);
  }
  if (declared === DOCX || declared === XLSX) {
    return hasZipEntry(buffer, ZIP_ENTRY_NAME) ? {ok: true} : mismatch(declared);
  }
  if (OLE_TYPES.has(declared)) {
    return startsWith(buffer, OLE_SIGNATURE) ? {ok: true} : mismatch(declared);
  }
  if (declared === "image/svg+xml") {
    const text = decodeUtf8(buffer);
    return text?.includes("<svg") ? {ok: true} : mismatch(declared);
  }
  if (isTextFileMimeType(declared)) {
    if (sniffFileBytes(buffer) !== "text") {
      return mismatch(declared);
    }
    if (declared === "application/json") {
      try {
        JSON.parse(decodeUtf8(buffer) ?? "");
      } catch {
        return mismatch(declared);
      }
    }
    return {ok: true};
  }
  return {ok: false, reason: `No content check exists for ${declared}`};
};
