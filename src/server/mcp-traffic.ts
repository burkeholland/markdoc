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

const methods = new Set([
  "initialize", "ping", "tools/list", "tools/call", "resources/list", "resources/read",
  "resources/templates/list", "resources/subscribe", "resources/unsubscribe",
  "prompts/list", "prompts/get", "logging/setLevel", "completion/complete",
  "notifications/initialized", "notifications/cancelled", "notifications/progress",
  "notifications/roots/list_changed", "roots/list", "sampling/createMessage",
  "elicitation/create", "tasks/list", "tasks/get", "tasks/result", "tasks/cancel",
]);

// Client names and key labels are user-controlled. Only recognized product labels leave the app.
const clients: ReadonlyMap<string, string> = new Map([
  ["copilot", "copilot"], ["copilot app", "copilot-app"], ["copilot-app", "copilot-app"],
  ["github copilot", "github-copilot"], ["github-copilot", "github-copilot"],
  ["github copilot cli", "copilot-cli"], ["github-copilot-cli", "copilot-cli"],
  ["copilot-cli", "copilot-cli"], ["vscode", "vscode"], ["visual studio code", "vscode"],
  ["claude", "claude"], ["claude desktop", "claude-desktop"], ["claude-desktop", "claude-desktop"],
  ["claude-code", "claude-code"], ["claude code", "claude-code"], ["cursor", "cursor"],
  ["codex", "codex"], ["codex-cli", "codex-cli"], ["mcp-inspector", "mcp-inspector"],
  ["mcp-remote", "mcp-remote"], ["node", "node"], ["undici", "undici"],
  ["mozilla", "mozilla"], ["curl", "curl"], ["go-http-client", "go-http-client"],
  ["python-requests", "python-requests"], ["python-httpx", "python-httpx"],
  ["markdoc", "markdoc"], ["markdoc-copilot", "markdoc-copilot"],
]);
const keyNames = new Set(["Copilot app", "GitHub Copilot", "VS Code", "Claude Desktop", "Cursor"]);

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

export function mcpClient(userAgent: string | undefined): string {
  const product = userAgent?.trimStart().match(/^[a-z][a-z0-9_-]{0,39}(?=[/\s]|$)/i)?.[0];
  return product ? clients.get(product.toLowerCase()) ?? "other" : "";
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
    : typeof rawMethod === "string" && methods.has(rawMethod) ? rawMethod
    : typeof rawMethod === "string" ? "other" : "";
  const params = field(body, "params");
  const tool = method === "tools/call" ? field(params, "name") : undefined;
  const name = method === "initialize" ? field(field(params, "clientInfo"), "name") : undefined;
  return {
    "mcp.method": method,
    "mcp.tool": typeof tool === "string" && toolNames.has(tool) ? tool : "",
    "mcp.key": secret ? createHmac("sha256", secret).update(actor.tokenId).digest("hex").slice(0, 12) : "",
    "mcp.client": (typeof name === "string" && clients.get(name.trim().toLowerCase())) || mcpClient(userAgent),
    ...(keyNames.has(actor.agent) ? { "mcp.keyName": actor.agent } : {}),
  };
}
