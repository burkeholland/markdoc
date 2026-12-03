import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { TokenScope } from "@/server/db/schema";

/**
 * Sign-in for the Copilot app canvas (#2646): an OAuth-style native-app flow (RFC 8252 with PKCE, RFC 7636). The
 * extension opens `/connect/copilot` in the person's browser with a loopback `redirect_uri`, a `state` and an S256
 * `code_challenge`. A signed-in person approves it, and Markdoc redirects to the loopback address with a one-time code.
 * The extension then trades the code and its verifier for a short-lived, revocable API token. The code is useless
 * without the verifier, which never leaves the extension. State lives on `globalThis` (see embed-handoff.ts).
 */

export const CONNECT_CODE_TTL_MS = 60_000;
/** The token lasts one day; signing in again issues a fresh one. */
export const CONNECT_TOKEN_DAYS = 1;
export const CONNECT_TOKEN_NAME = "Copilot app";
/** The canvas agent's name, plus the numbered names earlier sign-ins used ("Copilot app 4") before #2650. */
const CANVAS_AGENT_NAME_RE = /^Copilot app(?: \d+)?$/i;

/** True for the Copilot app canvas agent, which people can mention only while a canvas has it present. */
export function isCanvasAgentName(name: string): boolean {
  return CANVAS_AGENT_NAME_RE.test(name.trim());
}
export const CONNECT_SCOPES: readonly TokenScope[] = ["full", "comment", "read"];
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636: 43–128 unreserved characters for the verifier; an S256 challenge is 43 base64url characters. */
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const STATE_RE = /^[A-Za-z0-9._~-]{16,128}$/;

export interface ConnectRequest {
  redirectUri: string;
  state: string;
  codeChallenge: string;
}

/**
 * Only a loopback address on an explicit port may receive a code: the canvas extension listens there, and no other
 * site can. `localhost` is refused because it can resolve elsewhere (RFC 8252 §8.3).
 */
export function isLoopbackRedirect(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "http:"
    && (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
    && url.port !== ""
    && !url.username
    && !url.password
    && !url.search
    && !url.hash
    && url.href === value;
}

/** Validate the request the extension puts on the consent URL; null when any part is missing or malformed. */
export function parseConnectRequest(params: Record<string, string | string[] | undefined>): ConnectRequest | null {
  const one = (key: string) => (typeof params[key] === "string" ? (params[key] as string) : "");
  const redirectUri = one("redirect_uri");
  const state = one("state");
  const codeChallenge = one("code_challenge");
  if (one("code_challenge_method") !== "S256") return null;
  if (!isLoopbackRedirect(redirectUri) || !STATE_RE.test(state) || !CHALLENGE_RE.test(codeChallenge)) return null;
  return { redirectUri, state, codeChallenge };
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

interface ConnectCode {
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: TokenScope;
  expiresAt: number;
}

export type ConnectCodeFailure = "unknown" | "expired" | "used" | "mismatch";
export type RedeemResult = { ok: true; userId: string; scope: TokenScope } | { ok: false; reason: ConnectCodeFailure };

interface Store {
  live: Map<string, ConnectCode>;
  spent: Map<string, number>;
}
const g = globalThis as typeof globalThis & { __markdocConnectCodes?: Store };
const store: Store = (g.__markdocConnectCodes ??= { live: new Map(), spent: new Map() });

function sweep(now: number) {
  for (const [code, entry] of store.live) if (entry.expiresAt <= now) store.live.delete(code);
  for (const [code, expiresAt] of store.spent) if (expiresAt <= now) store.spent.delete(code);
}

export function createConnectCode(userId: string, request: ConnectRequest, scope: TokenScope, now = Date.now(), ttlMs = CONNECT_CODE_TTL_MS): string {
  sweep(now);
  const code = randomBytes(32).toString("base64url");
  store.live.set(code, { userId, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge, scope, expiresAt: now + ttlMs });
  return code;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Spend a code. Any presentation, right or wrong, uses it up, so a stolen code cannot be retried against the verifier.
 */
export function redeemConnectCode(code: string, redirectUri: string, verifier: string, now = Date.now()): RedeemResult {
  sweep(now);
  if (!CODE_RE.test(code)) return { ok: false, reason: "unknown" };
  const entry = store.live.get(code);
  if (!entry) return { ok: false, reason: store.spent.has(code) ? "used" : "unknown" };
  store.live.delete(code);
  store.spent.set(code, entry.expiresAt);
  if (entry.expiresAt <= now) return { ok: false, reason: "expired" };
  if (!VERIFIER_RE.test(verifier) || entry.redirectUri !== redirectUri || !sameText(pkceChallenge(verifier), entry.codeChallenge)) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true, userId: entry.userId, scope: entry.scope };
}

/** Tests only. */
export function resetConnectCodes() {
  store.live.clear();
  store.spent.clear();
}
