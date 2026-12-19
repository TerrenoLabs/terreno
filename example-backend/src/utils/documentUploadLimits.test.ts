import {describe, expect, it} from "bun:test";

import {documentUploadLimitsFromEnv} from "./documentUploadLimits";

describe("documentUploadLimitsFromEnv", () => {
  it("leaves both limits to the package defaults when unset or blank", () => {
    expect(documentUploadLimitsFromEnv({})).toEqual({});
    expect(
      documentUploadLimitsFromEnv({DOCUMENT_LINK_MAX_UPLOAD_MB: "", DOCUMENT_MAX_FILE_SIZE_MB: " "})
    ).toEqual({});
  });

  it("converts megabytes to bytes, including fractions", () => {
    expect(
      documentUploadLimitsFromEnv({
        DOCUMENT_LINK_MAX_UPLOAD_MB: "0.5",
        DOCUMENT_MAX_FILE_SIZE_MB: "40",
      })
    ).toEqual({maxFileSize: 40 * 1024 * 1024, maxUploadFileSize: 512 * 1024});
  });

  it("reads each variable on its own", () => {
    expect(documentUploadLimitsFromEnv({DOCUMENT_LINK_MAX_UPLOAD_MB: "10"})).toEqual({
      maxUploadFileSize: 10 * 1024 * 1024,
    });
  });

  it("refuses zero, negative, non-numeric and infinite values, naming the variable", () => {
    for (const value of ["0", "-5", "abc", "Infinity", "10MB"]) {
      expect(() => documentUploadLimitsFromEnv({DOCUMENT_MAX_FILE_SIZE_MB: value})).toThrow(
        "DOCUMENT_MAX_FILE_SIZE_MB must be a positive number of megabytes"
      );
      expect(() => documentUploadLimitsFromEnv({DOCUMENT_LINK_MAX_UPLOAD_MB: value})).toThrow(
        "DOCUMENT_LINK_MAX_UPLOAD_MB"
      );
    }
  });
});
