import { z } from "zod";
import { handler, json, readJson, HttpError } from "@/server/http";
import { AgentMentionConflictError, issueCanvasAgentToken } from "@/server/tokens";
import { CONNECT_TOKEN_DAYS, CONNECT_TOKEN_NAME, isCanvasAgentName, redeemConnectCode } from "@/server/copilot-connect";
import { noStore } from "@/app/api/tokens/no-store";

const schema = z.object({
  code: z.string().max(128),
  code_verifier: z.string().max(256),
  redirect_uri: z.string().max(512),
});

/** Two sign-ins finishing at the same moment both try to take the name; the loser retries once. */
const MAX_ATTEMPTS = 2;

/**
 * Trade a one-time code from the consent page, plus the PKCE verifier only the extension knows, for a one-day API
 * token. The person has one Copilot app agent (#2650): this sign-in takes over its name and @-mention, and the
 * previous key is revoked, so the canvas that held it asks to sign in again. Settings lists the key for revoking.
 */
export const POST = noStore(handler(async (req: Request) => {
  const body = await readJson(req, (d) => schema.parse(d));
  const redeemed = redeemConnectCode(body.code, body.redirect_uri, body.code_verifier);
  if (!redeemed.ok) throw new HttpError(400, "invalid_grant", { reason: redeemed.reason });
  for (let attempt = 1; ; attempt++) {
    try {
      const created = await issueCanvasAgentToken(redeemed.userId, CONNECT_TOKEN_NAME, isCanvasAgentName, { scope: redeemed.scope, expiresInDays: CONNECT_TOKEN_DAYS });
      return json({ token: created.token, name: created.name, scope: created.scope, expiresAt: created.expiresAt?.toISOString() ?? null }, { status: 201 });
    } catch (error) {
      if (!(error instanceof AgentMentionConflictError)) throw error;
      // A key with a look-alike name (say "Copilot-app") holds the @-mention; leave it alone and say what to rename.
      if (attempt >= MAX_ATTEMPTS) throw new HttpError(409, "Another key uses the @-mention copilot-app; rename it under Settings -> Agents & API access and sign in again");
    }
  }
}));

export const dynamic = "force-dynamic";