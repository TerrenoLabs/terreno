import {describe, expect, it} from "bun:test";
import {isAPIError} from "@terreno/api";

import {checkUploadBytes} from "./fileSniff";
import {isHeifMimeType, refuseHeif, storableUploadBytes} from "./imageMetadata";
import {
  adobeSegment,
  commentSegment,
  crc32,
  exifSegment,
  FAKE_GPS_TEXT,
  heif,
  iccSegment,
  iptcSegment,
  jfifSegment,
  jpeg,
  PNG_SIGNATURE,
  png,
  pngChunk,
  vp8x,
  webp,
  webpChunk,
  webpWithMetadata,
  xmpSegment,
} from "./tests/imageFixtures";

const HEIF_TITLE = "HEIC photos are not supported. Upload a JPEG or PNG.";
const UNREADABLE_IMAGE_TITLE = "Image could not be read";

// The metadata walk as uploads use it: malformed images throw, cleaned bytes still match.
const stripImageMetadata = ({bytes, mimeType}: {bytes: Buffer; mimeType: string}): Buffer =>
  storableUploadBytes({buffer: bytes, mimeType});

const has = (bytes: Buffer, text: string): boolean => bytes.includes(Buffer.from(text, "latin1"));

// Lists the JPEG header markers up to SOS, so a test can see which segments survived.
const jpegMarkers = (bytes: Buffer): number[] => {
  const markers: number[] = [];
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    const marker = bytes[offset + 1];
    markers.push(marker);
    if (marker === 0xda) {
      break;
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return markers;
};

const pngChunks = (bytes: Buffer): Array<{type: string; crcOk: boolean}> => {
  const chunks: Array<{type: string; crcOk: boolean}> = [];
  let offset = 8;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const typeAndData = bytes.subarray(offset + 4, offset + 8 + length);
    chunks.push({
      crcOk: crc32(typeAndData) === bytes.readUInt32BE(offset + 8 + length),
      type: typeAndData.toString("latin1", 0, 4),
    });
    offset += 12 + length;
  }
  return chunks;
};

const webpChunks = (bytes: Buffer): string[] => {
  const types: string[] = [];
  let offset = 12;
  while (offset < bytes.length) {
    const size = bytes.readUInt32LE(offset + 4);
    types.push(bytes.toString("latin1", offset, offset + 4));
    offset += 8 + size + (size % 2);
  }
  return types;
};

const readOrientation = (bytes: Buffer): number | undefined => {
  const at = bytes.indexOf(Buffer.from("Exif\0\0", "latin1"));
  if (at === -1) {
    return undefined;
  }
  const tiff = bytes.subarray(at + 6);
  const isLittle = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (offset: number): number =>
    isLittle ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
  const ifd = isLittle ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  expect(u16(ifd)).toBe(1);
  expect(u16(ifd + 2)).toBe(0x0112);
  return u16(ifd + 10);
};

describe("stripImageMetadata: JPEG", () => {
  it("removes EXIF with GPS and keeps no EXIF when orientation is 1", () => {
    const stripped = stripImageMetadata({
      bytes: jpeg([jfifSegment(), exifSegment({orientation: 1})]),
      mimeType: "image/jpeg",
    });
    expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
    expect(has(stripped, "Exif")).toBe(false);
    expect(jpegMarkers(stripped)).toEqual([0xe0, 0xdb, 0xc0, 0xda]);
  });

  it("writes back only the orientation when it is not 1, in either byte order", () => {
    for (const isLittleEndian of [false, true]) {
      const stripped = stripImageMetadata({
        bytes: jpeg([jfifSegment(), exifSegment({isLittleEndian, orientation: 6})]),
        mimeType: "image/jpeg",
      });
      expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
      expect(readOrientation(stripped)).toBe(6);
      // The new EXIF sits where the old one was, after JFIF.
      expect(jpegMarkers(stripped)).toEqual([0xe0, 0xe1, 0xdb, 0xc0, 0xda]);
    }
  });

  it("drops EXIF without orientation and EXIF it cannot parse", () => {
    const noOrientation = stripImageMetadata({
      bytes: jpeg([exifSegment({})]),
      mimeType: "image/jpeg",
    });
    expect(has(noOrientation, "Exif")).toBe(false);
    const broken = Buffer.concat([
      Buffer.from([0xff, 0xe1, 0x00, 0x0a]),
      Buffer.from("Exif\0\0XX", "latin1"),
    ]);
    const stripped = stripImageMetadata({bytes: jpeg([broken]), mimeType: "image/jpeg"});
    expect(has(stripped, "Exif")).toBe(false);
  });

  it("removes XMP, IPTC and comments but keeps the ICC profile and Adobe segment", () => {
    const stripped = stripImageMetadata({
      bytes: jpeg([
        jfifSegment(),
        xmpSegment(),
        iccSegment(),
        iptcSegment(),
        commentSegment(),
        adobeSegment(),
      ]),
      mimeType: "image/jpeg",
    });
    expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
    expect(has(stripped, "ICC_PROFILE")).toBe(true);
    expect(jpegMarkers(stripped)).toEqual([0xe0, 0xe2, 0xee, 0xdb, 0xc0, 0xda]);
  });

  it("drops an APP2 that is not an ICC profile, such as MPF", () => {
    const mpf = Buffer.concat([Buffer.from([0xff, 0xe2, 0x00, 0x08]), Buffer.from("MPF\0II")]);
    const stripped = stripImageMetadata({bytes: jpeg([mpf]), mimeType: "image/jpeg"});
    expect(has(stripped, "MPF")).toBe(false);
  });

  it("keeps scan data intact and drops anything appended after EOI", () => {
    const primary = jpeg([jfifSegment()]);
    const secondary = jpeg([exifSegment({orientation: 3})]);
    const stripped = stripImageMetadata({
      bytes: Buffer.concat([primary, secondary]),
      mimeType: "image/jpeg",
    });
    expect(stripped.equals(primary)).toBe(true);
    expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
  });

  it("walks progressive files with segments between scans", () => {
    const scan = Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x22, 0x33]);
    const base = jpeg([jfifSegment()]);
    const withSecondScan = Buffer.concat([
      base.subarray(0, base.length - 2),
      commentSegment(),
      scan,
      Buffer.from([0xff, 0xd9]),
    ]);
    const stripped = stripImageMetadata({bytes: withSecondScan, mimeType: "image/jpeg"});
    expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
    expect(stripped.subarray(-4).equals(Buffer.from([0x22, 0x33, 0xff, 0xd9]))).toBe(true);
  });

  it("accepts fill bytes before a marker", () => {
    const bytes = jpeg([Buffer.from([0xff]), jfifSegment()]);
    const stripped = stripImageMetadata({bytes, mimeType: "image/jpeg"});
    expect(jpegMarkers(stripped)[0]).toBe(0xe0);
  });

  it("throws on truncated or malformed JPEGs", () => {
    const whole = jpeg([jfifSegment(), exifSegment({orientation: 6})]);
    const cases = [
      whole.subarray(0, 3),
      whole.subarray(0, 30),
      whole.subarray(0, whole.length - 2),
      Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00]),
      Buffer.from([0xff, 0xd8, 0xff, 0xd8, 0x00, 0x04]),
      Buffer.from([0xff, 0xd8, 0xff, 0xff]),
      Buffer.from([0x00, 0xd8, 0xff, 0xe0]),
    ];
    for (const bytes of cases) {
      expect(() => stripImageMetadata({bytes, mimeType: "image/jpeg"})).toThrow();
    }
  });

  it("copies standalone markers before the frame", () => {
    const bytes = jpeg([Buffer.from([0xff, 0x01]), jfifSegment()]);
    const stripped = stripImageMetadata({bytes, mimeType: "image/jpeg"});
    expect(stripped.subarray(2, 4).equals(Buffer.from([0xff, 0x01]))).toBe(true);
  });
});

describe("stripImageMetadata: PNG", () => {
  it("removes eXIf, tEXt, iTXt, zTXt and tIME and leaves valid CRCs", () => {
    const stripped = stripImageMetadata({
      bytes: png([
        pngChunk("eXIf", Buffer.from(FAKE_GPS_TEXT)),
        pngChunk("tEXt", Buffer.from(`Location\0${FAKE_GPS_TEXT}`)),
        pngChunk("iTXt", Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${FAKE_GPS_TEXT}`)),
        pngChunk("zTXt", Buffer.from("Comment\0\0x")),
        pngChunk("tIME", Buffer.from([7, 234, 12, 17, 12, 0, 0])),
        pngChunk("iCCP", Buffer.from("icc\0\0z")),
      ]),
      mimeType: "image/png",
    });
    expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
    const chunks = pngChunks(stripped);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["IHDR", "iCCP", "IDAT", "IEND"]);
    expect(chunks.every((chunk) => chunk.crcOk)).toBe(true);
    expect(checkUploadBytes({buffer: stripped, mimeType: "image/png"}).ok).toBe(true);
  });

  it("drops bytes after IEND", () => {
    const clean = png();
    const stripped = stripImageMetadata({
      bytes: Buffer.concat([clean, Buffer.from(FAKE_GPS_TEXT)]),
      mimeType: "image/png",
    });
    expect(stripped.equals(clean)).toBe(true);
  });

  it("throws on truncated PNGs", () => {
    const whole = png([pngChunk("tEXt", Buffer.from("a\0b"))]);
    for (const bytes of [
      PNG_SIGNATURE.subarray(0, 4),
      whole.subarray(0, 20),
      whole.subarray(0, whole.length - 12),
    ]) {
      expect(() => stripImageMetadata({bytes, mimeType: "image/png"})).toThrow();
    }
  });
});

describe("stripImageMetadata: WebP", () => {
  it("removes EXIF and XMP, clears their VP8X flags, and fixes the RIFF size", () => {
    const stripped = stripImageMetadata({bytes: webpWithMetadata(), mimeType: "image/webp"});
    expect(has(stripped, FAKE_GPS_TEXT)).toBe(false);
    expect(webpChunks(stripped)).toEqual(["VP8X", "ICCP", "VP8 "]);
    // ICC (0x20) stays set; EXIF (0x08) and XMP (0x04) are cleared.
    expect(stripped[20]).toBe(0x20);
    expect(stripped.readUInt32LE(4)).toBe(stripped.length - 8);
    // The odd-sized VP8 chunk keeps its padding byte, so the file length stays even.
    expect(stripped.length % 2).toBe(0);
    expect(checkUploadBytes({buffer: stripped, mimeType: "image/webp"}).ok).toBe(true);
  });

  it("pads a last odd chunk that was written without its padding byte", () => {
    const unpadded = webp([vp8x(0), webpChunk("VP8 ", Buffer.from([1, 2, 3]))]).subarray(0, -1);
    unpadded.writeUInt32LE(unpadded.length - 8, 4);
    const stripped = stripImageMetadata({bytes: unpadded, mimeType: "image/webp"});
    expect(stripped.length).toBe(unpadded.length + 1);
    expect(stripped.readUInt32LE(4)).toBe(stripped.length - 8);
  });

  it("drops bytes past the RIFF size", () => {
    const clean = webp([vp8x(0), webpChunk("VP8 ", Buffer.from([1, 2]))]);
    const stripped = stripImageMetadata({
      bytes: Buffer.concat([clean, Buffer.from(FAKE_GPS_TEXT)]),
      mimeType: "image/webp",
    });
    expect(stripped.equals(clean)).toBe(true);
  });

  it("throws on truncated or malformed WebPs", () => {
    const whole = webpWithMetadata();
    const overrun = Buffer.from(whole);
    overrun.writeUInt32LE(whole.length, 4);
    const chunkOverrun = webp([webpChunk("VP8 ", Buffer.from([1, 2]))]);
    chunkOverrun.writeUInt32LE(99, 16);
    const empty = webp([]);
    const partialHeader = Buffer.concat([webp([]), Buffer.from("VP8")]);
    partialHeader.writeUInt32LE(partialHeader.length - 8, 4);
    for (const bytes of [
      whole.subarray(0, 8),
      whole.subarray(0, 40),
      overrun,
      chunkOverrun,
      empty,
      partialHeader,
      Buffer.from("RIFF\0\0\0\0WEBP", "latin1"),
    ]) {
      expect(() => stripImageMetadata({bytes, mimeType: "image/webp"})).toThrow();
    }
  });
});

describe("stripImageMetadata: other types", () => {
  it("returns GIFs, PDFs and text unchanged", () => {
    for (const [bytes, mimeType] of [
      [Buffer.from("GIF89a\x01\0\x01\0", "latin1"), "image/gif"],
      [Buffer.from("%PDF-1.7 fake"), "application/pdf"],
      [Buffer.from("hello"), "text/plain"],
    ] as const) {
      expect(stripImageMetadata({bytes, mimeType})).toBe(bytes);
    }
  });

  it("reads the declared type case-insensitively and without parameters", () => {
    const stripped = stripImageMetadata({
      bytes: jpeg([exifSegment({})]),
      mimeType: "IMAGE/JPEG; charset=binary",
    });
    expect(has(stripped, "Exif")).toBe(false);
  });
});

describe("storableUploadBytes", () => {
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "returns non-image bytes unchanged for the client-sent type %s",
    (mimeType) => {
      const bytes = Buffer.from("plain text, not an image");
      expect(storableUploadBytes({buffer: bytes, mimeType})).toEqual(bytes);
    }
  );

  it("returns cleaned bytes that still match the declared type", () => {
    const stored = storableUploadBytes({
      buffer: jpeg([exifSegment({orientation: 8})]),
      mimeType: "image/jpeg",
    });
    expect(has(stored, FAKE_GPS_TEXT)).toBe(false);
    expect(checkUploadBytes({buffer: stored, mimeType: "image/jpeg"}).ok).toBe(true);
  });

  it("turns an unreadable image into a 400", () => {
    let caught: unknown;
    try {
      storableUploadBytes({buffer: jpeg().subarray(0, 12), mimeType: "image/jpeg"});
    } catch (error: unknown) {
      caught = error;
    }
    expect(isAPIError(caught)).toBe(true);
    expect(caught).toMatchObject({status: 400, title: UNREADABLE_IMAGE_TITLE});
  });

  it("refuses a result that no longer matches its type", () => {
    // A WebP whose only chunk is dropped cannot be rebuilt into a WebP.
    const onlyExif = webp([webpChunk("EXIF", Buffer.from([1, 2]))]);
    expect(() => storableUploadBytes({buffer: onlyExif, mimeType: "image/webp"})).toThrow(
      UNREADABLE_IMAGE_TITLE
    );
  });

  it("leaves non-images untouched", () => {
    const pdf = Buffer.from("%PDF-1.7 fake");
    expect(storableUploadBytes({buffer: pdf, mimeType: "application/pdf"})).toBe(pdf);
  });
});

describe("HEIF refusal", () => {
  it("knows the HEIC and HEIF types", () => {
    expect(isHeifMimeType("image/heic")).toBe(true);
    expect(isHeifMimeType("Image/HEIF; x=y")).toBe(true);
    expect(isHeifMimeType("image/heif-sequence")).toBe(true);
    expect(isHeifMimeType("image/avif")).toBe(false);
  });

  it("refuses declared HEIC and HEIC bytes under another type with 400", () => {
    for (const args of [
      {buffer: Buffer.from("x"), mimeType: "image/heic"},
      {buffer: heif(), mimeType: "image/jpeg"},
      {buffer: heif("mif1", ["mif1", "heic"]), mimeType: "image/jpeg"},
    ]) {
      expect(() => refuseHeif(args)).toThrow(HEIF_TITLE);
    }
  });

  it("lets AVIF and ordinary files through", () => {
    for (const buffer of [heif("avif", ["avif", "mif1"]), heif("mif1", ["avif"]), jpeg()]) {
      expect(() => refuseHeif({buffer, mimeType: "image/jpeg"})).not.toThrow();
    }
  });
});
