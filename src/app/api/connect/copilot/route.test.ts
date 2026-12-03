import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.PGLITE_DATA_DIR = "memory://";
process.env.AUTH_SECRET = "connect-test-secret-connect-test-secret";
delete process.env.DATABASE_URL;
delete process.env.RATE_LIMIT;

let requestHeaders = new Headers();
let authSession: { user: { id: string; login: string; name: string; image: string | null } } | null = null;
vi.mock("@/auth", () => ({ auth: async () => authSession }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const { getDb, schema } = await import("@/server/db");
const { CanvasAgentRenameError, createApiToken, listApiTokens, resolveApiToken, setCollaboratorsMayAsk, updateApiToken } = await import("@/server/tokens");
const { eq } = await import("drizzle-orm");
const { apiLimiter } = await import("@/server/rate-limit");
const { pkceChallenge, resetConnectCodes } = await import("@/server/copilot-connect");
const { POST: AUTHORIZE } = await import("./authorize/route");
const { POST: TOKEN } = await import("./token/route");

const BASE = "http://localhost:3000";
const REDIRECT = "http://127.0.0.1:4810/setup-path/callback";
const VERIFIER = "a".repeat(43);
const STATE = "state-value-123456";

let user: { id: string; login: string };

function authorize(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  requestHeaders = new Headers(headers);
  return AUTHORIZE(new Request(`${BASE}/api/connect/copilot/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: BASE, ...headers },
    body: JSON.stringify({
      redirect_uri: REDIRECT,
      state: STATE,
      code_challenge: pkceChallenge(VERIFIER),
      code_challenge_method: "S256",
      ...body,
    }),
  }));
}

function exchange(code: string, verifier = VERIFIER, redirectUri = REDIRECT) {
  requestHeaders = new Headers();
  return TOKEN(new Request(`${BASE}/api/connect/copilot/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirectUri }),
  }));
}

async function codeFor(scope?: string) {
  const response = await authorize({ decision: "allow", ...(scope ? { scope } : {}) });
  expect(response.status).toBe(200);
  const redirect = new URL(((await response.json()) as { redirect: string }).redirect);
  expect(`${redirect.origin}${redirect.pathname}`).toBe("http://127.0.0.1:4810/setup-path/callback");
  expect(redirect.searchParams.get("state")).toBe(STATE);
  return redirect.searchParams.get("code")!;
}

beforeAll(async () => {
  const db = await getDb();
  const [row] = await db.insert(schema.users).values({ name: "Connect owner", login: "connect-owner", email: "connect-owner@example.com" }).returning();
  user = { id: row.id, login: row.login! };
});

beforeEach(() => {
  authSession = { user: { id: user.id, login: user.login, name: "Connect owner", image: null } };
  resetConnectCodes();
  apiLimiter.reset();
});

describe("Copilot app sign-in", () => {
  it("needs a signed-in browser session to approve", async () => {
    authSession = null;
    expect((await authorize({ decision: "allow" })).status).toBe(401);

    authSession = null;
    const { token } = await createApiToken(user.id, "Some agent");
    expect((await authorize({ decision: "allow" }, { authorization: `Bearer ${token}` })).status).toBe(403);

    authSession = { user: { id: user.id, login: user.login, name: "Connect owner", image: null } };
    expect((await authorize({ decision: "allow" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await authorize({ decision: "allow", redirect_uri: "https://evil.example/cb" })).status).toBe(400);
    expect((await authorize({ decision: "allow", code_challenge_method: "plain" })).status).toBe(400);
  });

  it("sends a cancel back without a code", async () => {
    const response = await authorize({ decision: "deny" });
    const redirect = new URL(((await response.json()) as { redirect: string }).redirect);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
    expect(redirect.searchParams.get("state")).toBe(STATE);
  });

  it("trades a code and its verifier for a one-day key with the chosen access, once", async () => {
    const code = await codeFor("comment");
    expect((await exchange(code, "b".repeat(43))).status).toBe(400);
    expect((await exchange(code)).status).toBe(400);

    const good = await codeFor("comment");
    const before = Date.now();
    const response = await exchange(good);
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = (await response.json()) as { token: string; name: string; scope: string; expiresAt: string };
    expect(body.name).toBe("Copilot app");
    expect(body.scope).toBe("comment");
    const lifetime = new Date(body.expiresAt).getTime() - before;
    expect(lifetime).toBeGreaterThan(23 * 3_600_000);
    expect(lifetime).toBeLessThanOrEqual(24 * 3_600_000 + 60_000);
    const actor = await resolveApiToken(body.token, { recordUse: false });
    expect(actor?.id).toBe(user.id);

    const replay = await exchange(good);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });

    const second = await exchange(await codeFor());
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { name: string; scope: string };
    expect(secondBody.name).toBe("Copilot app");
    expect(secondBody.scope).toBe("full");
  });

  it("keeps one Copilot app agent: a new sign-in takes over its name and revokes the earlier keys", async () => {
    const first = (await (await exchange(await codeFor())).json()) as { token: string };
    const firstActor = await resolveApiToken(first.token, { recordUse: false });
    await setCollaboratorsMayAsk(user.id, firstActor!.tokenId!, true);
    const older = await createApiToken(user.id, "Copilot app 4");
    const unrelated = await createApiToken(user.id, "Copilot CLI");

    const response = await exchange(await codeFor());
    expect(response.status).toBe(201);
    const body = (await response.json()) as { token: string; name: string };
    expect(body.name).toBe("Copilot app");
    expect(await resolveApiToken(body.token, { recordUse: false })).not.toBeNull();
    expect(await resolveApiToken(first.token, { recordUse: false })).toBeNull();
    expect(await resolveApiToken(older.token, { recordUse: false })).toBeNull();
    expect(await resolveApiToken(unrelated.token, { recordUse: false })).not.toBeNull();

    const live = await listApiTokens(user.id);
    expect(live.filter((t) => t.name.startsWith("Copilot app")).map((t) => [t.name, t.collaboratorsMayAsk])).toEqual([["Copilot app", true]]);

    // The canvas key keeps its name, so the next sign-in can find and replace it.
    const current = live.find((t) => t.name === "Copilot app")!;
    await expect(updateApiToken(user.id, current.id, { name: "Work canvas" })).rejects.toBeInstanceOf(CanvasAgentRenameError);
  });

  it("refuses with 409, and revokes nothing, when another key holds the copilot-app @-mention", async () => {
    const before = (await (await exchange(await codeFor())).json()) as { token: string };
    const lookalike = await createApiToken(user.id, "Copilot-app").catch(() => null);
    expect(lookalike).toBeNull();
    const db = await getDb();
    await db.update(schema.apiTokens).set({ name: "Copilot-app" }).where(eq(schema.apiTokens.name, "Copilot app"));

    const response = await exchange(await codeFor());
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toMatch(/rename it/);
    expect(await resolveApiToken(before.token, { recordUse: false })).not.toBeNull();
  });
});
