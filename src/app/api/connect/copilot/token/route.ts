import { z } from "zod";
import { handler, json, readJson, HttpError } from "@/server/http";
import { AgentMentionConflictError, createApiToken, isAgentMentionUnique } from "@/server/tokens";
import { CONNECT_TOKEN_DAYS, CONNECT_TOKEN_NAME, redeemConnectCode } from "@/server/copilot-connect";
import { noStore } from "@/app/api/tokens/no-store";

const schema = z.object({
  code: z.string().max(128),
  code_verifier: z.string().max(256),
  redirect_uri: z.string().max(512),
});

const MAX_NAME_ATTEMPTS = 20;

/**
 * Trade a one-time code from the consent page, plus the PKCE verifier only the extension knows, for a one-day API
 * token. The token is listed in Settings, where the person can revoke it. Each sign-in gets its own token, so
 * several Copilot sessions can stay connected; a name already in use gets a number ("Copilot app 2").
 */
export const POST = noStore(handler(async (req: Request) => {
  const body = await readJson(req, (d) => schema.parse(d));
  const redeemed = redeemConnectCode(body.code, body.redirect_uri, body.code_verifier);
  if (!redeemed.ok) throw new HttpError(400, "invalid_grant", { reason: redeemed.reason });
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const name = attempt === 1 ? CONNECT_TOKEN_NAME : `${CONNECT_TOKEN_NAME} ${attempt}`;
    if (!(await isAgentMentionUnique(redeemed.userId, null, name))) continue;
    try {
      const created = await createApiToken(redeemed.userId, name, { expiresInDays: CONNECT_TOKEN_DAYS, scope: redeemed.scope });
      return json({ token: created.token, name: created.name, scope: created.scope, expiresAt: created.expiresAt?.toISOString() ?? null }, { status: 201 });
    } catch (error) {
      if (!(error instanceof AgentMentionConflictError)) throw error;
    }
  }
  throw new HttpError(409, "Too many Copilot app connections are active; revoke some in Settings and sign in again");
}));

export const dynamic = "force-dynamic";
