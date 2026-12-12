import {DateTime} from "luxon";
import {APIError, isAPIError} from "../errors";
import {logger} from "../logger";
import {createRateLimitStore} from "../rateLimit/createStore";
import {classifyRateLimitPolicy, rateLimitKey, shouldSkipRateLimit} from "../rateLimit/policies";
import type {RateLimitOptions} from "../rateLimit/types";
import {DEFAULT_API_MAX, DEFAULT_AUTH_MAX, DEFAULT_WINDOW_MS} from "../rateLimit/types";
import type {RegisteredUser} from "../types/register";

/** The callback form of Express's `cors` origin option. */
type CorsOriginCallback = (
  origin: string | undefined,
  done: (
    error: Error | null,
    allow?: boolean | string | RegExp | (boolean | string | RegExp)[]
  ) => void
) => void;

type CorsOriginValue = boolean | string | RegExp | CorsOriginCallback;

export interface FetchStackOptions {
  /** Largest request body, as bytes or a size such as `"1mb"`. Defaults to 50mb like Express. */
  bodyLimit?: number | string;
  /** Origins allowed by CORS. Defaults to `*`, as `TerrenoApp` does. */
  corsOrigin?: CorsOriginValue | CorsOriginValue[];
  /** Rate limiting is on unless `false`. */
  rateLimit?: RateLimitOptions | false;
}

/** What a stage sees of the request in flight. Stages may replace `request` or add `headers`. */
export interface StackContext {
  /** Headers added to whatever response the request ends with, errors included. */
  headers: Headers;
  /** The connection's socket address from the runtime, when it gave one. */
  peerIp?: string;
  request: Request;
  requestId: string;
  /** The caller, resolved at most once per request. Rejects when the credentials are bad. */
  resolveUser: () => Promise<RegisteredUser | undefined>;
}

export type StackStage = (ctx: StackContext, next: () => Promise<Response>) => Promise<Response>;

const DEFAULT_BODY_LIMIT_BYTES = 50 * 1024 * 1024;
const BODYLESS_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SIZE_UNITS: Record<string, number> = {b: 1, gb: 1024 ** 3, kb: 1024, mb: 1024 ** 2};

const parseBodyLimit = (limit: number | string | undefined): number => {
  if (limit === undefined) {
    return DEFAULT_BODY_LIMIT_BYTES;
  }
  if (typeof limit === "number") {
    return limit;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(limit.trim());
  if (!match) {
    throw new APIError({
      detail: `Invalid bodyLimit: ${limit}`,
      status: 500,
      title: "Invalid bodyLimit",
    });
  }
  return Math.floor(Number(match[1]) * SIZE_UNITS[(match[2] ?? "b").toLowerCase()]);
};

const tooLarge = (): APIError => {
  return new APIError({code: "payload-too-large", status: 413, title: "Request body too large"});
};

const matchesStatic = (origin: string, allowed: boolean | string | RegExp): boolean => {
  if (typeof allowed === "boolean") {
    return allowed;
  }
  if (typeof allowed === "string") {
    return allowed === "*" || allowed === origin;
  }
  return allowed.test(origin);
};

const isOriginAllowed = async (origin: string, allowed: CorsOriginValue): Promise<boolean> => {
  if (typeof allowed !== "function") {
    return matchesStatic(origin, allowed);
  }
  // The `cors` package's callback contract: `done(error, allow)`, where `allow` may itself be a
  // list of origins, a pattern, or a boolean.
  const answer = await new Promise<Parameters<Parameters<CorsOriginCallback>[1]>[1]>(
    (resolve, reject) => {
      allowed(origin, (error, allow) => (error ? reject(error) : resolve(allow)));
    }
  );
  const list = Array.isArray(answer) ? answer : [answer];
  return list.some((entry) => entry !== undefined && matchesStatic(origin, entry));
};

/** The `Access-Control-Allow-Origin` value for a request origin, or undefined when not allowed. */
const resolveAllowedOrigin = async ({
  allowed,
  origin,
}: {
  allowed: CorsOriginValue | CorsOriginValue[];
  origin: string | null;
}): Promise<string | undefined> => {
  const list = Array.isArray(allowed) ? allowed : [allowed];
  if (list.includes("*")) {
    return "*";
  }
  if (!origin) {
    return undefined;
  }
  for (const entry of list) {
    if (await isOriginAllowed(origin, entry)) {
      return origin;
    }
  }
  return undefined;
};

const corsStage = (allowed: CorsOriginValue | CorsOriginValue[]): StackStage => {
  return async (ctx, next) => {
    const origin = ctx.request.headers.get("origin");
    const allowOrigin = await resolveAllowedOrigin({allowed, origin});
    if (allowOrigin) {
      ctx.headers.set("access-control-allow-origin", allowOrigin);
      ctx.headers.set("access-control-allow-credentials", "true");
      if (allowOrigin !== "*") {
        ctx.headers.append("vary", "Origin");
      }
    }
    if (
      ctx.request.method !== "OPTIONS" ||
      !ctx.request.headers.has("access-control-request-method")
    ) {
      return next();
    }
    if (allowOrigin) {
      ctx.headers.set("access-control-allow-methods", "GET,HEAD,PUT,PATCH,POST,DELETE");
      const requestedHeaders = ctx.request.headers.get("access-control-request-headers");
      if (requestedHeaders) {
        ctx.headers.set("access-control-allow-headers", requestedHeaders);
        ctx.headers.append("vary", "Access-Control-Request-Headers");
      }
    }
    return new Response(null, {status: 204});
  };
};

const readLimitedBody = async ({
  limit,
  request,
}: {
  limit: number;
  request: Request;
}): Promise<Uint8Array> => {
  const reader = request.body?.getReader();
  if (!reader) {
    return new Uint8Array();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const bodyLimitStage = (limit: number): StackStage => {
  return async (ctx, next) => {
    const {request} = ctx;
    if (BODYLESS_METHODS.has(request.method) || !request.body) {
      return next();
    }
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) {
      throw tooLarge();
    }
    if (request.headers.has("content-length")) {
      return next();
    }
    // Without a length the only way to enforce the limit is to count the bytes as they arrive.
    const bytes = await readLimitedBody({limit, request});
    ctx.request = new Request(request, {
      body: bytes as unknown as ConstructorParameters<typeof Response>[0],
    });
    return next();
  };
};

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** An address as a number (IPv4 mapped IPv6 included), or undefined when it is not an IP. */
const parseIp = (value: string): {bits: number; value: bigint} | undefined => {
  const text = value.trim().replace(/^::ffff:(?=\d+\.)/i, "");
  const v4 = IPV4.exec(text);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    if (parts.some((part) => part > 255)) {
      return undefined;
    }
    return {bits: 32, value: parts.reduce((acc, part) => (acc << 8n) + BigInt(part), 0n)};
  }
  if (!text.includes(":")) {
    return undefined;
  }
  const [head, tail = ""] = text.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0 || (!text.includes("::") && missing !== 0)) {
    return undefined;
  }
  const groups = [
    ...headParts,
    ...Array(text.includes("::") ? missing : 0).fill("0"),
    ...tailParts,
  ];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) {
    return undefined;
  }
  return {bits: 128, value: groups.reduce((acc, group) => (acc << 16n) + BigInt(`0x${group}`), 0n)};
};

const NAMED_SUBNETS: Record<string, string[]> = {
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  loopback: ["127.0.0.1/8", "::1/128"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

const inSubnet = ({address, subnet}: {address: string; subnet: string}): boolean => {
  const [base, prefixText] = subnet.split("/");
  const target = parseIp(address);
  const network = parseIp(base);
  if (!target || !network || target.bits !== network.bits) {
    return false;
  }
  const prefix = prefixText === undefined ? network.bits : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > network.bits) {
    return false;
  }
  const shift = BigInt(network.bits - prefix);
  return target.value >> shift === network.value >> shift;
};

const isTrustedHop = ({address, subnets}: {address: string; subnets: string[]}): boolean => {
  return subnets
    .flatMap((entry) => NAMED_SUBNETS[entry] ?? [entry])
    .some((subnet) => inSubnet({address, subnet}));
};

/**
 * The client address under Express's `trust proxy` rule, given the socket address `peer`.
 * `true` trusts every hop and takes the leftmost entry. A number trusts that many proxy hops, so
 * the address is the entry that many places from the right (a client cannot forge entries to
 * the right of its own). A subnet string or list trusts a hop only when it is in those subnets:
 * the chain is walked from the socket address inwards and stops at the first untrusted hop, so a
 * header sent by an untrusted peer is ignored. Without a trusted setting the header is ignored.
 */
export const forwardedIp = ({
  peer,
  request,
  trustProxy,
}: {
  peer?: string;
  request: Request;
  trustProxy: RateLimitOptions["trustProxy"];
}): string | undefined => {
  const entries = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (
    entries.length === 0 ||
    trustProxy === false ||
    trustProxy === undefined ||
    trustProxy === 0
  ) {
    return undefined;
  }
  if (trustProxy === true) {
    return entries[0];
  }
  if (typeof trustProxy === "number") {
    return entries[Math.max(0, entries.length - trustProxy)];
  }
  if (!peer) {
    return undefined;
  }
  const subnets = typeof trustProxy === "string" ? trustProxy.split(",") : trustProxy;
  const trimmed = subnets.map((subnet) => subnet.trim());
  const chain = [peer, ...entries.slice().reverse()];
  for (const address of chain) {
    if (!isTrustedHop({address, subnets: trimmed})) {
      return address;
    }
  }
  return chain[chain.length - 1];
};

/** The slice of an Express request the rate limit policies read. */
const toPolicyRequest = ({
  ip,
  request,
  user,
}: {
  ip: string | undefined;
  request: Request;
  user: RegisteredUser | undefined;
}): never => {
  const url = new URL(request.url);
  return {
    ip,
    method: request.method,
    originalUrl: `${url.pathname}${url.search}`,
    path: url.pathname,
    url: `${url.pathname}${url.search}`,
    user,
  } as never;
};

let warnedNoClientAddress = false;

const warnNoClientAddress = (): void => {
  if (warnedNoClientAddress) {
    return;
  }
  warnedNoClientAddress = true;
  logger.warn(
    "[fetch] No client address for rate limiting. Pass the runtime's server as the second argument to app.fetch (Bun.serve does) or send a trusted X-Forwarded-For."
  );
};

const rateLimitStage = (options: RateLimitOptions): StackStage => {
  const windowMs = options.limits?.windowMs ?? DEFAULT_WINDOW_MS;
  const authMax = options.limits?.authMax ?? DEFAULT_AUTH_MAX;
  const apiMax = options.limits?.apiMax ?? DEFAULT_API_MAX;
  const store = createRateLimitStore(options);
  const now = options.now ?? ((): number => DateTime.now().toMillis());
  return async (ctx, next) => {
    const probe = toPolicyRequest({ip: undefined, request: ctx.request, user: undefined});
    if (shouldSkipRateLimit(probe, options.skip)) {
      return next();
    }
    const policy = classifyRateLimitPolicy(probe, options.betterAuthBasePath);
    let user: RegisteredUser | undefined;
    if (policy !== "auth") {
      // A request with bad credentials is limited by address; the route answers it with a 401.
      user = await ctx.resolveUser().catch(() => undefined);
    }
    const ip =
      forwardedIp({peer: ctx.peerIp, request: ctx.request, trustProxy: options.trustProxy}) ??
      ctx.peerIp;
    if (!ip && !user) {
      // Without an address every anonymous caller would share one bucket, and 20 login attempts
      // from anyone would lock everyone out. Report it and leave those callers unlimited.
      warnNoClientAddress();
      return next();
    }
    const policyRequest = toPolicyRequest({ip, request: ctx.request, user});
    const max = policy === "auth" ? authMax : apiMax;
    const at = now();
    const result = await store.consume({
      key: `${policy}:${rateLimitKey(policyRequest, policy)}`,
      max,
      now: at,
      windowMs,
    });
    if (result.allowed) {
      return next();
    }
    const retryAfter = Math.max(1, Math.ceil((result.resetAt - at) / 1000));
    ctx.headers.set("retry-after", String(retryAfter));
    ctx.headers.set(
      "ratelimit",
      `limit=${max}, remaining=${result.remaining}, reset=${retryAfter}`
    );
    ctx.headers.set("ratelimit-policy", `${max};w=${Math.max(1, Math.ceil(windowMs / 1000))}`);
    throw new APIError({code: "rate-limit-exceeded", status: 429, title: "Too many requests"});
  };
};

const loggingStage = (): StackStage => {
  return async (ctx, next) => {
    const start = DateTime.now().toMillis();
    const {method, url} = ctx.request;
    const path = new URL(url).pathname;
    const log = (status: number): void => {
      logger.info(
        `[fetch] ${method} ${path} ${status} ${DateTime.now().toMillis() - start}ms requestId=${ctx.requestId}`
      );
    };
    try {
      const response = await next();
      log(response.status);
      return response;
    } catch (error) {
      log(isAPIError(error) ? error.status : 500);
      throw error;
    }
  };
};

/** Doctor-readable problems with a stack configuration, as stable codes. */
export const fetchStackWarnings = (options: FetchStackOptions): string[] => {
  if (options.rateLimit === false) {
    return [];
  }
  const kind = options.rateLimit?.store ?? "memory";
  // A memory store counts per process, so every instance of a scaled-out server has its own bucket.
  return kind === "memory" ? ["rate-limit-store-per-instance"] : [];
};

/**
 * The app middleware a request passes through before route matching: request logging, CORS (and
 * its preflight), the body size limit, then rate limiting. Build it once per server so the rate limit store
 * is shared by every request.
 */
export const createStack = (options: FetchStackOptions): StackStage[] => {
  const stages: StackStage[] = [loggingStage(), corsStage(options.corsOrigin ?? "*")];
  stages.push(bodyLimitStage(parseBodyLimit(options.bodyLimit)));
  if (options.rateLimit !== false) {
    stages.push(rateLimitStage(options.rateLimit ?? {}));
  }
  return stages;
};

/** Runs `stages` in order around `final`, each deciding whether to call `next`. */
export const runStack = ({
  ctx,
  final,
  stages,
}: {
  ctx: StackContext;
  final: () => Promise<Response>;
  stages: StackStage[];
}): Promise<Response> => {
  const dispatch = (index: number): Promise<Response> => {
    const stage = stages[index];
    if (!stage) {
      return final();
    }
    return stage(ctx, () => dispatch(index + 1));
  };
  return dispatch(0);
};
