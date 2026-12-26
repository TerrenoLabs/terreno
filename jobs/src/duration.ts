import {APIError} from "@terreno/api";

/** Milliseconds as a number, or a string such as `"250ms"`, `"10s"`, `"5m"`, `"2h"`, `"1d"`. */
export type Duration = number | `${number}${"ms" | "s" | "m" | "h" | "d"}`;

const DURATION_PATTERN = /^(\d+)(ms|s|m|h|d)$/;

const UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  ms: 1,
  s: 1_000,
};

export const parseDuration = (duration: Duration): number => {
  if (typeof duration === "number") {
    if (!Number.isFinite(duration) || duration < 0) {
      throw new APIError({status: 400, title: "Invalid duration"});
    }
    return duration;
  }

  const match = typeof duration === "string" ? DURATION_PATTERN.exec(duration) : null;
  if (!match) {
    throw new APIError({status: 400, title: "Invalid duration"});
  }

  return Number(match[1]) * UNIT_MS[match[2]];
};
