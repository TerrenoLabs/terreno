import {describe, expect, it} from "bun:test";

import {buildEvidence} from "../tests/evidenceFixture";
import {projectRecipientReceipt} from "./receipt";

describe("projectRecipientReceipt", () => {
  it("never contains raw audit data or other parties' network details", async () => {
    const {bundle} = await buildEvidence();
    const receipt = projectRecipientReceipt(bundle, "p1");
    const text = JSON.stringify(receipt);
    expect(text).not.toContain("198.51.100"); // every participant's ip
    expect(text).not.toContain("203.0.113.9"); // sender ip
    expect(text).not.toContain("UA-p2");
    expect(text).not.toContain("userAgent");
    expect(receipt).not.toHaveProperty("events");
  });

  it("carries the recipient's own signed decision and the completion digest", async () => {
    const {bundle} = await buildEvidence();
    const receipt = projectRecipientReceipt(bundle, "p1");
    expect(receipt.participantId).toBe("p1");
    expect(receipt.decision.digest).toBe(bundle.decisions[0].digest);
    expect(receipt.manifestDigest).toBe(bundle.manifest.digest);
    expect(JSON.stringify(receipt)).not.toContain(bundle.decisions[1].digest);
  });
});
