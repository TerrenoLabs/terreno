import {describe, expect, it} from "bun:test";
import {PNG} from "pngjs";

import {
  compareSnapshotBuffers,
  contentClip,
  goldenPath,
  isPixelIdentical,
  isSameClip,
  isSameLayout,
  parseSnapshotArgs,
  type SnapshotResult,
  snapshotAction,
  snapshotStoryUrl,
  storySlug,
  summarizeSnapshotResults,
  visibleRect,
} from "./demoSnapshots.ts";

const solidPng = ({
  color,
  height,
  width,
}: {
  color: [number, number, number];
  height: number;
  width: number;
}): Buffer => {
  const png = new PNG({height, width});
  for (let index = 0; index < width * height; index += 1) {
    png.data[index * 4] = color[0];
    png.data[index * 4 + 1] = color[1];
    png.data[index * 4 + 2] = color[2];
    png.data[index * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
};

describe("parseSnapshotArgs", () => {
  it("defaults to every component, compare mode, and the local demo port", () => {
    expect(parseSnapshotArgs([])).toEqual({
      baseUrl: "http://127.0.0.1:8085",
      concurrency: 4,
      only: undefined,
      shard: undefined,
      update: false,
    });
  });

  it("reads --only, --update, and --base-url", () => {
    expect(
      parseSnapshotArgs(["--only=Button", "--update", "--base-url=http://localhost:9000/"])
    ).toEqual({
      baseUrl: "http://localhost:9000",
      concurrency: 4,
      only: "Button",
      shard: undefined,
      update: true,
    });
  });

  it("reads --shard and --concurrency", () => {
    const args = parseSnapshotArgs(["--shard=3/4", "--concurrency=2"]);
    expect(args.shard).toEqual({index: 3, total: 4});
    expect(args.concurrency).toBe(2);
    expect(() => parseSnapshotArgs(["--shard=5/4"])).toThrow(/--shard/);
  });

  it("rejects an empty --only and unknown arguments", () => {
    expect(() => parseSnapshotArgs(["--only="])).toThrow("--only needs a component name");
    expect(() => parseSnapshotArgs(["--updat"])).toThrow("Unknown argument --updat");
  });
});

describe("storySlug", () => {
  it("kebab-cases story names into file-safe slugs", () => {
    expect(storySlug("Variants")).toBe("variants");
    expect(storySlug("IconPosition")).toBe("icon-position");
    expect(storySlug("FullWidth")).toBe("full-width");
    expect(storySlug("Sidebar navigation (expo-router)")).toBe("sidebar-navigation-expo-router");
    expect(storySlug("HTMLTable 2")).toBe("html-table-2");
  });
});

describe("goldenPath", () => {
  it("nests web goldens by component and story slug", () => {
    expect(goldenPath({component: "Button", root: "/snaps", story: "IconPosition"})).toBe(
      "/snaps/web/Button/icon-position.png"
    );
  });

  it("keeps Android goldens in their own platform tree", () => {
    expect(
      goldenPath({component: "Button", platform: "android", root: "/snaps", story: "IconPosition"})
    ).toBe("/snaps/android/Button/icon-position.png");
  });
});

describe("snapshotStoryUrl", () => {
  it("opens the single story with light theme and reduced motion", () => {
    expect(
      snapshotStoryUrl({
        baseUrl: "http://127.0.0.1:8085",
        entry: {component: "Button", story: "Full Width"},
      })
    ).toBe("http://127.0.0.1:8085/dev/Button?story=Full%20Width&theme=light&reducedMotion=1");
  });
});

describe("snapshotAction", () => {
  it("writes on --update, fails a missing golden, otherwise compares", () => {
    expect(snapshotAction({exists: false, update: true})).toBe("write");
    expect(snapshotAction({exists: true, update: true})).toBe("write");
    expect(snapshotAction({exists: false, update: false})).toBe("missing");
    expect(snapshotAction({exists: true, update: false})).toBe("compare");
  });
});

describe("compareSnapshotBuffers", () => {
  it("matches identical images", () => {
    const image = solidPng({color: [10, 20, 30], height: 20, width: 20});
    const result = compareSnapshotBuffers({actual: image, expected: image});
    expect(result.status).toBe("match");
    expect(result.diffCount).toBe(0);
    expect(result.diffPng).toBeUndefined();
  });

  it("reports a mismatch with a diff image when pixels change", () => {
    const actual = solidPng({color: [255, 255, 255], height: 20, width: 20});
    const expected = solidPng({color: [0, 0, 0], height: 20, width: 20});
    const result = compareSnapshotBuffers({actual, expected});
    expect(result.status).toBe("mismatch");
    expect(result.diffCount).toBe(400);
    expect(result.message).toBe("400 pixels differ (20x20)");
    expect(result.diffPng).toBeInstanceOf(Buffer);
  });

  it("reports a size change as a mismatch instead of throwing", () => {
    const actual = solidPng({color: [0, 0, 0], height: 20, width: 21});
    const expected = solidPng({color: [0, 0, 0], height: 20, width: 20});
    const result = compareSnapshotBuffers({actual, expected});
    expect(result.status).toBe("mismatch");
    expect(result.message).toContain("PNG size mismatch: actual 21x20 vs expected 20x20");
  });
});

describe("contentClip", () => {
  const root = {height: 836, width: 1280, x: 0, y: 64};

  it("clips to the padded union of the content rects, inside the root", () => {
    const clip = contentClip({
      padding: 8,
      rects: [
        {height: 34, width: 158.4, x: 4, y: 68},
        {height: 34, width: 100, x: 200, y: 169.5},
      ],
      root,
    });
    expect(clip).toEqual({height: 148, width: 308, x: 0, y: 64});
  });

  it("ignores empty rects and falls back to the root when nothing has size", () => {
    expect(contentClip({padding: 8, rects: [{height: 0, width: 50, x: 10, y: 100}], root})).toEqual(
      root
    );
  });
});

describe("summarizeSnapshotResults", () => {
  const results: SnapshotResult[] = [
    {id: "Button / Variants", status: "match"},
    {id: "Button / Sizes", message: "updated golden", status: "updated"},
    {id: "Button / Loading", message: "golden missing", status: "missing"},
    {id: "Button / States", message: "12 pixels differ (10x10)", status: "mismatch"},
  ];

  it("fails on a missing or mismatched golden and lists failed ids", () => {
    const summary = summarizeSnapshotResults({
      results,
      skipped: [{id: "Button / Flaky", reason: "animated"}],
    });
    expect(summary.exitCode).toBe(1);
    expect(summary.failedIds).toEqual(["Button / Loading", "Button / States"]);
    expect(summary.lines).toContain("SKIP Button / Flaky: animated");
    expect(summary.lines).toContain("FAIL Button / States: 12 pixels differ (10x10)");
    expect(summary.lines.at(-1)).toBe("2 passed, 2 failed, 1 skipped.");
  });

  it("passes when every story matches or was updated", () => {
    expect(summarizeSnapshotResults({results: results.slice(0, 2), skipped: []}).exitCode).toBe(0);
  });

  it("fails when no stable story ran", () => {
    const summary = summarizeSnapshotResults({results: [], skipped: []});
    expect(summary.exitCode).toBe(1);
    expect(summary.lines).toContain("No stable stories ran.");
  });
});

describe("isPixelIdentical", () => {
  it("keeps a golden whose pixels match exactly", () => {
    const png = solidPng({color: [10, 20, 30], height: 4, width: 4});
    expect(isPixelIdentical({actual: png, expected: Buffer.from(png)})).toBe(true);
  });

  it("rewrites when one pixel or the size changes", () => {
    const base = solidPng({color: [10, 20, 30], height: 4, width: 4});
    expect(
      isPixelIdentical({
        actual: solidPng({color: [10, 20, 31], height: 4, width: 4}),
        expected: base,
      })
    ).toBe(false);
    expect(
      isPixelIdentical({
        actual: solidPng({color: [10, 20, 30], height: 5, width: 4}),
        expected: base,
      })
    ).toBe(false);
  });
});

describe("isSameLayout", () => {
  const rects = [
    {height: 20, width: 100, x: 8, y: 8},
    {height: 20, width: 100, x: 8, y: 40},
  ];

  it("is not settled on the first read", () => {
    expect(isSameLayout({next: rects})).toBe(false);
  });

  it("treats sub-pixel jitter on any rect as the same layout", () => {
    const jittered = [rects[0], {...rects[1], y: 40.3}];
    expect(isSameLayout({next: jittered, previous: rects})).toBe(true);
  });

  it("sees a rect that moved a whole pixel or more", () => {
    const moved = [rects[0], {...rects[1], y: 41}];
    expect(isSameLayout({next: moved, previous: rects})).toBe(false);
  });

  it("sees a rect that appeared or disappeared", () => {
    expect(isSameLayout({next: rects.slice(0, 1), previous: rects})).toBe(false);
  });
});

describe("isSameClip", () => {
  const clip = {height: 80, width: 200, x: 8, y: 8};

  it("is not settled on the first read", () => {
    expect(isSameClip({next: clip})).toBe(false);
  });

  it("treats sub-pixel jitter as the same crop", () => {
    expect(isSameClip({next: {...clip, width: 200.3}, previous: clip})).toBe(true);
  });

  it("sees a crop that grew as content painted late", () => {
    expect(isSameClip({next: {...clip, height: 120}, previous: clip})).toBe(false);
  });
});

describe("visibleRect", () => {
  const frame = {height: 480, width: 1000, x: 0, y: 100};

  it("cuts content scrolled past a clipping frame", () => {
    expect(visibleRect({clips: [frame], rect: {height: 900, width: 200, x: 10, y: 20}})).toEqual({
      height: 480,
      width: 200,
      x: 10,
      y: 100,
    });
  });

  it("returns a zero-size rect for content scrolled fully out of view", () => {
    const hidden = visibleRect({clips: [frame], rect: {height: 40, width: 200, x: 10, y: 700}});
    expect(hidden.height).toBe(0);
  });

  it("keeps a rect with no clipping ancestors as is", () => {
    const rect = {height: 40, width: 200, x: 10, y: 700};
    expect(visibleRect({clips: [], rect})).toEqual(rect);
  });

  it("gives the same crop wherever a scroll list sits inside its frame", () => {
    const root = {height: 2000, width: 1028, x: 0, y: 0};
    const cropAt = (scrollTop: number): ReturnType<typeof contentClip> =>
      contentClip({
        padding: 8,
        rects: [
          {height: 30, width: 300, x: 10, y: 10},
          visibleRect({
            clips: [frame],
            rect: {height: 1400, width: 900, x: 10, y: 100 - scrollTop},
          }),
        ],
        root,
      });
    expect(cropAt(0)).toEqual(cropAt(920));
  });
});
