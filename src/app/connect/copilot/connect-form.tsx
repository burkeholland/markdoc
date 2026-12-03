"use client";

import { useEffect, useState } from "react";

type Scope = "full" | "comment" | "read";

const SCOPES: { value: Scope; label: string; detail: string }[] = [
  { value: "full", label: "Edit", detail: "Read, comment and edit documents you can edit" },
  { value: "comment", label: "Comment", detail: "Read, comment and suggest changes" },
  { value: "read", label: "Read", detail: "Read only" },
];

export interface ConnectRequestFields {
  redirect_uri: string;
  state: string;
  code_challenge: string;
  code_challenge_method: "S256";
}

export function ConnectCopilotForm({ request }: { request: ConnectRequestFields }) {
  const [scope, setScope] = useState<Scope>("full");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"allow" | "deny" | null>(null);
  // Server-rendered buttons do nothing until hydration; keep them disabled so an early click is not lost.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  async function decide(decision: "allow" | "deny") {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/connect/copilot/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, decision, scope }),
        cache: "no-store",
      });
      const body = (await response.json().catch(() => ({}))) as { redirect?: string; error?: string };
      if (!response.ok || typeof body.redirect !== "string") throw new Error(body.error || "Could not connect the Copilot app");
      setDone(decision);
      window.location.assign(body.redirect);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  if (done) {
    return (
      <p className="text-sm text-ink-2" role="status" data-testid="connect-copilot-done">
        {done === "allow" ? "Connected. You can close this tab and return to the Copilot app." : "Canceled. You can close this tab."}
      </p>
    );
  }

  return (
    <div>
      <fieldset className="mb-4 space-y-2" disabled={busy}>
        <legend className="mb-2 text-sm font-medium text-ink">What can Copilot do?</legend>
        {SCOPES.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2 text-sm text-ink-2">
            <input
              type="radio"
              name="scope"
              value={option.value}
              checked={scope === option.value}
              onChange={() => setScope(option.value)}
              className="mt-1"
            />
            <span>
              <span className="font-medium text-ink">{option.label}</span> — {option.detail}
            </span>
          </label>
        ))}
      </fieldset>
      {error && (
        <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-danger dark:bg-red-950/40" role="alert">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <button type="button" className="btn btn-primary h-11 flex-1" disabled={busy || !ready} onClick={() => void decide("allow")} data-testid="connect-copilot-allow">
          Allow
        </button>
        <button type="button" className="btn btn-outline h-11 flex-1" disabled={busy || !ready} onClick={() => void decide("deny")} data-testid="connect-copilot-cancel">
          Cancel
        </button>
      </div>
    </div>
  );
}
