import {APIError} from "@terreno/api";
import {sniffFileBytes} from "@terreno/blocks";

import {checkUploadBytes} from "./fileSniff";

/** Answered with 400 when an image's structure cannot be walked, so it cannot be cleaned. */
const UNREADABLE_IMAGE_TITLE = "Image could not be read";

/** Answered with 400 for HEIC and HEIF photos, which cannot be cleaned of their metadata here. */
const HEIF_TITLE = "HEIC photos are not supported. Upload a JPEG or PNG.";

class ImageStructureError extends Error {
  constructor() {
    super("Image structure is malformed");
    this.name = "ImageStructureError";
  }
}

const malformed = (): ImageStructureError => new ImageStructureError();

const normalizeType = (mimeType: string): string => mimeType.split(";")[0].trim().toLowerCase();

const HEIF_MIME_TYPES = new Set([
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
]);
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis"]);
// AVIF also uses these general brands, so they only count next to a HEVC brand.
const GENERAL_HEIF_BRANDS = new Set(["mif1", "msf1"]);

/** Whether a declared type is HEIC or HEIF. */
export const isHeifMimeType = (mimeType: string): boolean =>
  HEIF_MIME_TYPES.has(normalizeType(mimeType));

// An ISO-BMFF file opens with an `ftyp` box naming its major and compatible brands.
const isHeifBytes = (bytes: Buffer): boolean => {
  if (bytes.length < 16 || bytes.toString("latin1", 4, 8) !== "ftyp") {
    return false;
  }
  const boxSize = Math.min(bytes.readUInt32BE(0), bytes.length);
  const brands = [bytes.toString("latin1", 8, 12)];
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    brands.push(bytes.toString("latin1", offset, offset + 4));
  }
  if (HEIF_BRANDS.has(brands[0])) {
    return true;
  }
  return GENERAL_HEIF_BRANDS.has(brands[0]) && brands.some((brand) => HEIF_BRANDS.has(brand));
};

/**
 * Refuses HEIC and HEIF uploads, whether declared or only found in the bytes. Their metadata
 * cannot be removed here, so clients convert them to JPEG on the device before uploading.
 */
export const refuseHeif = ({buffer, mimeType}: {buffer: Buffer; mimeType: string}): void => {
  if (isHeifMimeType(mimeType) || isHeifBytes(buffer)) {
    throw heifRefusal();
  }
};

/** The 400 that answers a HEIC or HEIF upload. */
export const heifRefusal = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 400, title: HEIF_TITLE});

// --- JPEG -------------------------------------------------------------------------------------

const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_APP0 = 0xe0;
const JPEG_APP1 = 0xe1;
const JPEG_APP2 = 0xe2;
const JPEG_APP14 = 0xee;
const JPEG_APP15 = 0xef;
const JPEG_COM = 0xfe;
const ORIENTATION_TAG = 0x0112;
const EXIF_HEADER = Buffer.from("Exif\0\0", "latin1");
const ICC_HEADER = Buffer.from("ICC_PROFILE\0", "latin1");
const ADOBE_HEADER = Buffer.from("Adobe", "latin1");

const isStandaloneMarker = (marker: number): boolean =>
  marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);

const payloadStartsWith = (payload: Buffer, header: Buffer): boolean =>
  payload.length >= header.length && payload.subarray(0, header.length).equals(header);

// Reads IFD0's Orientation from an EXIF payload. Camera EXIF is often slightly off, so anything
// unreadable answers undefined and the segment is simply dropped.
const readOrientation = (payload: Buffer): number | undefined => {
  if (!payloadStartsWith(payload, EXIF_HEADER)) {
    return undefined;
  }
  const tiff = payload.subarray(EXIF_HEADER.length);
  if (tiff.length < 8) {
    return undefined;
  }
  const order = tiff.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") {
    return undefined;
  }
  const isLittle = order === "II";
  const u16 = (offset: number): number =>
    isLittle ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
  const u32 = (offset: number): number =>
    isLittle ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
  if (u16(2) !== 42) {
    return undefined;
  }
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) {
    return undefined;
  }
  const count = u16(ifd);
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > tiff.length) {
      return undefined;
    }
    // Orientation is one SHORT (type 3), stored inline in the entry's value field.
    if (u16(entry) === ORIENTATION_TAG && u16(entry + 2) === 3 && u32(entry + 4) === 1) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : undefined;
    }
  }
  return undefined;
};

// A big-endian APP1 EXIF segment holding only IFD0 with Orientation, so a rotated photo still
// displays upright once everything else in its EXIF is gone.
const orientationSegment = (orientation: number): Buffer => {
  const tiff = Buffer.alloc(26);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(ORIENTATION_TAG, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  tiff.writeUInt32BE(0, 22);
  const payload = Buffer.concat([EXIF_HEADER, tiff]);
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xff00 | JPEG_APP1, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
};

// APP0 (JFIF), the ICC profile, and Adobe's colour-transform flag change how pixels decode and
// hold nothing about the person or place, so they stay. Every other APPn and COM goes.
const keepsSegment = (marker: number, payload: Buffer): boolean => {
  if (marker === JPEG_APP0) {
    return true;
  }
  if (marker === JPEG_APP2) {
    return payloadStartsWith(payload, ICC_HEADER);
  }
  if (marker === JPEG_APP14) {
    return payloadStartsWith(payload, ADOBE_HEADER);
  }
  return !(marker === JPEG_COM || (marker >= JPEG_APP1 && marker <= JPEG_APP15));
};

// Skips entropy-coded scan data and answers the offset of the next real marker. `FF00` is a
// stuffed byte and `FFD0`-`FFD7` are restart markers, both part of the scan.
const endOfScan = (bytes: Buffer, start: number): number => {
  let offset = start;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const next = bytes[offset + 1];
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (next === 0xff) {
      offset += 1;
      continue;
    }
    return offset;
  }
  throw malformed();
};

// Walks every segment up to EOI. Bytes after EOI are dropped: phones append secondary images
// (MPF previews, gain maps) and motion-photo videos there, each with its own EXIF.
const stripJpeg = (bytes: Buffer): Buffer => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== JPEG_SOI) {
    throw malformed();
  }
  const parts: Buffer[] = [bytes.subarray(0, 2)];
  let orientationSlot: number | undefined;
  let orientation: number | undefined;
  let offset = 2;
  for (;;) {
    if (offset + 1 >= bytes.length || bytes[offset] !== 0xff) {
      throw malformed();
    }
    let markerAt = offset;
    while (markerAt + 1 < bytes.length && bytes[markerAt + 1] === 0xff) {
      markerAt += 1;
    }
    if (markerAt + 1 >= bytes.length) {
      throw malformed();
    }
    const marker = bytes[markerAt + 1];
    if (marker === JPEG_EOI) {
      parts.push(bytes.subarray(markerAt, markerAt + 2));
      break;
    }
    if (isStandaloneMarker(marker)) {
      parts.push(bytes.subarray(markerAt, markerAt + 2));
      offset = markerAt + 2;
      continue;
    }
    if (marker === JPEG_SOI || markerAt + 4 > bytes.length) {
      throw malformed();
    }
    const length = bytes.readUInt16BE(markerAt + 2);
    const end = markerAt + 2 + length;
    if (length < 2 || end > bytes.length) {
      throw malformed();
    }
    const payload = bytes.subarray(markerAt + 4, end);
    if (marker === JPEG_APP1 && orientationSlot === undefined) {
      const found = readOrientation(payload);
      if (found !== undefined || payloadStartsWith(payload, EXIF_HEADER)) {
        orientationSlot = parts.length;
        orientation = found;
      }
    }
    if (keepsSegment(marker, payload)) {
      parts.push(bytes.subarray(markerAt, end));
    }
    offset = end;
    if (marker === JPEG_SOS) {
      const scanEnd = endOfScan(bytes, end);
      parts.push(bytes.subarray(end, scanEnd));
      offset = scanEnd;
    }
  }
  if (orientationSlot !== undefined && orientation !== undefined && orientation !== 1) {
    parts.splice(orientationSlot, 0, orientationSegment(orientation));
  }
  return Buffer.concat(parts);
};

// --- PNG --------------------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// EXIF, free text (which cameras and editors fill with captions, software, and places), and the
// last-modified time. Each chunk carries its own CRC, so the rest are copied unchanged.
const PNG_DROPPED_CHUNKS = new Set(["eXIf", "tEXt", "iTXt", "zTXt", "tIME"]);

const stripPng = (bytes: Buffer): Buffer => {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw malformed();
  }
  const parts: Buffer[] = [PNG_SIGNATURE];
  let offset = PNG_SIGNATURE.length;
  for (;;) {
    if (offset + 12 > bytes.length) {
      throw malformed();
    }
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > bytes.length) {
      throw malformed();
    }
    if (!PNG_DROPPED_CHUNKS.has(type)) {
      parts.push(bytes.subarray(offset, end));
    }
    offset = end;
    // Anything after IEND is not part of the image, so it is not kept.
    if (type === "IEND") {
      return Buffer.concat(parts);
    }
  }
};

// --- WebP -------------------------------------------------------------------------------------

const VP8X_EXIF_FLAG = 0x08;
const VP8X_XMP_FLAG = 0x04;
const WEBP_DROPPED_CHUNKS = new Set(["EXIF", "XMP "]);

const stripWebp = (bytes: Buffer): Buffer => {
  if (
    bytes.length < 12 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  ) {
    throw malformed();
  }
  const riffEnd = 8 + bytes.readUInt32LE(4);
  if (riffEnd > bytes.length || riffEnd < 12) {
    throw malformed();
  }
  const chunks: Buffer[] = [];
  let offset = 12;
  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      throw malformed();
    }
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const dataEnd = offset + 8 + size;
    // Odd-sized chunks carry one padding byte; a writer may leave it off the very last chunk.
    const end = Math.min(dataEnd + (size % 2), riffEnd);
    if (dataEnd > riffEnd) {
      throw malformed();
    }
    if (!WEBP_DROPPED_CHUNKS.has(type)) {
      const chunk = Buffer.alloc(8 + size + (size % 2));
      bytes.copy(chunk, 0, offset, end);
      if (type === "VP8X" && size > 0) {
        chunk[8] &= ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG);
      }
      chunks.push(chunk);
    }
    offset = end;
  }
  if (chunks.length === 0) {
    throw malformed();
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
};

// GIFs pass through untouched. Cameras and phones never write GIF, so it carries no camera EXIF;
// only an editor can add metadata, as a comment or an XMP application extension.
const STRIPPERS: Record<string, (bytes: Buffer) => Buffer> = {
  "image/jpeg": stripJpeg,
  "image/png": stripPng,
  "image/webp": stripWebp,
};

/**
 * Removes metadata that can identify a person or place (EXIF with GPS, XMP, IPTC, comments,
 * text chunks) from a JPEG, PNG, or WebP, keeping what decoding needs (ICC profile, a non-default
 * EXIF orientation). Other types are returned unchanged. Throws when the image cannot be walked.
 */
const stripImageMetadata = ({bytes, mimeType}: {bytes: Buffer; mimeType: string}): Buffer => {
  const type = normalizeType(mimeType);
  // Own keys only: a client-sent type such as "constructor" must not reach Object.prototype.
  const strip = Object.hasOwn(STRIPPERS, type) ? STRIPPERS[type] : undefined;
  return strip ? strip(bytes) : bytes;
};

/**
 * The bytes an upload is stored with: image metadata removed, still the same type. The image type
 * comes from the bytes when they are a JPEG, PNG, or WebP, so an image an owner allowed under a
 * looser type (such as `application/octet-stream`) is cleaned too. Throws a 400 APIError when the
 * image cannot be read.
 */
export const storableUploadBytes = ({
  buffer,
  mimeType,
}: {
  buffer: Buffer;
  mimeType: string;
}): Buffer => {
  const unreadable = (): APIError =>
    new APIError({disableExternalErrorTracking: true, status: 400, title: UNREADABLE_IMAGE_TITLE});
  const sniffed = sniffFileBytes(buffer);
  const imageType = Object.hasOwn(STRIPPERS, sniffed) ? sniffed : mimeType;
  let stripped: Buffer;
  try {
    stripped = stripImageMetadata({bytes: buffer, mimeType: imageType});
  } catch (error: unknown) {
    if (error instanceof ImageStructureError || error instanceof RangeError) {
      throw unreadable();
    }
    throw error;
  }
  if (stripped !== buffer && !checkUploadBytes({buffer: stripped, mimeType: imageType}).ok) {
    throw unreadable();
  }
  return stripped;
};
