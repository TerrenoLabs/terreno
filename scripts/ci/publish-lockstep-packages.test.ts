import {describe, it} from "bun:test";
import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {assert} from "chai";

import {
  parseCircleReleasePackageLists,
  parseCircleReleasePackages,
} from "../../website/scripts/docs-audit";
import {PUBLISHED_PACKAGES} from "../check-license-coverage/lib";

const repoRoot = join(import.meta.dir, "../..");
const circleConfig = readFileSync(join(repoRoot, ".circleci/continue-config.yml"), "utf8");
const publishWorkflow = readFileSync(
  join(repoRoot, ".github/workflows/publish-on-tag.yml"),
  "utf8"
);
const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
const dogfoodSkill = readFileSync(
  join(repoRoot, ".rulesync/skills/build-terreno-app/SKILL.md"),
  "utf8"
);

// Workspace packages npm should carry: not private and published with public access.
const publicWorkspacePackages = (): string[] => {
  const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    workspaces: string[] | {packages: string[]};
  };
  const workspaces = Array.isArray(rootPackage.workspaces)
    ? rootPackage.workspaces
    : rootPackage.workspaces.packages;
  return workspaces
    .filter((workspace) => existsSync(join(repoRoot, workspace, "package.json")))
    .filter((workspace) => {
      const pkg = JSON.parse(readFileSync(join(repoRoot, workspace, "package.json"), "utf8")) as {
        private?: boolean;
        publishConfig?: {access?: string};
      };
      return pkg.private !== true && pkg.publishConfig?.access === "public";
    })
    .sort();
};

describe("lockstep publish package lists", () => {
  it("publishes and version-bumps every public workspace package in the CircleCI release", () => {
    const lists = parseCircleReleasePackageLists(circleConfig);
    assert.lengthOf(lists, 3, "compile, publish, and master version bump lists");
    const expected = publicWorkspacePackages();
    assert.include(expected, "cli");
    for (const list of lists) {
      assert.deepEqual(list, expected);
    }
    assert.deepEqual(parseCircleReleasePackages(circleConfig), expected);
  });

  it("publishes the gateway after the API and bumps both in the tag workflow", () => {
    assert.include([...PUBLISHED_PACKAGES], "mcp-gateway");
    assert.include(
      publishWorkflow,
      "publish-mcp-gateway:\n    needs: [check-changes, publish-api, publish-test]"
    );
    assert.include(publishWorkflow, 'prepare-package-publish.mjs mcp-gateway "$VERSION"');
    assert.match(
      publishWorkflow,
      /update_version mcp-gateway .*needs\.publish-mcp-gateway\.result/
    );
    assert.include(publishWorkflow, 'add_status "@terreno/mcp-gateway"');
  });

  it("includes announcements in CircleCI tag publish and master version bump", () => {
    assert.include(circleConfig, "announcements");
    assert.match(
      circleConfig,
      /api-health announcements comms feature-flags jobs create-terreno-app mcp-gateway mcp-server syncdb cli/
    );
  });

  it("includes create-terreno-app in CircleCI tag publish and master version bump", () => {
    assert.match(
      circleConfig,
      /packages=\(\s*\n\s*api test blocks ui admin-backend admin-frontend admin-spa ai\s*\n\s*api-health announcements comms feature-flags jobs create-terreno-app mcp-gateway mcp-server syncdb cli\s*\n\s*\)/
    );
    assert.match(
      circleConfig,
      /for package in api test blocks ui admin-backend admin-frontend admin-spa ai api-health announcements comms feature-flags jobs create-terreno-app mcp-gateway mcp-server syncdb cli; do/
    );
  });

  it("publishes blocks before ui and ai because both depend on it at install time", () => {
    assert.include([...PUBLISHED_PACKAGES], "blocks");
    assert.match(publishWorkflow, /publish-blocks:[\s\S]*?working-directory: blocks/);
    assert.match(publishWorkflow, /publish-ui:\n {4}needs: \[check-changes, publish-blocks\]/);
    assert.match(
      publishWorkflow,
      /publish-ai:\n {4}needs: \[check-changes, publish-api, publish-test, publish-blocks, publish-jobs\]/
    );
    assert.match(
      publishWorkflow,
      /update_version blocks "\$\{\{ needs\.publish-blocks\.result \}\}"/
    );
    assert.match(publishWorkflow, /add_status "@terreno\/blocks"/);
    assert.match(publishWorkflow, /notify:[\s\S]*?needs: \[[^\]]*publish-blocks/);
  });

  it("publishes jobs before ai because ai's optional JobsRunner installs it as a dev dependency", () => {
    assert.match(publishWorkflow, /publish-ai:\n {4}needs: \[[^\]]*publish-jobs/);
  });

  it("includes create-terreno-app in GitHub tag publish fallback workflow", () => {
    assert.match(publishWorkflow, /publish-create-terreno-app:/);
    assert.match(publishWorkflow, /needs\.publish-create-terreno-app\.result/);
    assert.match(
      publishWorkflow,
      /update_version create-terreno-app "\$\{\{ needs\.publish-create-terreno-app\.result \}\}"/
    );
    assert.match(publishWorkflow, /add_status "create-terreno-app"/);
    assert.match(
      publishWorkflow,
      /needs: \[check-changes, publish-api, publish-test, publish-create-terreno-app\]/,
      "publish-mcp must wait for create-terreno-app because it depends on it at publish time"
    );
    assert.match(
      publishWorkflow,
      /publish-create-terreno-app:[\s\S]*?working-directory: create-terreno-app/
    );
    assert.match(
      publishWorkflow,
      /publish-mcp:[\s\S]*?key\.startsWith\('@terreno\/'\) \|\| key === 'create-terreno-app'/
    );
    assert.match(
      publishWorkflow,
      /update-version-on-master:[\s\S]*?needs: \[[^\]]*publish-create-terreno-app/
    );
    assert.match(
      publishWorkflow,
      /update-version-on-master:[\s\S]*?needs\.publish-create-terreno-app\.result == 'success'/
    );
    assert.match(publishWorkflow, /notify:[\s\S]*?needs: \[[^\]]*publish-create-terreno-app/);
  });

  it("covers license, changelog, and dogfood contracts", () => {
    assert.include([...PUBLISHED_PACKAGES], "create-terreno-app");
    assert.include([...PUBLISHED_PACKAGES], "announcements");
    // The lockstep list is generated by scripts/package-list (bun run packages:sync).
    assert.match(
      changelog,
      /versioned in lockstep[\s\S]*?<!-- terreno:lockstep-names:start -->[^<]*`create-terreno-app`[^<]*<!-- terreno:lockstep-names:end -->/
    );
    assert.match(changelog, /create-terreno-app/);
    assert.match(publishWorkflow, /publish-announcements:/);
    assert.match(publishWorkflow, /needs\.publish-announcements\.result/);
    assert.match(dogfoodSkill, /### Phase 2 — Scaffold[\s\S]*bunx create-terreno-app/);
    assert.notMatch(dogfoodSkill, /file dump as fallback/);
  });
  it("lists every public workspace package in PUBLISHED_PACKAGES", () => {
    assert.deepEqual([...PUBLISHED_PACKAGES].sort(), publicWorkspacePackages());
  });

  it("ships a LICENSE in every published package", () => {
    for (const workspace of publicWorkspacePackages()) {
      assert.isTrue(existsSync(join(repoRoot, workspace, "LICENSE")), `${workspace}/LICENSE`);
    }
  });

  it("publishes the CLI at the lockstep version with a README", () => {
    const manifest = (dir: string) =>
      JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8")) as {
        files?: string[];
        version: string;
      };
    assert.equal(manifest("cli").version, manifest("api").version);
    assert.include(manifest("cli").files ?? [], "README.md");
    assert.isTrue(existsSync(join(repoRoot, "cli/README.md")));
  });

  it("resolves create-terreno-app in the GitHub fallback publish-cli job", () => {
    assert.match(
      publishWorkflow,
      /publish-cli:[\s\S]*?key\.startsWith\('@terreno\/'\) \|\| key === 'create-terreno-app'/
    );
  });
});
