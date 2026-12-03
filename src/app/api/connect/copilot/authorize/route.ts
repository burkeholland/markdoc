import { z } from "zod";
import type { TokenScope } from "@/server/db/schema";
import { handler, json, readJson, requireUser, HttpError } from "@/server/http";
import { requireBrowserSession } from "@/server/account";
import { CONNECT_SCOPES, createConnectCode, parseConnectRequest } from "@/server/copilot-connect";
import { noStore } from "@/app/api/tokens/no-store";

const schema = z.object({
  redirect_uri: z.string().max(512),
  state: z.string().max(256),
  code_challenge: z.string().max(128),
  code_challenge_method: z.string().max(16),
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(CONNECT_SCOPES as [TokenScope, ...TokenScope[]]).optional(),
});

/**
 * The consent page's Allow or Cancel. Browser sessions only (same-origin, enforced by `handler`). Returns the loopback
 * address to send the browser to: with a one-time code on Allow, or `error=access_denied` on Cancel.
 */
export const POST = noStore(handler(async (req: Request) => {
  const user = await requireUser();
  requireBrowserSession(user, "connect the Copilot app");
  const body = await readJson(req, (d) => schema.parse(d));
  const request = parseConnectRequest(body);
  if (!request) throw new HttpError(400, "This sign-in link is not valid. Start again from the Copilot app.");
  const redirect = new URL(request.redirectUri);
  if (body.decision === "deny") {
    redirect.searchParams.set("error", "access_denied");
  } else {
    redirect.searchParams.set("code", createConnectCode(user.id, request, body.scope ?? "full"));
  }
  redirect.searchParams.set("state", request.state);
  return json({ redirect: redirect.href });
}));

export const dynamic = "force-dynamic";
