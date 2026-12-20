import { createHmac } from "node:crypto";

export interface McpTrafficDimensions {
  "mcp.method": string;
  "mcp.tool": string;
  "mcp.key": string;
  "mcp.client": string;
  "mcp.keyName"?: string;
}

declare global {
  var markdocRecordMcpTraffic: ((dimensions: McpTrafficDimensions) => void) | undefined;
}

// JSON-RPC method names are short slash-separated identifiers; anything else is recorded as "invalid".
const methodName = /^[A-Za-z][A-Za-z0-9_./-]{0,63}$/;
const userAgentProduct = /^[A-Za-z][A-Za-z0-9._-]{0,39}(?=[/\s]|$)/;

// Callers control these values, so anything that could be an email, access key, or random ID
// (an alphanumeric run with digits, or an unusually long run) is never exported.
function sensitive(value: string): boolean {
  if (/@|mdk_/i.test(value)) return true;
  return value.split(/[^A-Za-z0-9]+/).some((run) => (run.length >= 6 && /\d/.test(run)) || run.length > 20);
}

// Client names are recorded as short lowercase slugs, never the raw header or clientInfo text.
function clientSlug(value: string): string {
  if (sensitive(value)) return "redacted";
  return value.trim().toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40);
}

const keyNames = new Set(["Copilot app", "GitHub Copilot", "VS Code", "Claude Desktop", "Cursor"]);

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

export function mcpClient(userAgent: string | undefined): string {
  const product = userAgent?.trimStart().match(userAgentProduct)?.[0];
  return product ? clientSlug(product) : "";
}

export function mcpTrafficDimensions(
  body: unknown,
  userAgent: string | undefined,
  actor: { tokenId: string; agent: string },
  toolNames: ReadonlySet<string>,
  secret = process.env.AUTH_SECRET,
): McpTrafficDimensions {
  const rawMethod = field(body, "method");
  const method = Array.isArray(body) ? "batch"
    : rawMethod === undefined ? ""
    : typeof rawMethod === "string" && methodName.test(rawMethod) && !sensitive(rawMethod) ? rawMethod : "invalid";
  const params = field(body, "params");
  const tool = method === "tools/call" ? field(params, "name") : undefined;
  const name = method === "initialize" ? field(field(params, "clientInfo"), "name") : undefined;
  return {
    "mcp.method": method,
    "mcp.tool": typeof tool === "string" && toolNames.has(tool) ? tool : "",
    "mcp.key": secret ? createHmac("sha256", secret).update(actor.tokenId).digest("hex").slice(0, 12) : "",
    "mcp.client": (typeof name === "string" && clientSlug(name)) || mcpClient(userAgent),
    ...(keyNames.has(actor.agent) ? { "mcp.keyName": actor.agent } : {}),
  };
}
