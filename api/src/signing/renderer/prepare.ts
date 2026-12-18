import {createHash} from "node:crypto";

import {PDFiumLibrary} from "@hyzyla/pdfium";
import {PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream} from "pdf-lib";
import {PNG} from "pngjs";

import type {SigningStoragePort} from "../contracts";

export interface PrepareLimits {
  maxBytes: number;
  maxPages: number;
  maxPixels: number;
}

export const DEFAULT_PREPARE_LIMITS: PrepareLimits = {
  maxBytes: 20 * 1024 * 1024,
  maxPages: 100,
  maxPixels: 20_000_000,
};

export type SigningRenderErrorCode =
  | "active"
  | "corrupt"
  | "encrypted"
  | "missing"
  | "not-pdf"
  | "signed"
  | "too-large"
  | "too-many-pages"
  | "too-many-pixels";

export class SigningRenderError extends Error {
  public code: SigningRenderErrorCode;

  constructor(code: SigningRenderErrorCode, message: string, options?: {cause?: unknown}) {
    super(message, options);
    this.name = "SigningRenderError";
    this.code = code;
  }
}

export interface PreparedPage {
  height: number;
  index: number;
  png: Buffer;
  sha256: string;
  width: number;
}

export interface PreparedDocument {
  originalSha256: string;
  pages: PreparedPage[];
}

export interface PrepareInput {
  envelopeId: string;
  limits?: Partial<PrepareLimits>;
  storage: SigningStoragePort;
}

// Pages render at one pixel per PDF point, so stored geometry and review pixels share a scale.
const PIXELS_PER_POINT = 1;

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// Name tokens that mark a document we refuse to freeze. Scanned on the raw bytes so they are
// rejected before any parser allocates memory for the file.
const UNSAFE_MARKERS: {code: SigningRenderErrorCode; pattern: RegExp}[] = [
  {code: "encrypted", pattern: /\/Encrypt\b/},
  {code: "signed", pattern: /\/ByteRange\b|\/Type\s*\/Sig\b|\/adbe\.pkcs7|\/ETSI\.CAdES/},
  {
    code: "active",
    pattern:
      /\/JavaScript\b|\/JS\b|\/Launch\b|\/OpenAction\b|\/EmbeddedFile\b|\/EmbeddedFiles\b|\/RichMedia\b|\/SubmitForm\b|\/ImportData\b/,
  },
];

const assertSafeBytes = (bytes: Buffer): void => {
  if (!bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) {
    throw new SigningRenderError("not-pdf", "Staged upload is not a PDF");
  }
  const text = bytes.toString("latin1");
  for (const {code, pattern} of UNSAFE_MARKERS) {
    if (pattern.test(text)) {
      throw new SigningRenderError(code, `Staged PDF rejected: ${code}`);
    }
  }
};

const ACTIVE_NAMES = new Set([
  "JavaScript",
  "JS",
  "Launch",
  "OpenAction",
  "EmbeddedFile",
  "EmbeddedFiles",
  "RichMedia",
  "SubmitForm",
  "ImportData",
]);

const isActiveName = (name: PDFName): boolean => ACTIVE_NAMES.has(name.decodeText());

// Walks one parsed object looking for active-content names as dictionary keys or name values.
const hasActiveContent = (root: unknown): boolean => {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node instanceof PDFName) {
      if (isActiveName(node)) {
        return true;
      }
      continue;
    }
    const dict =
      node instanceof PDFStream || node instanceof PDFRawStream
        ? node.dict
        : node instanceof PDFDict
          ? node
          : undefined;
    if (dict) {
      for (const [key, value] of dict.entries()) {
        if (isActiveName(key)) {
          return true;
        }
        pending.push(value);
      }
      continue;
    }
    if (node instanceof PDFArray) {
      for (const item of node.asArray()) {
        pending.push(item);
      }
    }
  }
  return false;
};

// pdf-lib expands compressed object streams on load, so this sees objects the raw-byte scan
// cannot. A file pdf-lib cannot parse is left for PDFium to judge as corrupt.
const assertNoActiveObjects = async (bytes: Buffer): Promise<void> => {
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, {ignoreEncryption: true, updateMetadata: false});
  } catch {
    return;
  }
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (hasActiveContent(object)) {
      throw new SigningRenderError("active", "Staged PDF rejected: active");
    }
  }
  if (hasActiveContent(pdf.context.trailerInfo.Root)) {
    throw new SigningRenderError("active", "Staged PDF rejected: active");
  }
};

const encodePng = ({
  data,
  height,
  width,
}: {
  data: Uint8Array;
  height: number;
  width: number;
}): Buffer => {
  const png = new PNG({height, width});
  png.data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return PNG.sync.write(png);
};

/**
 * Freezes a staged upload: reads it once, validates it, rasterizes each page on its displayed
 * (rotated, cropped) box, and writes the original and page images create-only. Everything is
 * validated and rendered before the first write so a rejection leaves nothing behind.
 */
export const prepare = async ({
  envelopeId,
  limits,
  storage,
}: PrepareInput): Promise<PreparedDocument> => {
  const caps = {...DEFAULT_PREPARE_LIMITS, ...limits};
  const bytes = await storage.get(`staging/${envelopeId}`);
  if (!bytes) {
    throw new SigningRenderError("missing", "No staged upload for this envelope");
  }
  if (bytes.length > caps.maxBytes) {
    throw new SigningRenderError("too-large", "Staged upload exceeds the size cap");
  }
  assertSafeBytes(bytes);
  await assertNoActiveObjects(bytes);

  const library = await PDFiumLibrary.init();
  try {
    let document: Awaited<ReturnType<PDFiumLibrary["loadDocument"]>>;
    try {
      document = await library.loadDocument(bytes);
    } catch (error) {
      throw new SigningRenderError("corrupt", "Staged PDF could not be parsed", {cause: error});
    }
    try {
      const pageCount = document.getPageCount();
      if (pageCount > caps.maxPages) {
        throw new SigningRenderError("too-many-pages", "Staged PDF exceeds the page cap");
      }
      if (pageCount < 1) {
        throw new SigningRenderError("corrupt", "Staged PDF has no pages");
      }

      // Check every page's decoded size before rasterizing any of them.
      for (let index = 0; index < pageCount; index += 1) {
        const size = document.getPage(index).getOriginalSize();
        const width = Math.round(size.originalWidth * PIXELS_PER_POINT);
        const height = Math.round(size.originalHeight * PIXELS_PER_POINT);
        if (width < 1 || height < 1 || width * height > caps.maxPixels) {
          throw new SigningRenderError("too-many-pixels", "A page exceeds the pixel cap");
        }
      }

      const pages: PreparedPage[] = [];
      for (let index = 0; index < pageCount; index += 1) {
        const rendered = await document.getPage(index).render({
          render: "bitmap",
          scale: PIXELS_PER_POINT,
        });
        const png = encodePng({
          data: rendered.data,
          height: rendered.height,
          width: rendered.width,
        });
        pages.push({
          height: rendered.height,
          index,
          png,
          sha256: sha256Hex(png),
          width: rendered.width,
        });
      }

      await storage.put(`review/${envelopeId}/original.pdf`, bytes);
      for (const page of pages) {
        await storage.put(`review/${envelopeId}/page-${page.index}.png`, page.png);
      }
      return {originalSha256: sha256Hex(bytes), pages};
    } finally {
      document.destroy();
    }
  } finally {
    library.destroy();
  }
};
