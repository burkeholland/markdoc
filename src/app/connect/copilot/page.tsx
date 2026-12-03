import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { auth } from "@/auth";
import { Logo } from "@/components/ui/logo";
import { parseConnectRequest } from "@/server/copilot-connect";
import { ConnectCopilotForm } from "./connect-form";

export const metadata: Metadata = { title: "Connect the GitHub Copilot app", robots: { index: false } };
export const dynamic = "force-dynamic";

/**
 * Consent for the Copilot app canvas (#2646). The extension opens this page in the person's browser; Markdoc asks them
 * to sign in only when they have no session, then to approve the connection.
 */
export default async function ConnectCopilotPage({ searchParams }: PageProps<"/connect/copilot">) {
  const params = await searchParams;
  const request = parseConnectRequest(params);
  const session = await auth();
  if (request && !session?.user?.id) {
    const query = new URLSearchParams({
      redirect_uri: request.redirectUri,
      state: request.state,
      code_challenge: request.codeChallenge,
      code_challenge_method: "S256",
    });
    redirect(`/login?next=${encodeURIComponent(`/connect/copilot?${query}`)}`);
  }
  const login = session?.user?.login ?? session?.user?.name ?? "you";

  return (
    <main className="flex min-h-screen items-center justify-center bg-surface-2 px-4 py-4">
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 shadow-xl shadow-black/5 sm:p-8" data-testid="connect-copilot-card">
        <div className="mb-4 flex items-center gap-3">
          <Logo className="h-9 w-9" />
          <h1 className="text-xl font-semibold text-ink">Connect the GitHub Copilot app</h1>
        </div>
        {request ? (
          <>
            <p className="mb-4 text-sm text-ink-2">
              The Copilot app on this computer wants to open your Markdoc documents in its canvas and act for <b>{login}</b>.
            </p>
            <ConnectCopilotForm
              request={{ redirect_uri: request.redirectUri, state: request.state, code_challenge: request.codeChallenge, code_challenge_method: "S256" }}
            />
            <p className="mt-4 text-xs text-ink-3">
              The connection lasts one day. It appears as an agent in Settings, where you can revoke it at any time.
            </p>
          </>
        ) : (
          <p className="text-sm text-danger" role="alert" data-testid="connect-copilot-invalid">
            This sign-in link is not valid. Close this tab and choose Sign in again in the Copilot app.
          </p>
        )}
      </div>
    </main>
  );
}
