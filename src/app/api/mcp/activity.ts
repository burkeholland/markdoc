import type { McpActivity } from "@/server/tokens";

/**
 * Read the bounded body from a clone, leaving the transport's stream untouched.
 */
export async function readMcpMessage(req: Request): Promise<unknown> {
  if (req.method !== "POST") return undefined;
  // Invalid JSON is still reported by the transport.
  return req.clone().json().catch(() => undefined);
}

export function mcpActivityFrom(body: unknown): McpActivity[] {
  const messages = Array.isArray(body) ? body : [body];
  const out = new Set<McpActivity>();
  for (const m of messages) {
    const method = (m as { method?: unknown } | null)?.method;
    if (method === "tools/list") out.add("list");
    else if (method === "tools/call") out.add("call");
  }
  return Array.from(out);
}
