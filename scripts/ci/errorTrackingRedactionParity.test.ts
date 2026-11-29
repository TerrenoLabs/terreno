import {describe, expect, it} from "bun:test";

import {redactSensitiveEvent as redactApi} from "../../api/src/errorTracking";
import {redactSensitiveEvent as redactSyncdb} from "../../syncdb/src/app/errorTracking";

/**
 * `@terreno/api` and `@terreno/syncdb` each carry a copy of the credential redactor because the
 * client package cannot depend on the server one. This test feeds both the same inputs, so it
 * fails as soon as one copy changes without the other.
 */
let deep: Record<string, unknown> = {leaf: "kept-text", token: "deep-token"};
for (let i = 0; i < 20; i++) {
  deep = {child: deep};
}

class Opaque {
  password = "inside-an-instance";
}

const FIXTURES: Record<string, object> = {
  arrays: {list: [{name: "kept", password: "p"}, "x?token=abc", 3, null]},
  bareQuery: {query_string: "token=abc&page=2"},
  breadcrumbs: {
    breadcrumbs: [
      {category: "navigation", data: {from: "/a", to: "/reset?token=abc&ok=1"}},
      {category: "navigation", data: {to: "/login?handoff=nonce#ott=onetime"}},
    ],
  },
  classInstances: {count: 3, flag: true, instance: new Opaque(), none: null},
  deepNesting: deep,
  handoff: {
    request: {url: "https://app.example/login?handoff=nonce&ok=1#ott=onetime"},
    tags: {handoff: "nonce", ott: "onetime"},
  },
  headers: {
    request: {
      headers: {
        Accept: "*/*",
        Authorization: "Bearer a",
        Cookie: "c=1",
        "Proxy-Authorization": "x",
        "Set-Cookie": "s=1",
        "X-Api-Key": "k",
      },
    },
  },
  hostile: {
    a: "#jwt".repeat(2000),
    b: `#${"jwt".repeat(2000)}`,
    c: "&token=".repeat(2000),
  },
  lookAlikes: {
    bottom: "/bottom?bottom=1&ottoman=2",
    message:
      "GET /reset?page=2&resetToken=abc#access_token=def;apiKey=k a=b?secret=1&jwt=j&password=p&x-api-key=k&credentials=c",
    transaction: "/api/token/refresh?page=2&q=1",
  },
  modules: {modules: {jsonwebtoken: "9.0.2"}, user: {id: "u1", jwt: "j"}},
};

describe("credential redactor copies", () => {
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    it(`redact the same way: ${name}`, () => {
      expect(redactSyncdb(fixture)).toEqual(redactApi(fixture));
    });
  }

  it("actually redact something, so the comparison is not vacuous", () => {
    const redacted = JSON.stringify(redactApi(FIXTURES.handoff as object));
    expect(redacted).not.toContain("onetime");
    expect(redacted).toContain("[Filtered]");
  });
});
