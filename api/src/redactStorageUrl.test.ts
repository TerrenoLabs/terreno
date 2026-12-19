import {describe, expect, it} from "bun:test";

import {redactSensitiveRequestUrl} from "./expressServer";

describe("redactSensitiveRequestUrl signed storage and outbox params", () => {
  it("redacts sig and to", () => {
    const out = redactSensitiveRequestUrl(
      "/storage/a/b?action=read&expires=1&sig=abc123&to=x@y.test"
    );
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("x@y.test");
    expect(out).toContain("action=read");
  });

  it("redacts the signature, credential and session token of an S3 presigned URL", () => {
    const out = redactSensitiveRequestUrl(
      "https://bucket.s3.amazonaws.com/users/u1/a.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAFAKE%2F20301231%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20301231T000000Z&X-Amz-Expires=900" +
        "&X-Amz-Security-Token=fake-session-token&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=deadbeefcafe"
    );
    for (const secret of ["AKIAFAKE", "fake-session-token", "deadbeefcafe"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toStartWith("https://bucket.s3.amazonaws.com/");
    expect(out).toContain("X-Amz-Expires=900");
  });

  it("redacts the signature and credential of a GCS v4 signed URL", () => {
    const out = redactSensitiveRequestUrl(
      "https://storage.googleapis.com/b/users/u1/a.pdf?X-Goog-Algorithm=GOOG4-RSA-SHA256" +
        "&X-Goog-Credential=sa%40proj.iam.gserviceaccount.com%2F20301231%2Fauto%2Fstorage" +
        "&X-Goog-Date=20301231T000000Z&X-Goog-Expires=3600&X-Goog-SignedHeaders=host" +
        "&X-Goog-Signature=0123abcd"
    );
    expect(out).not.toContain("0123abcd");
    expect(out).not.toContain("gserviceaccount");
    expect(out).toContain("X-Goog-Expires=3600");
  });

  it("redacts the signature and access key of a legacy S3 query-string URL", () => {
    const out = redactSensitiveRequestUrl(
      "/bucket/a.pdf?AWSAccessKeyId=AKIALEGACY&Expires=1893456000&Signature=legacysig"
    );
    expect(out).not.toContain("AKIALEGACY");
    expect(out).not.toContain("legacysig");
  });

  it("redacts a sig parameter repeated in the query", () => {
    const out = redactSensitiveRequestUrl("/storage/local/k?sig=first&sig=second");
    expect(out).not.toContain("first");
    expect(out).not.toContain("second");
  });
});
