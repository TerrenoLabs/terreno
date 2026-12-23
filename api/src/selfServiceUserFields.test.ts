import {describe, expect, it} from "bun:test";
import {createSecureDefaultsReporter} from "./secureDefaults";
import {filterSelfServiceBody} from "./selfServiceUserFields";

describe("filterSelfServiceBody", () => {
  it("keeps listed fields and drops the rest, matching dotted keys by root", () => {
    const result = filterSelfServiceBody({
      body: {name: "Ann", plan: "pro", "plan.tier": "pro", "profile.bio": "hi"},
      configured: ["name", "profile"],
      route: "PATCH /auth/me",
    });
    expect(result).toEqual({name: "Ann", "profile.bio": "hi"});
  });

  it("keeps everything in warn mode when unset", () => {
    const body = {name: "Ann", plan: "pro"};
    const reporter = createSecureDefaultsReporter({mode: "warn"});
    expect(filterSelfServiceBody({body, reporter, route: "PATCH /auth/me"})).toEqual(body);
  });

  it("applies name and email in enforce mode when unset", () => {
    const reporter = createSecureDefaultsReporter({mode: "enforce"});
    const result = filterSelfServiceBody({
      body: {email: "a@example.com", name: "Ann", plan: "pro"},
      reporter,
      route: "PATCH /auth/me",
    });
    expect(result).toEqual({email: "a@example.com", name: "Ann"});
  });
});
