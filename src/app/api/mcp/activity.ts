import type { McpActivity } from "@/server/tokens";

export interface McpRequestInfo {
  activities: McpActivity[];
  clientName: string | null;
  operations: string[];
  tools: string[];
}

const EMPTY_REQUEST: McpRequestInfo = {
  activities: [],
  clientName: null,
  operations: [],
  tools: [],
};

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function telemetryValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100);
  return clean || null;
}

/**
 * Read checklist-relevant methods from a clone, leaving the transport's stream untouched.
 * Invalid JSON is handled by the transport and records no activity.
 */
export async function mcpRequestIn(req: Request): Promise<McpRequestInfo> {
  if (req.method !== "POST") return EMPTY_REQUEST;
  try {
    const body: unknown = await req.clone().json();
    const messages = Array.isArray(body) ? body : [body];
    const activities = new Set<McpActivity>();
    const operations = new Set<string>();
    const tools = new Set<string>();
    let clientName: string | null = null;
    for (const m of messages) {
      const message = object(m);
      const method = telemetryValue(message?.method);
      if (!method) continue;
      operations.add(method);
      if (method === "tools/list") activities.add("list");
      else if (method === "tools/call") {
        activities.add("call");
        const toolName = telemetryValue(object(message?.params)?.name);
        if (toolName) tools.add(toolName);
      } else if (method === "initialize" && clientName === null) {
        clientName = telemetryValue(object(object(message?.params)?.clientInfo)?.name);
      }
    }
    return {
      activities: Array.from(activities),
      clientName,
      operations: Array.from(operations),
      tools: Array.from(tools),
    };
  } catch {
    return EMPTY_REQUEST;
  }
}
