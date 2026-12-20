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

// Client names are recorded as short lowercase slugs, never the raw header or clientInfo text.
function slug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40);
}

const keyNames = new Set(["Copilot app", "GitHub Copilot", "VS Code", "Claude Desktop", "Cursor"]);

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

export function mcpClient(userAgent: string | undefined): string {
  const product = userAgent?.trimStart().match(/^[^\s/]{1,64}/)?.[0];
  return product ? slug(product) : "";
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
    : typeof rawMethod === "string" ? (methodName.test(rawMethod) ? rawMethod : "invalid") : "";
  const params = field(body, "params");
  const tool = method === "tools/call" ? field(params, "name") : undefined;
  const name = method === "initialize" ? field(field(params, "clientInfo"), "name") : undefined;
  return {
    "mcp.method": method,
    "mcp.tool": typeof tool === "string" && toolNames.has(tool) ? tool : "",
    "mcp.key": secret ? createHmac("sha256", secret).update(actor.tokenId).digest("hex").slice(0, 12) : "",
    "mcp.client": (typeof name === "string" && slug(name)) || mcpClient(userAgent),
    ...(keyNames.has(actor.agent) ? { "mcp.keyName": actor.agent } : {}),
  };
}
