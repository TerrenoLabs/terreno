import {describe, expect, it} from "bun:test";
import type {PNG} from "pngjs";

import {
  type BuildOptions,
  buildEvidence,
  canonical,
  createKeys,
  SPOTS,
  sha256,
} from "../tests/evidenceFixture";
import {verify} from "./verify";

const expectFail = async (
  options: BuildOptions,
  reason: string,
  mutate?: (bundle: Awaited<ReturnType<typeof buildEvidence>>["bundle"]) => void
): Promise<void> => {
  const {bundle, trustedKeys} = await buildEvidence(options);
  mutate?.(bundle);
  const result = await verify(bundle, trustedKeys);
  expect(result).toMatchObject({ok: false, reason});
};

describe("verify: acceptance", () => {
  it("passes an honest bundle with only the bundle and pinned keys", async () => {
    const {bundle, trustedKeys} = await buildEvidence();
    expect(await verify(bundle, trustedKeys)).toEqual({ok: true});
  });

  it("passes after key rotation: decisions sealed by a retired key, manifest by the current one", async () => {
    const {bundle, trustedKeys} = await buildEvidence();
    expect(Object.keys(trustedKeys).sort()).toEqual(["key-2026-a", "key-2026-b"]);
    expect(bundle.decisions[0].keyId).not.toBe(bundle.manifest.keyId);
    expect((await verify(bundle, trustedKeys)).ok).toBe(true);
  });
});

describe("verify: exact participants, spots and values", () => {
  it("rejects a validly sealed bundle missing a required signer", async () => {
    await expectFail({signParticipants: ["p1"]}, "missing-signer");
  });

  it("rejects a validly sealed bundle with a duplicated spot", async () => {
    await expectFail(
      {fieldsFor: (id, fields) => (id === "p1" ? [...fields, fields[0]] : fields)},
      "duplicate-spot"
    );
  });

  it("rejects a decision that places a spot assigned to someone else", async () => {
    await expectFail(
      {
        fieldsFor: (id, fields) =>
          id === "p1"
            ? [...fields, {...fields[0], spotId: "s3", type: "initials" as const}]
            : fields,
      },
      "unexpected-spot"
    );
  });

  it("rejects a decision that omits one of the participant's spots", async () => {
    await expectFail(
      {fieldsFor: (id, fields) => (id === "p2" ? fields.slice(0, 1) : fields)},
      "missing-spot"
    );
  });

  it.each([
    ["an impossible calendar date", "s2", "2026-02-30"],
    ["a date in the wrong format", "s2", "12/18/2026"],
    ["text over 120 characters", "s4", "x".repeat(121)],
  ])("rejects %s", async (_name, spotId, value) => {
    await expectFail(
      {fieldsFor: (_id, fields) => fields.map((f) => (f.spotId === spotId ? {...f, value} : f))},
      "invalid-field-value"
    );
  });
});

describe("verify: independent pixel composite", () => {
  it("rejects a sealed final page whose marks are shifted by one pixel", async () => {
    // Shift only the first spot's mark pixels by cloning the page one column to the right inside its rect.
    await expectFail(
      {
        finalPage: (page: PNG) => {
          for (let row = 0; row < page.height; row++) {
            for (let col = page.width - 1; col > 0; col--) {
              const to = (row * page.width + col) * 4;
              const from = (row * page.width + col - 1) * 4;
              if (col >= 10 && col <= 50 && row >= 16 && row < 36) {
                for (let c = 0; c < 4; c++) {
                  page.data[to + c] = page.data[from + c];
                }
              }
            }
          }
        },
      },
      "final-pixels-mismatch"
    );
  });

  it.each(SPOTS.map((spot) => [spot.type, spot.id]))(
    "rejects a final page with the %s mark missing",
    async (_type, spotId) => {
      await expectFail({skipComposite: [spotId]}, "final-pixels-mismatch");
    }
  );
});

describe("verify: frozen record and seals", () => {
  it("rejects a modified frozen record that no longer matches the manifest digest", async () => {
    await expectFail({}, "frozen-digest-mismatch", (bundle) => {
      bundle.frozenCanonical = bundle.frozenCanonical.replace("ada@example.com", "eve@example.com");
    });
  });

  it("rejects page hashes in the frozen record that differ from the review images", async () => {
    await expectFail({frozenPageHashes: [sha256("not-the-page")]}, "page-hash-mismatch");
  });

  it.each([
    [
      "assignments",
      (frozen: Record<string, unknown>) => ({
        ...frozen,
        spots: (frozen.spots as {participantId: string}[]).map((s, i) =>
          i === 0 ? {...s, participantId: "p2"} : s
        ),
      }),
    ],
    [
      "disclosure",
      (frozen: Record<string, unknown>) => ({
        ...frozen,
        disclosure: {text: "Different terms", version: "d2"},
      }),
    ],
  ])("rejects swapped %s even when the manifest is resealed over the swap", async (_name, swap) => {
    await expectFail({manifestFrozen: swap}, "decision-frozen-mismatch");
  });

  it("rejects a decision whose signature is forged", async () => {
    await expectFail({}, "seal-invalid", (bundle) => {
      bundle.decisions[0].signature = Buffer.alloc(64, 1).toString("base64");
    });
  });

  it("rejects a decision that was altered after sealing", async () => {
    await expectFail({}, "seal-invalid", (bundle) => {
      bundle.decisions[0].requestId = "req-other";
    });
  });

  it("rejects a seal from a key that is not pinned", async () => {
    const {bundle, trustedKeys} = await buildEvidence();
    const {"key-2026-a": _retired, ...pinned} = trustedKeys;
    expect(await verify(bundle, pinned)).toMatchObject({ok: false, reason: "untrusted-key"});
  });

  it("rejects a seal whose pinned key id maps to a different public key", async () => {
    const {bundle, trustedKeys} = await buildEvidence();
    const other = createKeys(["key-2026-b"]);
    const result = await verify(bundle, {
      ...trustedKeys,
      "key-2026-b": other.publicKeys["key-2026-b"],
    });
    expect(result).toMatchObject({ok: false, reason: "seal-invalid"});
  });
});

describe("verify: artifacts, events and certificate", () => {
  it("rejects a missing artifact", async () => {
    await expectFail({}, "artifact-missing", (bundle) => {
      delete (bundle.marks as Record<string, Buffer>).s1;
    });
  });

  it("rejects a modified artifact", async () => {
    await expectFail({}, "artifact-modified", (bundle) => {
      bundle.final = Buffer.from("tampered-final");
    });
  });

  it("rejects swapped artifacts", async () => {
    await expectFail({}, "artifact-swapped", (bundle) => {
      const {original, review} = bundle;
      bundle.original = review;
      bundle.review = original;
    });
  });

  it("rejects reordered events", async () => {
    await expectFail({}, "event-order", (bundle) => {
      const [first, second, ...rest] = bundle.events;
      bundle.events = [second, first, ...rest];
    });
  });

  it("rejects a dropped final event", async () => {
    await expectFail({}, "event-order", (bundle) => {
      bundle.events = bundle.events.slice(0, -1);
    });
  });

  it("rejects a forged certificate", async () => {
    await expectFail({}, "certificate-forged", (bundle) => {
      bundle.certificate = "Certificate of completion for env-1 (all parties signed)";
    });
  });

  it("never throws on a malformed bundle", async () => {
    const {trustedKeys} = await buildEvidence();
    const result = await verify({} as never, trustedKeys);
    expect(result.ok).toBe(false);
  });
});

describe("canonical fixture", () => {
  it("pins the independent canonicalizer", () => {
    expect(canonical({a: [true, "x"], b: 1})).toBe('{"a":[true,"x"],"b":1}');
  });
});

describe("verify: each field value is bound to its mark", () => {
  it.each([
    ["a date", "s2", "2026-12-19"],
    ["initials", "s3", "ZZ"],
    ["text", "s4", "Chief Executive"],
    ["a typed name", "s1", "Grace Hopper"],
  ])(
    "rejects a validly sealed decision whose %s value differs from the mark shown",
    async (_name, spotId, value) => {
      // The value stays well-formed and appearance/mark hashes stay honest; only the value moves.
      await expectFail(
        {fieldsFor: (_id, fields) => fields.map((f) => (f.spotId === spotId ? {...f, value} : f))},
        "mark-value-mismatch"
      );
    }
  );

  it("rejects a validly sealed decision whose markSha256 does not match its value", async () => {
    await expectFail(
      {
        fieldsFor: (_id, fields) =>
          fields.map((f) => (f.spotId === "s2" ? {...f, markSha256: sha256("2026-12-19")} : f)),
      },
      "mark-value-mismatch"
    );
  });
});
