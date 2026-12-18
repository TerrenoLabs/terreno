import {describe, expect, it} from "bun:test";
import {createPublicKey, verify as cryptoVerify} from "node:crypto";

import {canonical, createKeys, sha256} from "../tests/evidenceFixture";
import {sealDecision, sealManifest} from "./seal";

const fields = [
  {
    appearanceSha256: sha256("a"),
    markSha256: sha256("m"),
    spotId: "s1",
    type: "signature" as const,
    value: "Ada",
  },
];
const base = {
  acceptedAt: "2026-12-18T10:01:00Z",
  fields,
  frozenDigest: sha256("frozen"),
  participantId: "p1",
  previousEventDigest: sha256("prev"),
  requestId: "req-1",
};

describe("sealDecision", () => {
  it("signs the canonical digest of the decision with the signer port's key", async () => {
    const keys = createKeys(["k1"]);
    const calls: string[] = [];
    const inner = keys.signerFor("k1");
    const signer = {
      sign: async (digest: string) => {
        calls.push(digest);
        return inner.sign(digest);
      },
    };
    const sealed = await sealDecision({...base, signer});
    const {digest, keyId, signature, ...payload} = sealed;
    expect(digest).toBe(sha256(canonical(payload)));
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(keyId).toBe("k1");
    expect(calls).toEqual([digest]);
    expect(
      cryptoVerify(
        null,
        Buffer.from(digest),
        createPublicKey(keys.publicKeys.k1),
        Buffer.from(signature, "base64")
      )
    ).toBe(true);
  });

  it("binds the frozen digest, the prior event head and the field values", async () => {
    const signer = createKeys(["k1"]).signerFor("k1");
    const original = await sealDecision({...base, signer});
    expect(original.frozenDigest).toBe(base.frozenDigest);
    expect(original.previousEventDigest).toBe(base.previousEventDigest);
    const other = [
      await sealDecision({...base, frozenDigest: sha256("other"), signer}),
      await sealDecision({...base, previousEventDigest: sha256("other"), signer}),
      await sealDecision({...base, fields: [{...fields[0], value: "Eve"}], signer}),
    ];
    for (const sealed of other) {
      expect(sealed.digest).not.toBe(original.digest);
    }
  });

  it("is deterministic for identical input", async () => {
    const signer = createKeys(["k1"]).signerFor("k1");
    const a = await sealDecision({...base, signer});
    const b = await sealDecision({...base, signer});
    expect(a.digest).toBe(b.digest);
  });
});

describe("sealManifest", () => {
  const artifacts = {final: sha256("final"), original: sha256("original")};

  it("covers the event head, every signer seal and every artifact digest", async () => {
    const keys = createKeys(["k1", "k2"]);
    const decision = await sealDecision({...base, signer: keys.signerFor("k1")});
    const input = {
      artifacts,
      completedAt: "2026-12-18T10:05:00Z",
      decisions: [decision],
      eventHead: sha256("head"),
      frozenDigest: base.frozenDigest,
      signer: keys.signerFor("k2"),
    };
    const manifest = await sealManifest(input);
    const {digest, keyId, signature, ...payload} = manifest;
    expect(digest).toBe(sha256(canonical(payload)));
    expect(keyId).toBe("k2");
    expect(manifest.decisionDigests).toEqual([decision.digest]);
    expect(manifest.eventHead).toBe(sha256("head"));
    expect(manifest.artifacts).toEqual(artifacts);
    expect(
      cryptoVerify(
        null,
        Buffer.from(digest),
        createPublicKey(keys.publicKeys.k2),
        Buffer.from(signature, "base64")
      )
    ).toBe(true);

    const changedArtifact = await sealManifest({
      ...input,
      artifacts: {...artifacts, final: sha256("x")},
    });
    const changedHead = await sealManifest({...input, eventHead: sha256("other")});
    expect(changedArtifact.digest).not.toBe(manifest.digest);
    expect(changedHead.digest).not.toBe(manifest.digest);
  });
});
