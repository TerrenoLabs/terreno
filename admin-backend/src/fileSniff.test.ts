import {describe, expect, it} from "bun:test";

import {checkUploadBytes} from "./fileSniff";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([4, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
]);
const PDF = Buffer.from("%PDF-1.7\n%%EOF");
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
// A ZIP local file header (signature, fixed fields, name, extra) followed by the entry's data.
const zipEntry = (name: string, data = Buffer.alloc(10, 1), extra = 0): Buffer => {
  const header = Buffer.alloc(30);
  header.set([0x50, 0x4b, 0x03, 0x04], 0);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  header.writeUInt16LE(extra, 28);
  return Buffer.concat([header, Buffer.from(name), Buffer.alloc(extra, 0), data]);
};
// `padding` bytes of data in a first entry push the named entry past the 2 KB window.
const zipWith = (entryName: string, padding = 0): Buffer =>
  Buffer.concat([
    ...(padding > 0 ? [zipEntry("padding.bin", Buffer.alloc(padding, 2))] : []),
    zipEntry(entryName),
    Buffer.alloc(40, 0),
  ]);

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOC = "application/msword";
const XLS = "application/vnd.ms-excel";

describe("checkUploadBytes", () => {
  it("accepts each image signature under its own type", () => {
    expect(checkUploadBytes({buffer: PNG, mimeType: "image/png"})).toEqual({ok: true});
    expect(checkUploadBytes({buffer: JPEG, mimeType: "image/jpeg"})).toEqual({ok: true});
    expect(checkUploadBytes({buffer: GIF, mimeType: "image/gif"})).toEqual({ok: true});
    expect(checkUploadBytes({buffer: WEBP, mimeType: "image/webp"})).toEqual({ok: true});
  });

  it("refuses PNG bytes declared as a PDF or another image", () => {
    const res = checkUploadBytes({buffer: PNG, mimeType: "application/pdf"});
    expect(res.ok).toBe(false);
    expect(checkUploadBytes({buffer: PNG, mimeType: "image/jpeg"}).ok).toBe(false);
  });

  it("gives a reason when refusing", () => {
    const res = checkUploadBytes({buffer: PNG, mimeType: "application/pdf"});
    expect(res.ok === false && res.reason.length > 0).toBe(true);
  });

  it("accepts a PDF header and refuses plain text declared as a PDF", () => {
    expect(checkUploadBytes({buffer: PDF, mimeType: "application/pdf"})).toEqual({ok: true});
    expect(
      checkUploadBytes({buffer: Buffer.from("just text"), mimeType: "application/pdf"}).ok
    ).toBe(false);
  });

  it("accepts a ZIP with [Content_Types].xml as docx and xlsx", () => {
    expect(checkUploadBytes({buffer: zipWith("[Content_Types].xml"), mimeType: DOCX})).toEqual({
      ok: true,
    });
    expect(checkUploadBytes({buffer: zipWith("[Content_Types].xml"), mimeType: XLSX})).toEqual({
      ok: true,
    });
  });

  it("refuses text declared as docx", () => {
    expect(checkUploadBytes({buffer: Buffer.from("hello world"), mimeType: DOCX}).ok).toBe(false);
  });

  it("accepts the entry when it follows another entry inside the window", () => {
    expect(checkUploadBytes({buffer: zipWith("[Content_Types].xml", 200), mimeType: DOCX})).toEqual(
      {
        ok: true,
      }
    );
  });

  it("refuses a ZIP whose only [Content_Types].xml is inside an entry's data", () => {
    const buffer = Buffer.concat([
      zipEntry("word/document.xml", Buffer.from("see [Content_Types].xml here")),
      Buffer.alloc(40, 0),
    ]);
    expect(checkUploadBytes({buffer, mimeType: DOCX}).ok).toBe(false);
    expect(checkUploadBytes({buffer, mimeType: XLSX}).ok).toBe(false);
  });

  it("accepts [Content_Types].xml after an empty directory entry", () => {
    const buffer = Buffer.concat([
      zipEntry("word/", Buffer.alloc(0)),
      zipEntry("[Content_Types].xml"),
      Buffer.alloc(40, 0),
    ]);
    expect(checkUploadBytes({buffer, mimeType: DOCX})).toEqual({ok: true});
  });

  it("refuses when a data-descriptor entry hides where the next header starts", () => {
    const first = zipEntry("a.bin", Buffer.alloc(0));
    first.writeUInt16LE(0x0008, 6);
    const buffer = Buffer.concat([first, zipEntry("[Content_Types].xml"), Buffer.alloc(40, 0)]);
    expect(checkUploadBytes({buffer, mimeType: DOCX}).ok).toBe(false);
  });

  it("refuses a ZIP without [Content_Types].xml declared as docx", () => {
    expect(checkUploadBytes({buffer: zipWith("other.xml"), mimeType: DOCX}).ok).toBe(false);
    expect(checkUploadBytes({buffer: zipWith("other.xml"), mimeType: XLSX}).ok).toBe(false);
  });

  it("refuses a ZIP whose [Content_Types].xml entry starts after the first 2 KB", () => {
    expect(
      checkUploadBytes({buffer: zipWith("[Content_Types].xml", 3000), mimeType: DOCX}).ok
    ).toBe(false);
  });

  it("accepts OLE bytes as doc and xls and refuses a ZIP declared as doc", () => {
    expect(checkUploadBytes({buffer: OLE, mimeType: DOC})).toEqual({ok: true});
    expect(checkUploadBytes({buffer: OLE, mimeType: XLS})).toEqual({ok: true});
    expect(checkUploadBytes({buffer: zipWith("[Content_Types].xml"), mimeType: DOC}).ok).toBe(
      false
    );
  });

  it("accepts valid UTF-8 as text/plain and text/csv", () => {
    expect(checkUploadBytes({buffer: Buffer.from("héllo, wörld"), mimeType: "text/plain"})).toEqual(
      {ok: true}
    );
    expect(checkUploadBytes({buffer: Buffer.from("a,b\n1,2\n"), mimeType: "text/csv"})).toEqual({
      ok: true,
    });
  });

  it("refuses invalid UTF-8 and binary declared as text", () => {
    expect(
      checkUploadBytes({buffer: Buffer.from([0xff, 0xfe, 0xfd]), mimeType: "text/plain"}).ok
    ).toBe(false);
    expect(checkUploadBytes({buffer: PNG, mimeType: "text/csv"}).ok).toBe(false);
  });

  it("accepts JSON that parses and refuses JSON that does not", () => {
    expect(
      checkUploadBytes({buffer: Buffer.from('{"a":1}'), mimeType: "application/json"})
    ).toEqual({ok: true});
    expect(checkUploadBytes({buffer: Buffer.from('{"a":'), mimeType: "application/json"}).ok).toBe(
      false
    );
  });

  it("accepts an SVG containing <svg and refuses text without it", () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(checkUploadBytes({buffer: svg, mimeType: "image/svg+xml"})).toEqual({ok: true});
    expect(checkUploadBytes({buffer: Buffer.from("hello"), mimeType: "image/svg+xml"}).ok).toBe(
      false
    );
  });

  it("refuses an empty buffer for every checked type", () => {
    for (const mimeType of ["image/png", "application/pdf", DOCX, DOC, "application/json"]) {
      expect(checkUploadBytes({buffer: Buffer.alloc(0), mimeType}).ok).toBe(false);
    }
  });

  it("matches the declared type ignoring case and parameters", () => {
    expect(
      checkUploadBytes({buffer: Buffer.from("hi"), mimeType: "Text/Plain; charset=utf-8"})
    ).toEqual({ok: true});
  });
});
