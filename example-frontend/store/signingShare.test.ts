/**
 * T12: sharing the final copy from a phone writes a temporary file for the OS share sheet. The
 * signed agreement must not linger in the app cache afterwards, whether sharing worked or not.
 */
import {describe, expect, it, spyOn} from "bun:test";

import {shareSignedCopy} from "./signingShare";

const BYTES = new Uint8Array([37, 80, 68, 70]);

const makePorts = (
  overrides: {share?: () => Promise<void>; write?: () => Promise<void>} = {}
): {
  events: string[];
  ports: Parameters<typeof shareSignedCopy>[0]["ports"];
} => {
  const events: string[] = [];
  return {
    events,
    ports: {
      deleteFile: async (uri: string) => {
        events.push(`delete:${uri}`);
      },
      share: async (uri: string, options: {mimeType: string}) => {
        events.push(`share:${uri}:${options.mimeType}`);
        await overrides.share?.();
      },
      writeFile: async (uri: string, bytes: Uint8Array) => {
        events.push(`write:${uri}:${bytes.length}`);
        await overrides.write?.();
      },
    },
  };
};

describe("shareSignedCopy", () => {
  it("writes a PDF in the cache directory, shares it, then deletes it", async () => {
    const {events, ports} = makePorts();
    await shareSignedCopy({bytes: BYTES, cacheDir: "file:///cache/", ports});
    expect(events).toHaveLength(3);
    const uri = events[0].split(":").slice(1, -1).join(":");
    expect(uri.startsWith("file:///cache/")).toBe(true);
    expect(uri.endsWith(".pdf")).toBe(true);
    expect(events[0]).toBe(`write:${uri}:4`);
    expect(events[1]).toBe(`share:${uri}:application/pdf`);
    expect(events[2]).toBe(`delete:${uri}`);
  });

  it("deletes the file even when the user cancels or sharing fails", async () => {
    const {events, ports} = makePorts({
      share: async () => {
        throw new Error("share cancelled");
      },
    });
    await expect(
      shareSignedCopy({bytes: BYTES, cacheDir: "file:///cache/", ports})
    ).rejects.toThrow("share cancelled");
    expect(events.some((e) => e.startsWith("delete:"))).toBe(true);
  });

  it("deletes a partly written file when the write fails", async () => {
    const {events, ports} = makePorts({
      write: async () => {
        throw new Error("disk full");
      },
    });
    await expect(
      shareSignedCopy({bytes: BYTES, cacheDir: "file:///cache/", ports})
    ).rejects.toThrow("disk full");
    expect(events.some((e) => e.startsWith("share:"))).toBe(false);
    expect(events.some((e) => e.startsWith("delete:"))).toBe(true);
  });

  it("uses a different file name each time so copies never collide", async () => {
    const first = makePorts();
    const second = makePorts();
    await shareSignedCopy({bytes: BYTES, cacheDir: "file:///cache/", ports: first.ports});
    await shareSignedCopy({bytes: BYTES, cacheDir: "file:///cache/", ports: second.ports});
    expect(first.events[0]).not.toBe(second.events[0]);
  });
  it("reports a cleanup failure without masking a share failure", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const cleanupError = new Error("delete denied");
    const {ports} = makePorts({
      share: async () => {
        throw new Error("share cancelled");
      },
    });
    ports.deleteFile = async () => {
      throw cleanupError;
    };
    try {
      await expect(
        shareSignedCopy({bytes: BYTES, cacheDir: "file:///cache", ports})
      ).rejects.toThrow("share cancelled");
      expect(warning).toHaveBeenCalledWith(
        "Could not delete the temporary signed copy",
        cleanupError
      );
    } finally {
      warning.mockRestore();
    }
  });
});
