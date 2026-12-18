// A hand-built JPEG with an EXIF segment holding a GPS pointer and fake place text. Copied
// from admin-backend/src/tests/imageFixtures.ts, which e2e cannot import. Every value is fake.

/** The fake place string planted in the EXIF segment, so a test can assert it is gone. */
export const FAKE_GPS_TEXT = "FAKE-GPS-37.7749N-122.4194W";

const segment = (marker: number, payload: Buffer): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xff00 | marker, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
};

/** APP1 EXIF (big-endian) with a GPS IFD pointer tag, followed by the fake place text. */
const exifSegment = (): Buffer => {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x8825, 10);
  tiff.writeUInt16BE(4, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt32BE(0, 18);
  return segment(
    0xe1,
    Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff, Buffer.from(FAKE_GPS_TEXT)])
  );
};

/** A JPEG whose only metadata is the GPS-bearing EXIF segment. */
export const jpegWithGps = (): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    exifSegment(),
    segment(0xdb, Buffer.alloc(65, 1)),
    segment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])),
    segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]),
    Buffer.from([0xff, 0xd9]),
  ]);
