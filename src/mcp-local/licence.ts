// The only thing the local server asks FERS Cloud for: a solve token.
//
// The engine checks the token itself, offline, against the Ed25519 key compiled
// into the wasm (the engine's solve_token.rs); a missing, bad or
// expired token silently means the Free tier. So this module never blocks a
// solve: no key, a rejected key or no network all fall back to Free, and the
// reason is kept for get_usage and the member-limit error to explain.

import type { Plan } from "~/lib/plan";

export type LicenceState =
  | "no_key"
  | "unchecked"
  | "ok"
  | "rejected"
  | "offline";

export interface LicenceStatus {
  api_key: "set" | "not set";
  state: LicenceState;
  tier: Plan;
  token_expires_at: string | null;
  detail?: string;
}

/** Refresh this long before the token's own expiry (30 min tokens). */
const REFRESH_MARGIN_MS = 2 * 60 * 1000;

export interface LicenceOptions {
  apiKey: string | null;
  /** e.g. https://ferscloud.com — the same FERS_CLOUD_URL the Python SDK reads. */
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface Licence {
  /** A token for calculate_from_json_with_token, or null for the Free tier. */
  getToken(): Promise<string | null>;
  status(): LicenceStatus;
}

export function makeLicence(opts: LicenceOptions): Licence {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const baseUrl = opts.baseUrl.replace(/\/$/, "");

  let token: {
    value: string;
    expiresAt: number;
    tier: Plan;
  } | null = null;
  let state: LicenceState = opts.apiKey ? "unchecked" : "no_key";
  let detail: string | undefined;

  const live = () => token !== null && token.expiresAt > now();

  async function getToken(): Promise<string | null> {
    if (!opts.apiKey) return null;
    if (token && token.expiresAt - REFRESH_MARGIN_MS > now()) {
      return token.value;
    }
    try {
      const res = await fetchImpl(`${baseUrl}/api/solver/token`, {
        method: "POST",
        headers: { "X-API-Key": opts.apiKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        token = null;
        state = "rejected";
        detail =
          "FERS Cloud did not accept this API key. Create one at https://ferscloud.com (Profile, API Keys).";
        return null;
      }
      if (!res.ok) {
        state = "offline";
        detail = `FERS Cloud answered HTTP ${res.status} to the licence request.`;
        return live() ? token!.value : null;
      }
      const body = (await res.json()) as {
        token?: string;
        expiresAt?: string;
        tier?: string;
        plan?: string;
      };
      const expiresAt = Date.parse(body.expiresAt ?? "");
      if (!body.token || !Number.isFinite(expiresAt)) {
        state = "offline";
        detail = "FERS Cloud sent a licence response this server cannot read.";
        return live() ? token!.value : null;
      }
      token = {
        value: body.token,
        expiresAt,
        // `plan` arrived with Enterprise; FERS Cloud sends it beside tier
        // "premium".
        tier:
          body.tier !== "premium"
            ? "free"
            : body.plan === "enterprise"
              ? "enterprise"
              : "premium",
      };
      state = "ok";
      detail = undefined;
      return token.value;
    } catch (err) {
      state = "offline";
      detail = `Could not reach ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`;
      // A token minted before the network dropped is still good until it expires.
      return live() ? token!.value : null;
    }
  }

  function status(): LicenceStatus {
    return {
      api_key: opts.apiKey ? "set" : "not set",
      state,
      tier: live() ? token!.tier : "free",
      token_expires_at: live()
        ? new Date(token!.expiresAt).toISOString()
        : null,
      ...(detail ? { detail } : {}),
    };
  }

  return { getToken, status };
}
