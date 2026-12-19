/**
 * T12: the static pieces of native signing. Universal links and Android App Links must be
 * declared in app.json. The E5 device flow must target the installed app, stay out of web flow
 * discovery, name only test ids the screens render for the envelope the harness seeds, and walk
 * every case of the brief. The host and user docs must describe what ships.
 */

import {describe, expect, it} from "bun:test";
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";

import {DEVICE_DECLINE_SPOTS, DEVICE_SIGN_SPOTS} from "../scripts/signingDeviceSeed";

const FRONTEND = resolve(import.meta.dir, "..");
const REPO = resolve(FRONTEND, "..");
const read = (path: string): string => readFileSync(path, "utf8");
const SIGN_GUIDE = resolve(REPO, "docs/user-guide/documents/sign-a-pdf.md");
// Level-2 sections the user-guide gate (scripts/userGuide/checkUserGuide.ts) accepts.
const GUIDE_SECTIONS = ["## What it does", "## How to use it", "## Intended use", "## Related"];

const guideSection = (heading: string): string => {
  const guide = read(SIGN_GUIDE);
  const start = guide.indexOf(`${heading}\n`);
  if (start === -1) {
    return "";
  }
  const rest = guide.slice(start + heading.length);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
};

// The app steps live in a level-3 subsection of How to use it that names iOS and Android.
const nativeGuideSteps = (): string => {
  const howTo = guideSection("## How to use it");
  const match = howTo.match(/^### .*iOS.*Android.*$/m);
  if (!match || match.index === undefined) {
    return "";
  }
  const rest = howTo.slice(match.index + match[0].length);
  const end = rest.search(/^#{2,3} /m);
  return match[0] + (end === -1 ? rest : rest.slice(0, end));
};

interface IntentFilter {
  action?: string;
  autoVerify?: boolean;
  category?: string[];
  data?: {
    host?: string;
    pathPrefix?: string;
    pathPattern?: string;
    path?: string;
    scheme?: string;
  }[];
}

const appJson = JSON.parse(read(resolve(FRONTEND, "app.json"))) as {
  expo: {
    android: {intentFilters?: IntentFilter[]; package: string};
    ios: {associatedDomains?: string[]; bundleIdentifier: string};
    scheme: string;
  };
};

describe("native link association in app.json", () => {
  const filters = appJson.expo.android.intentFilters ?? [];
  const signFilter = filters.find((f) =>
    (f.data ?? []).some((d) =>
      `${d.path ?? d.pathPrefix ?? d.pathPattern ?? ""}`.startsWith("/sign")
    )
  );

  it("declares an iOS associated domain with the applinks service", () => {
    const domains = appJson.expo.ios.associatedDomains ?? [];
    expect(domains.length).toBeGreaterThan(0);
    for (const domain of domains) {
      expect(domain.startsWith("applinks:")).toBe(true);
      expect(domain).not.toContain("://");
    }
  });

  it("declares a verified Android App Link for /sign over https", () => {
    expect(signFilter).toBeDefined();
    expect(signFilter?.autoVerify).toBe(true);
    expect(signFilter?.action).toBe("VIEW");
    expect(signFilter?.category).toContain("BROWSABLE");
    expect(signFilter?.category).toContain("DEFAULT");
    for (const data of signFilter?.data ?? []) {
      expect(data.scheme).toBe("https");
      expect(data.host).toBeTruthy();
    }
  });

  it("uses the same host on iOS and Android", () => {
    const iosHosts = (appJson.expo.ios.associatedDomains ?? []).map((d) =>
      d.replace("applinks:", "")
    );
    const androidHosts = (signFilter?.data ?? []).map((d) => d.host);
    expect(androidHosts.length).toBeGreaterThan(0);
    for (const host of androidHosts) {
      expect(iosHosts).toContain(host as string);
    }
  });

  it("leaves login and consent links alone: scheme and app ids are unchanged", () => {
    expect(appJson.expo.scheme).toBe("frontend");
    expect(appJson.expo.ios.bundleIdentifier).toBe("com.terreno.todo");
    expect(appJson.expo.android.package).toBe("com.terreno.todo");
  });
});

// --- E5 flow model -------------------------------------------------------------------------

/** A Maestro placeholder such as INVITATION_URL wrapped in dollar braces, as the flow writes it. */
const env = (name: string): string => ["$", "{", name, "}"].join("");

const FLOW_PATH = resolve(REPO, ".maestro/flows/signing/device.yaml");

/** The source files whose test ids the device flow may name. */
const SCREEN_SOURCES = [
  "example-frontend/app/sign/index.tsx",
  "ui/src/signing/Review.tsx",
  "ui/src/signing/Placement.tsx",
  "ui/src/SignatureCaptureField.tsx",
];

interface Step {
  arg: unknown;
  command: string;
  platform?: string;
}

type Selector = {
  checked?: boolean;
  childOf?: Selector;
  id?: string;
  index?: number;
  text?: string;
};

const flowSource = (): string => read(FLOW_PATH);

/** Flattens the flow, inlining `runFlow` and `retry` commands and remembering a platform. */
const flowSteps = (): Step[] => {
  const docs = flowSource().split(/^---\s*$/m);
  const commands = Bun.YAML.parse(docs[docs.length - 1]) as Record<string, unknown>[];
  const steps: Step[] = [];
  const walk = (list: Record<string, unknown>[], platform?: string): void => {
    for (const item of list) {
      const entry = typeof item === "string" ? {[item]: null} : item;
      const [command, arg] = Object.entries(entry)[0];
      if ((command === "runFlow" || command === "retry") && arg && typeof arg === "object") {
        const run = arg as {commands?: Record<string, unknown>[]; when?: {platform?: string}};
        walk(run.commands ?? [], run.when?.platform ?? platform);
        continue;
      }
      steps.push({arg, command, platform});
    }
  };
  walk(commands);
  return steps;
};

const selectorOf = (step: Step): Selector | undefined => {
  const arg = step.arg as Record<string, unknown> | string | null;
  if (typeof arg === "string") {
    return {text: arg};
  }
  if (!arg) {
    return undefined;
  }
  if (step.command === "swipe") {
    return arg.from as Selector | undefined;
  }
  if (step.command === "extendedWaitUntil") {
    const visible = arg.visible ?? arg.notVisible;
    return typeof visible === "string" ? {text: visible} : (visible as Selector);
  }
  return arg as Selector;
};

const idOf = (step: Step): string | undefined => selectorOf(step)?.id;

const isVisibleCheck = (step: Step, id: string): boolean =>
  (step.command === "assertVisible" ||
    (step.command === "extendedWaitUntil" &&
      Boolean((step.arg as {visible?: unknown} | null)?.visible))) &&
  idOf(step) === id;

const isNotVisibleCheck = (step: Step, id: string): boolean =>
  (step.command === "assertNotVisible" ||
    (step.command === "extendedWaitUntil" &&
      Boolean((step.arg as {notVisible?: unknown} | null)?.notVisible))) &&
  idOf(step) === id;

const indexWhere = (steps: Step[], from: number, match: (step: Step) => boolean): number => {
  for (let i = from; i < steps.length; i++) {
    if (match(steps[i])) {
      return i;
    }
  }
  return -1;
};

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every test id a screen renders, as an anchored pattern over the seeded spot ids. */
const renderedIdPatterns = (): RegExp[] => {
  const spotIds = [...DEVICE_SIGN_SPOTS, ...DEVICE_DECLINE_SPOTS].map((spot) => spot.id);
  const patterns: RegExp[] = [];
  for (const file of SCREEN_SOURCES) {
    const source = read(resolve(REPO, file));
    for (const match of source.matchAll(/testID\s*=\s*(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
      const raw = match[1] ?? match[2];
      const pattern = raw
        .split(/(\$\{[^}]+\})/)
        .map((part) => {
          if (part === env("spot.id")) {
            return `(${spotIds.map(escapeRegex).join("|")})`;
          }
          if (part.startsWith("${")) {
            return "\\d+";
          }
          return escapeRegex(part);
        })
        .join("");
      patterns.push(new RegExp(`^${pattern}$`));
    }
    // Components that default their own root id (Placement's "signing-placement").
    for (const match of source.matchAll(/testID\s*=\s*"([^"]+)",/g)) {
      patterns.push(new RegExp(`^${escapeRegex(match[1])}$`));
    }
  }
  return patterns;
};

/** Platform-owned ids (the Android share sheet) are not ours to render. */
const isAppId = (id: string): boolean => !id.includes(":id/");

const controlIdFor = (spot: {id: string; type: string}): string =>
  spot.type === "signature" || spot.type === "initials"
    ? `review-spot-${spot.id}-capture`
    : `review-spot-${spot.id}-input`;

const wrongControlIdFor = (spot: {id: string; type: string}): string =>
  spot.type === "signature" || spot.type === "initials"
    ? `review-spot-${spot.id}-input`
    : `review-spot-${spot.id}-capture`;

describe("E5 device flow: shape", () => {
  it("exists and targets the installed app by appId, not a web url", () => {
    expect(existsSync(FLOW_PATH)).toBe(true);
    const flow = flowSource();
    expect(flow).toMatch(/^appId:\s*com\.terreno\.todo\s*$/m);
    expect(flow).not.toMatch(/^url:/m);
  });

  it("stays out of web flow discovery", () => {
    const config = read(resolve(REPO, ".maestro/flows/config.yaml"));
    expect(config).not.toContain("signing");
    expect(config).not.toContain("device.yaml");
    expect(config).not.toMatch(/^\s*-\s*"?\*\*/m);
  });

  it("commits no code or invitation: both come from the harness at run time", () => {
    const flow = flowSource();
    expect(flow).not.toMatch(/inputText:\s*"?\d{6}"?\s*$/m);
    expect(flow).not.toMatch(/#[A-Za-z0-9_-]{32,}/);
    expect(flow).toContain(env("INVITATION_URL"));
    expect(flow).toContain(env("DECLINE_URL"));
  });
});

describe("E5 device flow: every id exists for the seeded envelope", () => {
  it("names only literal ids, so this test can check them", () => {
    for (const step of flowSteps()) {
      const id = idOf(step);
      if (id) {
        expect(id).not.toContain("${");
      }
    }
  });

  it("names only ids that the sign screen, Review or the capture field render", () => {
    const patterns = renderedIdPatterns();
    const missing = flowSteps()
      .map(idOf)
      .filter((id): id is string => Boolean(id) && isAppId(id as string))
      .filter((id) => !patterns.some((pattern) => pattern.test(id)));
    expect(missing).toEqual([]);
  });

  it("reaches every seeded spot with the control its type renders", () => {
    const ids = flowSteps().map(idOf);
    for (const spot of DEVICE_SIGN_SPOTS) {
      expect({id: spot.id, reached: ids.includes(controlIdFor(spot))}).toEqual({
        id: spot.id,
        reached: true,
      });
      expect({id: spot.id, wrong: ids.includes(wrongControlIdFor(spot))}).toEqual({
        id: spot.id,
        wrong: false,
      });
    }
  });

  it("the harness seeds the envelopes from the shared seed, not its own spots", () => {
    const harness = read(resolve(FRONTEND, "scripts/signingDeviceHarness.ts"));
    expect(harness).toMatch(/from "\.\/signingDeviceSeed"/);
    expect(harness).toContain("DEVICE_SIGN_SPOTS");
    expect(harness).toContain("DEVICE_DECLINE_SPOTS");
    expect(harness).not.toMatch(/type:\s*"signature"/);
  });

  it("seeds one spot of each field type", () => {
    const types = DEVICE_SIGN_SPOTS.map((spot) => spot.type).sort();
    expect(types).toEqual(["date", "initials", "signature", "text"]);
  });
});

describe("E5 device flow: brief cases", () => {
  it("opens an invitation on a cold launch and another on a warm launch", () => {
    let isRunning = false;
    let cold = 0;
    let warm = 0;
    for (const step of flowSteps()) {
      if (step.command === "launchApp") {
        isRunning = true;
      } else if (step.command === "stopApp") {
        isRunning = false;
      } else if (step.command === "openLink") {
        if (isRunning) {
          warm++;
        } else {
          cold++;
        }
        isRunning = true;
      }
    }
    expect(cold).toBeGreaterThan(0);
    expect(warm).toBeGreaterThan(0);
  });

  it("after a kill, a plain launch never reopens the scrubbed invitation", () => {
    const steps = flowSteps();
    const verified = indexWhere(steps, 0, (s) => isVisibleCheck(s, "review-root"));
    const stop = indexWhere(steps, verified, (s) => s.command === "stopApp");
    expect(verified).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(verified);
    expect(steps[stop + 1]?.command).toBe("launchApp");
    const nextLink = indexWhere(steps, stop + 1, (s) => s.command === "openLink");
    const checks = steps.slice(stop + 2, nextLink === -1 ? undefined : nextLink);
    expect(checks.some((s) => isNotVisibleCheck(s, "review-root"))).toBe(true);
    expect(checks.some((s) => isNotVisibleCheck(s, "sign-request-root"))).toBe(true);
    expect(checks.some((s) => isNotVisibleCheck(s, "sign-code-root"))).toBe(true);
  });

  it("re-opening the redeemed link shows the expired screen, then recovers by mail", () => {
    const steps = flowSteps();
    const verified = indexWhere(steps, 0, (s) => isVisibleCheck(s, "review-root"));
    const reopen = indexWhere(
      steps,
      verified + 1,
      (s) => s.command === "openLink" && s.arg === env("INVITATION_URL")
    );
    expect(reopen).toBeGreaterThan(verified);
    const expired = indexWhere(steps, reopen, (s) => isVisibleCheck(s, "sign-expired-root"));
    expect(expired).toBeGreaterThan(reopen);
    const request = indexWhere(
      steps,
      reopen,
      (s) => s.command === "tapOn" && idOf(s) === "sign-request-code-button"
    );
    expect(request).toBeGreaterThan(reopen);
    expect(request).toBeLessThan(expired);
    const noEditor = indexWhere(steps, expired, (s) => isNotVisibleCheck(s, "review-root"));
    expect(noEditor).toBeGreaterThan(expired);
    const recover = indexWhere(
      steps,
      expired,
      (s) => s.command === "tapOn" && idOf(s) === "sign-recover-button"
    );
    const sent = indexWhere(steps, recover, (s) => isVisibleCheck(s, "sign-recover-sent"));
    const fresh = indexWhere(
      steps,
      sent,
      (s) => s.command === "openLink" && s.arg === env("output.link")
    );
    const reverified = indexWhere(steps, fresh, (s) => isVisibleCheck(s, "review-root"));
    expect(recover).toBeGreaterThan(expired);
    expect(sent).toBeGreaterThan(recover);
    expect(fresh).toBeGreaterThan(sent);
    expect(reverified).toBeGreaterThan(fresh);
  });

  it("waits for each mailed code and link with a retry that fails on a stale value", () => {
    const steps = flowSteps();
    const reads = steps.filter((s) => s.command === "runScript");
    expect(reads.length).toBeGreaterThan(0);
    for (const step of reads) {
      const scriptEnv = (step.arg as {env?: Record<string, string>}).env ?? {};
      expect(["code", "link"]).toContain(scriptEnv.MODE);
    }
    const linkRead = reads.find(
      (s) => (s.arg as {env?: Record<string, string>}).env?.MODE === "link"
    );
    expect((linkRead?.arg as {env?: Record<string, string>} | undefined)?.env?.PREVIOUS_LINK).toBe(
      env("INVITATION_URL")
    );
    const flow = flowSource();
    expect(flow).toMatch(/- retry:/);
    expect(flow).toMatch(/assertTrue: \$\{output\.ready == "true"\}/);
  });

  it("asks for a fresh link through the screen, not by calling the API from the flow", () => {
    const scripts = flowSteps()
      .filter((s) => s.command === "runScript")
      .map((s) => (s.arg as {file: string}).file);
    for (const file of new Set(scripts)) {
      const source = read(resolve(REPO, ".maestro/flows/signing", file));
      expect({file, posts: /http\.post/.test(source)}).toEqual({file, posts: false});
    }
  });

  it("zooms the review in and back to 100% before entering any value", () => {
    const steps = flowSteps();
    const reviews: number[] = [];
    steps.forEach((s, i) => {
      if (isVisibleCheck(s, "review-root")) {
        reviews.push(i);
      }
    });
    const finish = indexWhere(
      steps,
      0,
      (s) => s.command === "tapOn" && idOf(s) === "review-finish-button"
    );
    const signingReview = reviews.filter((i) => i < finish).pop() ?? -1;
    expect(signingReview).toBeGreaterThan(-1);
    const isZoomValue = (s: Step, text: string): boolean =>
      idOf(s) === "review-zoom-value" && selectorOf(s)?.text === text;
    const start = indexWhere(
      steps,
      signingReview,
      (s) => s.command === "assertVisible" && isZoomValue(s, "100%")
    );
    const zoomIn = indexWhere(
      steps,
      signingReview,
      (s) => s.command === "tapOn" && idOf(s) === "review-zoom-in"
    );
    const zoomed = indexWhere(
      steps,
      zoomIn,
      (s) => s.command === "assertNotVisible" && isZoomValue(s, "100%")
    );
    const zoomOut = indexWhere(
      steps,
      zoomed,
      (s) => s.command === "tapOn" && idOf(s) === "review-zoom-out"
    );
    const back = indexWhere(
      steps,
      zoomOut,
      (s) => s.command === "assertVisible" && isZoomValue(s, "100%")
    );
    const firstInput = indexWhere(steps, signingReview, (s) => s.command === "inputText");
    expect(start).toBeGreaterThan(signingReview);
    expect(zoomIn).toBeGreaterThan(start);
    expect(zoomed).toBeGreaterThan(zoomIn);
    expect(zoomOut).toBeGreaterThan(zoomed);
    expect(back).toBeGreaterThan(zoomOut);
    expect(back).toBeLessThan(firstInput);
    expect(back).toBeLessThan(finish);
  });

  it("draws the signature with a finger: picks Draw, then swipes on the pad", () => {
    const steps = flowSteps();
    const signature = DEVICE_SIGN_SPOTS.find((spot) => spot.type === "signature");
    expect(signature).toBeDefined();
    const draw = indexWhere(
      steps,
      0,
      (s) =>
        s.command === "tapOn" &&
        selectorOf(s)?.text === "Draw" &&
        selectorOf(s)?.childOf?.id === `review-spot-${signature?.id}`
    );
    expect(draw).toBeGreaterThan(-1);
    const swipe = indexWhere(
      steps,
      draw,
      (s) => s.command === "swipe" && idOf(s) === `review-spot-${signature?.id}-capture`
    );
    expect(swipe).toBeGreaterThan(draw);
  });

  it("types the initials, a YYYY-MM-DD date and the text with the keyboard, then hides it", () => {
    const steps = flowSteps();
    for (const spot of DEVICE_SIGN_SPOTS.filter((s) => s.type !== "signature")) {
      const tap = indexWhere(
        steps,
        0,
        (s) => s.command === "tapOn" && idOf(s) === controlIdFor(spot)
      );
      expect({id: spot.id, tapped: tap > -1}).toEqual({id: spot.id, tapped: true});
      const input = steps[tap + 1];
      expect({id: spot.id, next: input?.command}).toEqual({id: spot.id, next: "inputText"});
      if (spot.type === "date") {
        expect(String(input?.arg)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
    const finish = indexWhere(
      steps,
      0,
      (s) => s.command === "tapOn" && idOf(s) === "review-finish-button"
    );
    const lastInput = steps.map((s) => s.command).lastIndexOf("inputText");
    const hide = indexWhere(steps, 0, (s) => s.command === "hideKeyboard");
    expect(hide).toBeGreaterThan(-1);
    expect(steps.slice(0, finish).some((s) => s.command === "hideKeyboard")).toBe(true);
    expect(finish).toBeGreaterThan(-1);
    expect(lastInput).toBeGreaterThan(-1);
  });

  it("finds every field by its accessible label and checks the disclosure state", () => {
    const steps = flowSteps();
    const texts = steps
      .filter((s) => s.command === "assertVisible")
      .map((s) => selectorOf(s)?.text)
      .filter(Boolean);
    for (const spot of DEVICE_SIGN_SPOTS) {
      expect(texts).toContain(spot.label);
    }
    const signature = DEVICE_SIGN_SPOTS.find((spot) => spot.type === "signature");
    expect(texts).toContain(`Clear ${signature?.label}`);
    const disclosure = steps
      .filter((s) => s.command === "assertVisible" && idOf(s) === "review-disclosure-checkbox")
      .map((s) => selectorOf(s)?.checked);
    expect(disclosure).toEqual([false, true]);
  });

  it("signs, then reopens the final copy and returns to the done screen", () => {
    const steps = flowSteps();
    const finish = indexWhere(
      steps,
      0,
      (s) => s.command === "tapOn" && idOf(s) === "review-finish-button"
    );
    const done = indexWhere(steps, finish, (s) => isVisibleCheck(s, "sign-done-root"));
    const share = indexWhere(
      steps,
      done,
      (s) => s.command === "tapOn" && idOf(s) === "sign-download-button"
    );
    const back = indexWhere(steps, share + 1, (s) => isVisibleCheck(s, "sign-done-root"));
    expect(done).toBeGreaterThan(finish);
    expect(share).toBeGreaterThan(done);
    expect(back).toBeGreaterThan(share);
    const platforms = steps.slice(share, back).map((s) => s.platform);
    expect(platforms).toContain("iOS");
    expect(platforms).toContain("Android");
  });

  it("declines the second invitation and never shows the sender editor", () => {
    const steps = flowSteps();
    const open = indexWhere(
      steps,
      0,
      (s) => s.command === "openLink" && s.arg === env("DECLINE_URL")
    );
    const decline = indexWhere(
      steps,
      open,
      (s) => s.command === "tapOn" && idOf(s) === "review-decline-button"
    );
    const confirm = indexWhere(
      steps,
      decline,
      (s) => s.command === "tapOn" && idOf(s) === "review-decline-confirm-button"
    );
    const declined = indexWhere(steps, confirm, (s) => isVisibleCheck(s, "sign-declined-root"));
    expect(open).toBeGreaterThan(-1);
    expect(decline).toBeGreaterThan(open);
    expect(confirm).toBeGreaterThan(decline);
    expect(declined).toBeGreaterThan(confirm);
    expect(steps.some((s) => isNotVisibleCheck(s, "signing-placement"))).toBe(true);
  });

  it("rejects a wrong code without opening the review", () => {
    const steps = flowSteps();
    const wrong = indexWhere(
      steps,
      0,
      (s) => s.command === "inputText" && s.arg === env("WRONG_CODE")
    );
    const error = indexWhere(steps, wrong, (s) => isVisibleCheck(s, "sign-code-error"));
    expect(wrong).toBeGreaterThan(-1);
    expect(error).toBeGreaterThan(wrong);
    expect(isNotVisibleCheck(steps[error + 1], "review-root")).toBe(true);
  });
});

describe("native signing docs", () => {
  const nativeRow = (): string =>
    read(resolve(REPO, "docs/regression/ui-native.md"))
      .split("\n")
      .find((line) => line.startsWith("| NATIVE-006")) ?? "";

  it("lists NATIVE-006 as a manual iOS and Android regression case", () => {
    const row = nativeRow();
    expect(row).toContain("iOS, Android");
    expect(row).toContain("manual");
    expect(row).toContain("arbitrary-signing");
  });

  it("NATIVE-006 starts signed out, sends two invitations and saves the final PDF to Files", () => {
    const [, , , steps, expected] = nativeRow()
      .split("|")
      .map((cell) => cell.trim());
    expect(steps).toMatch(/sign(ed)? out/i);
    expect(steps).toMatch(/two invit/i);
    expect(steps).toContain("Files");
    expect(expected).toMatch(/marks and dates match the web copy/i);
  });

  it("NATIVE-006 recovers through a new mailed link and expects only what a tester can see", () => {
    const row = nativeRow();
    expect(row).not.toMatch(/open the link again and verify again/i);
    if (/force quit|close the app/i.test(row)) {
      expect(row).toContain("Email me a new link");
    }
    expect(row).not.toMatch(/cache/i);
  });

  it("documents the host association files and signing fingerprints", () => {
    const path = resolve(REPO, "docs/how-to/signing-links.md");
    expect(existsSync(path)).toBe(true);
    const doc = read(path);
    expect(doc).toContain("apple-app-site-association");
    expect(doc).toContain("assetlinks.json");
    expect(doc.toLowerCase()).toContain("sha256");
  });

  it("covers native invitation, recovery and sharing in the signing guide", () => {
    const native = nativeGuideSteps().toLowerCase();
    expect(native).toContain("ios");
    expect(native).toContain("android");
    expect(native).toContain("share");
  });

  it("the guide keeps only the sections the user-guide gate allows", () => {
    const guide = read(SIGN_GUIDE);
    const headings = guide.match(/^## .+$/gm) ?? [];
    for (const heading of headings) {
      expect(GUIDE_SECTIONS).toContain(heading.trim());
    }
  });

  it("the guide puts the app steps under How to use it beside the web steps", () => {
    const howTo = guideSection("## How to use it");
    expect(howTo).toContain("Email me a code");
    expect(howTo).toContain("Finish signing");
    expect(howTo).toContain("Decline to sign");
    expect(howTo).toMatch(/^### .*iOS.*Android.*$/m);
  });

  it("the guide sends a closed or expired app to a new mailed link, not the spent one", () => {
    const guide = read(SIGN_GUIDE);
    const native = nativeGuideSteps();
    expect(native).toContain("Email me a new link");
    expect(guide).not.toMatch(/open the link again/i);
    expect(guide).not.toMatch(/open the link and verify again/i);
  });
});
