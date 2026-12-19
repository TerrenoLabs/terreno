import {describe, expect, it} from "bun:test";
import {createHash} from "node:crypto";
import {degrees, PDFDocument, PDFName, PDFString, rgb} from "pdf-lib";
import {PNG} from "pngjs";

import type {SigningStoragePort} from "../contracts";
import {prepare} from "./prepare";

// Contract under test (brief): prepare(stagedGeneration) reads `staging/<envelopeId>` from the
// storage port exactly once, validates it, rasterizes each page at 1 pixel per PDF point on the
// displayed (rotated, cropped) box, writes create-only outputs, and returns
// {originalSha256, pages: [{index, width, height, png, sha256}]}. Rejections are
// SigningRenderError-like objects carrying a stable `code`.

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

interface RecordingStorage extends SigningStoragePort {
  gets: string[];
  puts: {key: string; bytes: Buffer}[];
}

const createStorage = (staged: Buffer | Buffer[], envelopeId = "env1"): RecordingStorage => {
  const reads = Array.isArray(staged) ? staged : [staged];
  const gets: string[] = [];
  const puts: {key: string; bytes: Buffer}[] = [];
  return {
    get: async (key: string): Promise<Buffer | undefined> => {
      gets.push(key);
      if (key !== `staging/${envelopeId}`) {
        return puts.find((entry) => entry.key === key)?.bytes;
      }
      return reads[Math.min(gets.filter((k) => k === key).length - 1, reads.length - 1)];
    },
    gets,
    put: async (key: string, bytes: Buffer): Promise<void> => {
      if (puts.some((entry) => entry.key === key)) {
        throw new Error(`object ${key} already exists`);
      }
      puts.push({bytes, key});
    },
    puts,
  };
};

const pixel = (png: Buffer, x: number, y: number): [number, number, number] => {
  const decoded = PNG.sync.read(png);
  const offset = (decoded.width * y + x) * 4;
  return [decoded.data[offset], decoded.data[offset + 1], decoded.data[offset + 2]];
};

const RED: [number, number, number] = [255, 0, 0];
const WHITE: [number, number, number] = [255, 255, 255];
const BLUE: [number, number, number] = [0, 0, 255];

const expectNear = (actual: number[], expected: number[]): void => {
  actual.forEach((channel, index) => {
    expect(Math.abs(channel - expected[index])).toBeLessThanOrEqual(2);
  });
};

const toBuffer = async (doc: PDFDocument): Promise<Buffer> => Buffer.from(await doc.save());

const redCornerPdf = async (
  size: [number, number],
  mutate?: (page: ReturnType<PDFDocument["addPage"]>) => void
): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  const page = doc.addPage(size);
  page.drawRectangle({color: rgb(1, 0, 0), height: 100, width: 100, x: 0, y: 0});
  mutate?.(page);
  return toBuffer(doc);
};

const run = (bytes: Buffer, limits?: Record<string, number>) => {
  const storage = createStorage(bytes);
  return {
    result: prepare({envelopeId: "env1", limits, storage}),
    storage,
  };
};

describe("prepare: rendering fixtures", () => {
  it("renders an ordinary page at its displayed size with the drawn pixels in place", async () => {
    const {result} = run(await redCornerPdf([612, 792]));
    const {pages} = await result;
    expect(pages).toHaveLength(1);
    expect([pages[0].width, pages[0].height]).toEqual([612, 792]);
    expectNear(pixel(pages[0].png, 10, 792 - 10), RED);
    expectNear(pixel(pages[0].png, 300, 300), WHITE);
  });

  it("keeps each page's own size for mixed-size documents", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    doc.addPage([300, 400]).drawRectangle({
      color: rgb(1, 0, 0),
      height: 50,
      width: 50,
      x: 0,
      y: 0,
    });
    const {pages} = await run(await toBuffer(doc)).result;
    expect(pages.map((page) => [page.index, page.width, page.height])).toEqual([
      [0, 612, 792],
      [1, 300, 400],
    ]);
    expectNear(pixel(pages[1].png, 5, 395), RED);
  });

  it("applies page rotation so geometry matches the displayed page", async () => {
    const bytes = await redCornerPdf([612, 792], (page) => page.setRotation(degrees(90)));
    const {pages} = await run(bytes).result;
    expect([pages[0].width, pages[0].height]).toEqual([792, 612]);
    // A clockwise quarter turn moves the bottom-left corner to the top-left.
    expectNear(pixel(pages[0].png, 10, 10), RED);
    expectNear(pixel(pages[0].png, 780, 600), WHITE);
  });

  it("renders only the crop box", async () => {
    const bytes = await redCornerPdf([612, 792], (page) => page.setCropBox(0, 0, 300, 400));
    const {pages} = await run(bytes).result;
    expect([pages[0].width, pages[0].height]).toEqual([300, 400]);
    expectNear(pixel(pages[0].png, 10, 390), RED);
    expectNear(pixel(pages[0].png, 10, 10), WHITE);
  });

  it("renders a scanned page that is only an embedded image", async () => {
    const scan = new PNG({height: 20, width: 20});
    for (let i = 0; i < 20 * 20; i += 1) {
      scan.data.set([0, 0, 255, 255], i * 4);
    }
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 400]);
    page.drawImage(await doc.embedPng(PNG.sync.write(scan)), {height: 400, width: 300, x: 0, y: 0});
    const {pages} = await run(await toBuffer(doc)).result;
    expectNear(pixel(pages[0].png, 150, 200), BLUE);
  });

  it("accepts an ordinary PDF that has no form fields", async () => {
    const {originalSha256} = await run(await redCornerPdf([612, 792])).result;
    expect(originalSha256).toHaveLength(64);
  });
});

describe("prepare: identical pixels and stored outputs", () => {
  it("returns hashes of the exact PNG bytes it stores, so review and final share pixels", async () => {
    const bytes = await redCornerPdf([612, 792]);
    const {result, storage} = run(bytes);
    const {pages, originalSha256} = await result;
    expect(originalSha256).toBe(sha256(bytes));
    expect(pages[0].sha256).toBe(sha256(pages[0].png));
    expect(storage.puts.some((entry) => entry.bytes.equals(pages[0].png))).toBe(true);
    expect(storage.puts.some((entry) => entry.bytes.equals(bytes))).toBe(true);
  });

  it("is deterministic: preparing the same bytes twice yields the same page hashes", async () => {
    const bytes = await redCornerPdf([612, 792]);
    const first = await run(bytes).result;
    const second = await run(bytes).result;
    expect(second.pages.map((page) => page.sha256)).toEqual(first.pages.map((p) => p.sha256));
  });

  it("hashes the bytes it read once even if the staged object is replaced afterwards", async () => {
    const original = await redCornerPdf([612, 792]);
    const replacement = await redCornerPdf([300, 400]);
    const storage = createStorage([original, replacement]);
    const {originalSha256, pages} = await prepare({envelopeId: "env1", storage});
    expect(storage.gets.filter((key) => key === "staging/env1")).toHaveLength(1);
    expect(originalSha256).toBe(sha256(original));
    expect([pages[0].width, pages[0].height]).toEqual([612, 792]);
    expect(storage.puts.some((entry) => entry.bytes.equals(replacement))).toBe(false);
  });

  it("rejects when nothing is staged", async () => {
    const storage = createStorage(Buffer.alloc(0));
    storage.get = async (): Promise<Buffer | undefined> => undefined;
    await expect(prepare({envelopeId: "env1", storage})).rejects.toMatchObject({code: "missing"});
  });
});

describe("prepare: caps are enforced before allocation", () => {
  it("rejects oversized input before writing anything", async () => {
    const bytes = await redCornerPdf([612, 792]);
    const {result, storage} = run(bytes, {maxBytes: bytes.length - 1});
    await expect(result).rejects.toMatchObject({code: "too-large"});
    expect(storage.puts).toHaveLength(0);
  });

  it("rejects a document over the page cap", async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 3; i += 1) {
      doc.addPage([100, 100]);
    }
    const {result, storage} = run(await toBuffer(doc), {maxPages: 2});
    await expect(result).rejects.toMatchObject({code: "too-many-pages"});
    expect(storage.puts).toHaveLength(0);
  });

  it("rejects a page whose decoded pixel count exceeds the cap without rendering it", async () => {
    const {result, storage} = run(await redCornerPdf([5000, 5000]), {maxPixels: 1_000_000});
    await expect(result).rejects.toMatchObject({code: "too-many-pixels"});
    expect(storage.puts).toHaveLength(0);
  });

  it("defaults to 20 MiB and 100 pages", async () => {
    const huge = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(20 * 1024 * 1024 + 1)]);
    await expect(prepare({envelopeId: "env1", storage: createStorage(huge)})).rejects.toMatchObject(
      {code: "too-large"}
    );
    const doc = await PDFDocument.create();
    for (let i = 0; i < 101; i += 1) {
      doc.addPage([50, 50]);
    }
    await expect(
      prepare({envelopeId: "env1", storage: createStorage(await toBuffer(doc))})
    ).rejects.toMatchObject({code: "too-many-pages"});
  });
});

describe("prepare: rejects spoofed or unsafe PDFs", () => {
  const withTrailer = async (extra: string): Promise<Buffer> => {
    const base = await redCornerPdf([612, 792]);
    return Buffer.concat([base, Buffer.from(`\n${extra}\n`)]);
  };
  const reject = async (bytes: Buffer, code: string): Promise<void> => {
    const {result, storage} = run(bytes);
    await expect(result).rejects.toMatchObject({code});
    expect(storage.puts).toHaveLength(0);
  };

  it("rejects a PNG renamed to PDF", async () => {
    const png = PNG.sync.write(new PNG({height: 2, width: 2}));
    await reject(png, "not-pdf");
  });

  it("rejects a file with a PDF header and corrupt body", async () => {
    await reject(Buffer.from("%PDF-1.7\nthis is not a pdf at all"), "corrupt");
  });

  it("rejects an empty file", async () => {
    await reject(Buffer.alloc(0), "not-pdf");
  });

  it("rejects an encrypted PDF", async () => {
    await reject(await withTrailer("trailer\n<</Encrypt 9 0 R>>"), "encrypted");
  });

  it("rejects an already digitally signed PDF", async () => {
    await reject(
      await withTrailer(
        "9 0 obj\n<</Type/Sig/Filter/Adobe.PPKLite/ByteRange[0 10 20 30]>>\nendobj"
      ),
      "signed"
    );
  });

  it("rejects embedded JavaScript", async () => {
    await reject(
      await withTrailer("10 0 obj\n<</S/JavaScript/JS(app.alert(1))>>\nendobj"),
      "active"
    );
  });

  it("rejects launch and open-action content", async () => {
    await reject(await withTrailer("10 0 obj\n<</S/Launch/F(cmd.exe)>>\nendobj"), "active");
  });

  it("rejects embedded files", async () => {
    await reject(await withTrailer("10 0 obj\n<</Type/EmbeddedFile>>\nendobj"), "active");
  });

  // pdf-lib packs objects into compressed object streams, so raw-byte scans cannot see them.
  const compressedWith = async (
    build: (doc: PDFDocument) => Record<string, unknown>
  ): Promise<Buffer> => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const entries = build(doc);
    const dict = doc.context.obj(entries as never);
    const ref = doc.context.register(dict);
    doc.catalog.set(PDFName.of("OpenAction"), ref);
    const bytes = await doc.save({useObjectStreams: true});
    const buffer = Buffer.from(bytes);
    expect(buffer.includes(Buffer.from("/JavaScript"))).toBe(false);
    expect(buffer.includes(Buffer.from("/Launch"))).toBe(false);
    return buffer;
  };

  it("rejects JavaScript hidden in a compressed object stream", async () => {
    await reject(
      await compressedWith(() => ({JS: PDFString.of("app.alert(1)"), S: PDFName.of("JavaScript")})),
      "active"
    );
  });

  it("rejects a Launch action hidden in a compressed object stream", async () => {
    await reject(
      await compressedWith(() => ({F: PDFString.of("cmd.exe"), S: PDFName.of("Launch")})),
      "active"
    );
  });

  it("rejects an embedded file hidden in a compressed object stream", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    await doc.attach(Buffer.from("payload"), "a.txt", {mimeType: "text/plain"});
    const bytes = Buffer.from(await doc.save({useObjectStreams: true}));
    await reject(bytes, "active");
  });
});
