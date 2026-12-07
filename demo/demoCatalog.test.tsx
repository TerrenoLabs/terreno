import {describe, it} from "bun:test";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {Box} from "@terreno/ui";
import {assert} from "chai";

import {buildDemoCatalog, type DemoCatalog, demoCatalogDrift} from "./demoCatalog";
import {DemoConfig, type DemoConfiguration} from "./demoConfig";
import {demoVersionsUrl} from "./demoVersions";

const CATALOG_PATH = join(import.meta.dir, "demo-catalog.json");
const VERSIONS_URL = "https://example.test/versions.json";

const stubConfig = (overrides: Partial<DemoConfiguration>): DemoConfiguration => {
  return {
    a11yNotes: [],
    category: "Component",
    component: Box,
    demo: () => <Box />,
    demoOptions: {},
    description: "stub description",
    interfaceName: "BoxProps",
    name: "Stub",
    props: {},
    related: [],
    status: {
      android: "ready",
      documentation: "ready",
      figma: "notSupported",
      ios: "ready",
      web: "ready",
    },
    stories: {},
    usage: {do: [], doNot: []},
    ...overrides,
  };
};

const freshCatalog = (): DemoCatalog => {
  return buildDemoCatalog({configs: DemoConfig, versionsUrl: demoVersionsUrl(undefined)});
};

describe("buildDemoCatalog", () => {
  it("lists route, usageExample, categories, and inventory story ids with stability", () => {
    const catalog = buildDemoCatalog({
      configs: [
        stubConfig({
          category: ["Component", "Form"],
          name: "Date Field",
          shortDescription: "short",
          stories: {
            Flaky: {excludeReason: "animates", render: () => <Box />, stability: "exclude"},
            Hidden: {render: () => <Box />, showInDemo: false},
          },
          usageExample: 'import {DateField} from "@terreno/ui";',
        }),
      ],
      versionsUrl: VERSIONS_URL,
    });
    assert.equal(catalog.versionsUrl, VERSIONS_URL);
    assert.deepEqual(catalog.components[0], {
      categories: ["Component", "Form"],
      description: "short",
      hidden: false,
      name: "Date Field",
      route: "/demo/Date%20Field",
      stories: [
        {id: "Date Field / demo", name: "demo", showInDemo: true, stability: "stable"},
        {
          excludeReason: "animates",
          id: "Date Field / Flaky",
          name: "Flaky",
          showInDemo: true,
          stability: "exclude",
        },
        {id: "Date Field / Hidden", name: "Hidden", showInDemo: false, stability: "stable"},
      ],
      usageExample: 'import {DateField} from "@terreno/ui";',
    });
  });

  it("keeps hidden configs with a flag and sorts by name", () => {
    const catalog = buildDemoCatalog({
      configs: [stubConfig({hidden: true, name: "Zed"}), stubConfig({name: "Alpha"})],
      versionsUrl: VERSIONS_URL,
    });
    assert.deepEqual(
      catalog.components.map((entry) => [entry.name, entry.hidden, entry.categories]),
      [
        ["Alpha", false, ["Component"]],
        ["Zed", true, ["Component"]],
      ]
    );
    assert.equal(catalog.components[1]?.usageExample, "");
  });
});

describe("demoCatalogDrift", () => {
  const base = buildDemoCatalog({
    configs: [stubConfig({name: "Alpha"}), stubConfig({name: "Beta"})],
    versionsUrl: VERSIONS_URL,
  });

  it("reports a registered component missing from the committed JSON", () => {
    const committed = {...base, components: base.components.slice(0, 1)};
    assert.deepEqual(demoCatalogDrift({committed, fresh: base}), [
      "Beta is missing from demo-catalog.json",
    ]);
  });

  it("reports stale entries, removed components, and a changed versions URL", () => {
    const [alpha, beta] = base.components;
    if (!alpha || !beta) {
      throw new Error("stub catalog should have two components");
    }
    const committed: DemoCatalog = {
      ...base,
      components: [{...alpha, usageExample: "old"}, beta, {...beta, name: "Gone"}],
      schemaVersion: 0,
      versionsUrl: "https://old.test/versions.json",
    };
    assert.deepEqual(demoCatalogDrift({committed, fresh: base}), [
      `versionsUrl is https://old.test/versions.json, expected ${VERSIONS_URL}`,
      "schemaVersion is 0, expected 1",
      "Alpha is stale in demo-catalog.json",
      "Gone is in demo-catalog.json but no longer registered",
    ]);
  });

  it("reports a reordered catalog and passes an identical one", () => {
    const reordered = {...base, components: [...base.components].reverse()};
    assert.deepEqual(demoCatalogDrift({committed: reordered, fresh: base}), [
      "component order differs from DemoConfig",
    ]);
    assert.deepEqual(demoCatalogDrift({committed: base, fresh: base}), []);
  });
});

describe("demo-catalog.json", () => {
  // `bun run demo:catalog` sets DEMO_CATALOG_WRITE=1 to regenerate the committed file.
  if (process.env.DEMO_CATALOG_WRITE === "1") {
    it("writes demo-catalog.json from DemoConfig", () => {
      writeFileSync(CATALOG_PATH, `${JSON.stringify(freshCatalog(), null, 2)}\n`);
      assert.isTrue(existsSync(CATALOG_PATH));
    });
    return;
  }

  it("matches the registered DemoConfig (run `bun run demo:catalog` to update)", () => {
    assert.isTrue(existsSync(CATALOG_PATH), "demo-catalog.json is missing");
    const committed = JSON.parse(readFileSync(CATALOG_PATH, "utf-8")) as DemoCatalog;
    const issues = demoCatalogDrift({committed, fresh: freshCatalog()});
    assert.isEmpty(issues, `Run \`bun run demo:catalog\`:\n${issues.join("\n")}`);
  });

  it("indexes Button with its usage snippet, route, and the production versions manifest", () => {
    const committed = JSON.parse(readFileSync(CATALOG_PATH, "utf-8")) as DemoCatalog;
    const button = committed.components.find((entry) => entry.name === "Button");
    assert.include(button?.usageExample, 'import {Button} from "@terreno/ui"');
    assert.equal(button?.route, "/demo/Button");
    assert.include(
      (button?.stories ?? []).map((story) => story.id),
      "Button / Variants"
    );
    assert.equal(committed.versionsUrl, "https://terreno-demo.netlify.app/versions.json");
  });
});
