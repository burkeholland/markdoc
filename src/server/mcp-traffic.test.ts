import { expect, it } from "vitest";
import { mcpClient, mcpTrafficDimensions } from "./mcp-traffic";

const actor = { tokenId: "a1b2c3d4e5f6", agent: "Mia Example" };
const tools = new Set(["markdoc_whoami"]);
const dims = (body: unknown, userAgent?: string) => mcpTrafficDimensions(body, userAgent, actor, tools, "secret");

it("records unlisted method names as sent and marks malformed or credential-shaped ones invalid", () => {
  expect(dims({ method: "custom/unlistedMethod" })["mcp.method"]).toBe("custom/unlistedMethod");
  expect(dims({ method: "notifications/roots/list_changed" })["mcp.method"]).toBe("notifications/roots/list_changed");
  expect(dims({ method: `mdk_${"a1".repeat(20)}` })["mcp.method"]).toBe("invalid");
  expect(dims({ method: "a1b2c3d4e5f6" })["mcp.method"]).toBe("invalid");
  expect(dims({ method: 42 })["mcp.method"]).toBe("invalid");
  expect(dims({ method: null })["mcp.method"]).toBe("invalid");
  expect(dims({ id: 1, result: {} })["mcp.method"]).toBe("");
});

it("keeps product client names readable and redacts emails, identifiers, and User-Agent comments", () => {
  const init = (name: string) => dims({ method: "initialize", params: { clientInfo: { name } } }, "node/22")["mcp.client"];
  expect(init("Visual Studio Code")).toBe("visual-studio-code");
  expect(init("private@example.com")).toBe("redacted");
  expect(init("a1b2c3d4e5f6")).toBe("redacted");
  expect(mcpClient("Go-http-client/1.1")).toBe("go-http-client");
  expect(mcpClient("(mia@example.com) node/22")).toBe("");
  expect(mcpClient("mia@example.com/1.0")).toBe("");
  expect(mcpClient("x9k2m7q4p1z8/1.0")).toBe("redacted");
});
