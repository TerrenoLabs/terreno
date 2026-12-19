import crypto from "node:crypto";

export const CODE_TTL_MINUTES = 10;
export const SESSION_TTL_MINUTES = 30;

export const sha256 = (value: string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

export const newSecret = (): string => crypto.randomBytes(32).toString("base64url");

export const newCode = (): string => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");

export const digestCode = ({code, secret}: {code: string; secret: string}): string =>
  crypto.createHmac("sha256", secret).update(code).digest("hex");

export const digestsMatch = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
