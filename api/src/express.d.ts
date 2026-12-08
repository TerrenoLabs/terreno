declare namespace Express {
  export interface Request {
    authTokenPayload?: {
      sid?: string;
      sessionId?: string;
      [key: string]: unknown;
    };
    jobId?: string;
    /** Hook context fields; set on the context hooks receive, absent on a bare Express request. */
    log?: import("./logger").ScopedLogger;
    raw?: import("express").Request;
    request?: unknown;
    transport?: "direct" | "mcp" | "rest" | "sync";
    rawBody?: Buffer;
    requestId?: string;
    sessionId?: string;
    user?: {
      _id: string | ObjectId;
      id: string;
      admin: boolean;
      disabled?: boolean;
      type?: string;
      testUser?: boolean;
      email?: string;
      [key: string]: unknown;
    };
    organization?: unknown;
    membership?: unknown;
  }
}
