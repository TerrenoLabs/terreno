// Hand-built image buffers for metadata tests. Every value is fake; none is a real photo.

/** A fake place string planted in metadata, so a test can assert it is gone. */
export const FAKE_GPS_TEXT = "FAKE-GPS-37.7749N-122.4194W";

const CRC_TABLE = Array.from({length: 256}, (_unused, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

export const crc32 = (bytes: Buffer): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const segment = (marker: number, payload: Buffer): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xff00 | marker, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
};

/** An APP1 EXIF segment with Orientation (when given) and a GPS pointer plus fake GPS text. */
export const exifSegment = ({
  isLittleEndian = false,
  orientation,
}: {
  isLittleEndian?: boolean;
  orientation?: number;
}): Buffer => {
  const entries: Array<{tag: number; type: number; value: number}> = [];
  if (orientation !== undefined) {
    entries.push({tag: 0x0112, type: 3, value: orientation});
  }
  entries.push({tag: 0x8825, type: 4, value: 0});
  const ifdSize = 2 + entries.length * 12 + 4;
  const tiff = Buffer.alloc(8 + ifdSize);
  const u16 = (value: number, offset: number): number =>
    isLittleEndian ? tiff.writeUInt16LE(value, offset) : tiff.writeUInt16BE(value, offset);
  const u32 = (value: number, offset: number): number =>
    isLittleEndian ? tiff.writeUInt32LE(value, offset) : tiff.writeUInt32BE(value, offset);
  tiff.write(isLittleEndian ? "II" : "MM", 0, "latin1");
  u16(42, 2);
  u32(8, 4);
  u16(entries.length, 8);
  entries.forEach((entry, index) => {
    const at = 10 + index * 12;
    u16(entry.tag, at);
    u16(entry.type, at + 2);
    u32(1, at + 4);
    if (entry.type === 3) {
      u16(entry.value, at + 8);
    } else {
      u32(entry.value, at + 8);
    }
  });
  return segment(
    0xe1,
    Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff, Buffer.from(FAKE_GPS_TEXT)])
  );
};

export const xmpSegment = (): Buffer =>
  segment(
    0xe1,
    Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${FAKE_GPS_TEXT}</x:xmpmeta>`, "latin1")
  );

export const iccSegment = (): Buffer =>
  segment(0xe2, Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([1, 1, 9])]));

export const jfifSegment = (): Buffer =>
  segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));

export const commentSegment = (): Buffer => segment(0xfe, Buffer.from(FAKE_GPS_TEXT));

export const iptcSegment = (): Buffer =>
  segment(0xed, Buffer.from(`Photoshop 3.0\0${FAKE_GPS_TEXT}`, "latin1"));

export const adobeSegment = (): Buffer =>
  segment(0xee, Buffer.from("Adobe\0\x64\0\0\0\0\x01", "latin1"));

const QUANT_TABLE = segment(0xdb, Buffer.alloc(65, 1));
const FRAME = segment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0]));
const SCAN_HEADER = segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
// Scan data with a stuffed 0xFF00 and a restart marker, both of which belong to the scan.
const SCAN_DATA = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);

/** A JPEG whose header segments are `segments`, followed by one scan and EOI. */
export const jpeg = (segments: Buffer[] = []): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...segments,
    QUANT_TABLE,
    FRAME,
    SCAN_HEADER,
    SCAN_DATA,
    Buffer.from([0xff, 0xd9]),
  ]);

export const pngChunk = (type: string, data: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
};

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG with IHDR, the given extra chunks, one IDAT, and IEND. */
export const png = (extra: Buffer[] = []): Buffer =>
  Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    ...extra,
    pngChunk("IDAT", Buffer.from([1, 2, 3, 4])),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);

export const webpChunk = (type: string, data: Buffer): Buffer => {
  const header = Buffer.alloc(8);
  header.write(type, 0, "latin1");
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
};

/** VP8X flags: ICC 0x20, alpha 0x10, EXIF 0x08, XMP 0x04. */
export const vp8x = (flags: number): Buffer => {
  const data = Buffer.alloc(10);
  data[0] = flags;
  return webpChunk("VP8X", data);
};

export const webp = (chunks: Buffer[]): Buffer => {
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
};

/** A WebP with VP8X (EXIF and XMP flags set), an odd-sized image chunk, EXIF, and XMP. */
export const webpWithMetadata = (): Buffer =>
  webp([
    vp8x(0x20 | 0x08 | 0x04),
    webpChunk("ICCP", Buffer.from([7, 7])),
    webpChunk("VP8 ", Buffer.from([1, 2, 3])),
    webpChunk("EXIF", Buffer.concat([Buffer.from("MM\0*"), Buffer.from(FAKE_GPS_TEXT)])),
    webpChunk("XMP ", Buffer.from(`<x:xmpmeta>${FAKE_GPS_TEXT}</x:xmpmeta>`)),
  ]);

/** The first bytes of a HEIC photo: an `ftyp` box with the given brands. */
export const heif = (major = "heic", compatible: string[] = ["mif1", "heic"]): Buffer => {
  const box = Buffer.alloc(16 + compatible.length * 4);
  box.writeUInt32BE(box.length, 0);
  box.write("ftyp", 4, "latin1");
  box.write(major, 8, "latin1");
  compatible.forEach((brand, index) => {
    box.write(brand, 16 + index * 4, "latin1");
  });
  return Buffer.concat([box, Buffer.alloc(32, 0x11)]);
};
