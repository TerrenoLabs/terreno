interface ParsedAppVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Parses `MAJOR.MINOR.PATCH[-prerelease][+build]` (a leading `v` is allowed). */
export const parseAppVersion = (raw: unknown): ParsedAppVersion | undefined => {
  if (typeof raw !== "string") {
    return undefined;
  }
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
};

export const isValidAppVersion = (raw: unknown): boolean => parseAppVersion(raw) !== undefined;

const compareIdentifiers = (left: string, right: string): number => {
  const leftIsNumber = /^\d+$/.test(left);
  const rightIsNumber = /^\d+$/.test(right);
  if (leftIsNumber && rightIsNumber) {
    return Number(left) - Number(right);
  }
  if (leftIsNumber) {
    return -1;
  }
  if (rightIsNumber) {
    return 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const comparePrerelease = (left: string[], right: string[]): number => {
  // A release outranks any prerelease of the same core version (1.2.0 > 1.2.0-beta.1).
  if (left.length === 0 || right.length === 0) {
    return right.length - left.length;
  }
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) {
      return -1;
    }
    if (rightPart === undefined) {
      return 1;
    }
    const compared = compareIdentifiers(leftPart, rightPart);
    if (compared !== 0) {
      return compared;
    }
  }
  return 0;
};

/** Semver precedence: negative when left < right, 0 when equal, positive when left > right. */
export const compareAppVersions = (left: ParsedAppVersion, right: ParsedAppVersion): number => {
  if (left.major !== right.major) {
    return left.major - right.major;
  }
  if (left.minor !== right.minor) {
    return left.minor - right.minor;
  }
  if (left.patch !== right.patch) {
    return left.patch - right.patch;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
};

/** Reads the `appVersion` query param; returns the trimmed string only when it is valid semver. */
export const parseQueryAppVersion = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return isValidAppVersion(trimmed) ? trimmed : undefined;
};

/**
 * Release notes tied to a semver stay hidden until the client runs that version or later.
 * A client that reports no valid `appVersion` predates the gate, so gated notes stay hidden.
 */
export const passesMinAppVersion = ({
  announcement,
  appVersion,
}: {
  announcement: {minAppVersion?: string | null};
  appVersion?: string;
}): boolean => {
  const minimum = parseAppVersion(announcement.minAppVersion ?? undefined);
  if (!minimum) {
    return true;
  }
  const client = parseAppVersion(appVersion);
  if (!client) {
    return false;
  }
  return compareAppVersions(client, minimum) >= 0;
};
