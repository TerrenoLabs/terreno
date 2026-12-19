import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";

/** Published npm packages — keep in sync with `.github/workflows/publish-on-tag.yml`. */
export const PUBLISHED_PACKAGES = [
  "api",
  "test",
  "ui",
  "admin-backend",
  "admin-frontend",
  "admin-spa",
  "ai",
  "announcements",
  "api-health",
  "blocks",
  "comms",
  "create-terreno-app",
  "feature-flags",
  "jobs",
  "mcp-gateway",
  "mcp-server",
  "syncdb",
  "cli",
] as const;

export type PublishedPackage = (typeof PUBLISHED_PACKAGES)[number];

interface PackageJson {
  files?: string[];
  license?: string;
}

export interface LicenseCheckFailure {
  packageDir: PublishedPackage;
  message: string;
}

const readPackageJson = (repoRoot: string, packageDir: PublishedPackage): PackageJson => {
  const packageJsonPath = join(repoRoot, packageDir, "package.json");
  return JSON.parse(readFileSync(packageJsonPath, "utf8")) as PackageJson;
};

const readRootLicense = (repoRoot: string): string | undefined => {
  const rootPackageJsonPath = join(repoRoot, "package.json");
  if (!existsSync(rootPackageJsonPath)) {
    return undefined;
  }

  const rootPackageJson = JSON.parse(readFileSync(rootPackageJsonPath, "utf8")) as PackageJson;
  return rootPackageJson.license;
};

/** Text a LICENSE file contains when it is the full text of the SPDX license. */
const LICENSE_TEXT_MARKERS: Record<string, string> = {
  "Apache-2.0": "Apache License",
};

/**
 * A package may declare a license other than the root's (for example a package published
 * as Apache-2.0) when its own LICENSE file is that license's text.
 */
const declaresOwnLicense = ({
  licensePath,
  packageJson,
}: {
  licensePath: string;
  packageJson: PackageJson;
}): boolean => {
  const marker = packageJson.license ? LICENSE_TEXT_MARKERS[packageJson.license] : undefined;
  if (!marker || !existsSync(licensePath)) {
    return false;
  }
  return readFileSync(licensePath, "utf8").includes(marker);
};

export const checkLicenseCoverage = ({
  repoRoot,
  publishedPackages = PUBLISHED_PACKAGES,
}: {
  repoRoot: string;
  publishedPackages?: readonly PublishedPackage[];
}): LicenseCheckFailure[] => {
  const failures: LicenseCheckFailure[] = [];
  const rootLicense = readRootLicense(repoRoot);

  if (!rootLicense) {
    failures.push({
      message: "root package.json is missing a license field",
      packageDir: "api",
    });
    return failures;
  }

  for (const packageDir of publishedPackages) {
    const licensePath = join(repoRoot, packageDir, "LICENSE");

    if (!existsSync(licensePath)) {
      failures.push({
        message: "missing LICENSE file",
        packageDir,
      });
    }

    const packageJson = readPackageJson(repoRoot, packageDir);

    if (packageJson.license !== rootLicense && !declaresOwnLicense({licensePath, packageJson})) {
      failures.push({
        message: `package.json license "${packageJson.license ?? "(missing)"}" does not match root license "${rootLicense}"`,
        packageDir,
      });
    }

    if (packageJson.files && !packageJson.files.includes("LICENSE")) {
      failures.push({
        message: 'package.json files array does not include "LICENSE"',
        packageDir,
      });
    }
  }

  return failures;
};
