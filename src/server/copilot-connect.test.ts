import { beforeEach, describe, expect, it } from "vitest";
import {
  createConnectCode,
  isLoopbackRedirect,
  parseConnectRequest,
  pkceChallenge,
  redeemConnectCode,
  resetConnectCodes,
} from "./copilot-connect";

const VERIFIER = "v".repeat(43);
const REDIRECT = "http://127.0.0.1:4810/abc/callback";
const request = { redirectUri: REDIRECT, state: "state-value-123456", codeChallenge: pkceChallenge(VERIFIER) };

beforeEach(() => resetConnectCodes());

describe("copilot connect", () => {
  it("accepts only an explicit-port loopback redirect", () => {
    expect(isLoopbackRedirect(REDIRECT)).toBe(true);
    expect(isLoopbackRedirect("http://[::1]:4810/cb")).toBe(true);
    for (const bad of [
      "http://localhost:4810/cb",
      "http://127.0.0.1/cb",
      "https://127.0.0.1:4810/cb",
      "http://evil.example:4810/cb",
      "http://user@127.0.0.1:4810/cb",
      "http://127.0.0.1:4810/cb?x=1",
      "http://127.0.0.1:4810/cb#x",
      "http://127.0.0.1:4810/a/../cb",
    ]) expect(isLoopbackRedirect(bad), bad).toBe(false);
  });

  it("requires S256, a state, and a well-formed challenge", () => {
    const params = { redirect_uri: REDIRECT, state: request.state, code_challenge: request.codeChallenge, code_challenge_method: "S256" };
    expect(parseConnectRequest(params)).toEqual(request);
    expect(parseConnectRequest({ ...params, code_challenge_method: "plain" })).toBeNull();
    expect(parseConnectRequest({ ...params, state: "short" })).toBeNull();
    expect(parseConnectRequest({ ...params, code_challenge: "x" })).toBeNull();
    expect(parseConnectRequest({ ...params, redirect_uri: "https://evil.example/cb" })).toBeNull();
  });

  it("redeems a code once, only with its verifier and redirect, before it expires", () => {
    const code = createConnectCode("user-1", request, "comment");
    expect(redeemConnectCode(code, REDIRECT, VERIFIER)).toEqual({ ok: true, userId: "user-1", scope: "comment" });
    expect(redeemConnectCode(code, REDIRECT, VERIFIER)).toEqual({ ok: false, reason: "used" });

    const wrongVerifier = createConnectCode("user-1", request, "full");
    expect(redeemConnectCode(wrongVerifier, REDIRECT, "w".repeat(43))).toEqual({ ok: false, reason: "mismatch" });
    // A wrong guess spends the code.
    expect(redeemConnectCode(wrongVerifier, REDIRECT, VERIFIER)).toEqual({ ok: false, reason: "used" });

    const wrongRedirect = createConnectCode("user-1", request, "full");
    expect(redeemConnectCode(wrongRedirect, "http://127.0.0.1:9999/abc/callback", VERIFIER).ok).toBe(false);

    const now = Date.now();
    const expiring = createConnectCode("user-1", request, "full", now, 1_000);
    expect(redeemConnectCode(expiring, REDIRECT, VERIFIER, now + 999).ok).toBe(true);
    const expired = createConnectCode("user-1", request, "full", now, 1_000);
    expect(redeemConnectCode(expired, REDIRECT, VERIFIER, now + 1_000).ok).toBe(false);

    expect(redeemConnectCode("made-up", REDIRECT, VERIFIER)).toEqual({ ok: false, reason: "unknown" });
  });
});
