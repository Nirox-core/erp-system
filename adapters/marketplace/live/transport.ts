/**
 * Live HTTP transport boundary. Request builders produce `LiveRequest` objects (pure, unit
 * tested); a transport signs and sends them. Credentials travel only in `LiveAuth`, never in
 * the request object, so a logged request cannot leak a secret.
 *
 * Phase 4 ships no network transport: `DISABLED_TRANSPORT` fails closed with
 * `live_not_enabled`, so a live connection can never silently fall back to the simulator.
 */
export type LiveRequest = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  body: unknown;
};

export type LiveResponse = { status: number; body: unknown };

/** Decrypted credential map for exactly one connection. */
export type LiveAuth = Readonly<Record<string, string>>;

export interface LiveTransport {
  send(request: LiveRequest, auth: LiveAuth): Promise<LiveResponse>;
}

export class LiveNotEnabledError extends Error {
  constructor() {
    super("Live marketplace calls are not enabled on this deployment");
    this.name = "LiveNotEnabledError";
  }
}

export const DISABLED_TRANSPORT: LiveTransport = {
  async send(): Promise<LiveResponse> {
    throw new LiveNotEnabledError();
  },
};
