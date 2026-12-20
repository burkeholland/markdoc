import { createServer } from "node:http";
import { once } from "node:events";
import { AzureMonitorLogExporter, AzureMonitorTraceExporter } from "@azure/monitor-opentelemetry-exporter";
import { afterEach, expect, it, vi } from "vitest";
import { browserPageView, createTrafficAnalytics, requestTelemetry } from "./traffic-analytics";

const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
const beacon = {
  method: "POST",
  headers: {
    "user-agent": userAgent,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "same-origin",
    "sec-fetch-dest": "empty",
    "x-markdoc-page-route": "/d/:id",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("rejects monitoring, bots, cross-origin beacons, and unnormalized client routes", () => {
  expect(browserPageView(beacon)).toBe("/d/:id");
  for (const header of [
    { "user-agent": `${userAgent} HeadlessChrome/131.0.0.0` },
    { "user-agent": `${userAgent} Googlebot` },
    { "user-agent": "AlwaysOn" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-mode": undefined },
    { "x-markdoc-page-route": "/d/private-123?token=secret" },
  ]) {
    expect(browserPageView({ ...beacon, headers: { ...beacon.headers, ...header } })).toBeUndefined();
  }
  expect(requestTelemetry({ ...beacon, url: "/api/health?nonce=secret" })).toBeUndefined();
  expect(requestTelemetry({ ...beacon, url: "/api/analytics/page-view" })).toBeUndefined();
  expect(requestTelemetry({ ...beacon, url: "/p/settings?token=secret" })?.route).toBe("/p/:id");
  expect(requestTelemetry({ url: "/", method: "GET", headers: { "user-agent": "Googlebot" } })?.traffic)
    .toBe("automation-or-unknown");
});

it("exports one timed request and a correlated exception without raw request or error details", async () => {
  vi.stubEnv("APPLICATION_INSIGHTS_NO_STATSBEAT", "1");
  const spans = vi.spyOn(AzureMonitorTraceExporter.prototype, "export").mockImplementation(async (_, done) => done({ code: 0 }));
  const logs = vi.spyOn(AzureMonitorLogExporter.prototype, "export").mockImplementation(async (_, done) => done({ code: 0 }));
  const analytics = createTrafficAnalytics("InstrumentationKey=00000000-0000-0000-0000-000000000001");
  if (!analytics) throw new Error("The fixture must enable analytics");
  const server = createServer((req, res) => analytics.trackRequest(req, res, () => {
    queueMicrotask(() => {
      analytics.reportError(new TypeError("private-id?token=secret from 192.0.2.3"));
      analytics.reportError(new Error("duplicate report"));
      res.writeHead(500).end();
    });

  }));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IP listener");
    await fetch(`http://127.0.0.1:${address.port}/d/private-id?token=secret`, {
      headers: { "user-agent": userAgent, "x-forwarded-for": "192.0.2.3", referer: "https://example.test/d/sensitive" },
    });
    analytics.trackPageView("/d/:id");
    await analytics.shutdown();
  } finally {
    server.close();
  }
  const requests = spans.mock.calls.flatMap(([batch]) => batch);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    name: "GET /d/:id",
    attributes: {
      "http.response.status_code": 500,
      "http.route": "/d/:id",
      "microsoft.client.ip": "0.0.0.0",
    },
    events: [{
      name: "exception",
      attributes: { "exception.type": "TypeError", "exception.message": "Unhandled server request error" },
    }],
  });
  expect(requests[0].duration[0] * 1e9 + requests[0].duration[1]).toBeGreaterThan(0);
  const pageViews = logs.mock.calls.flatMap(([batch]) => batch);
  expect(pageViews).toHaveLength(1);
  expect(pageViews[0]).toMatchObject({
    body: { name: "/d/:id", version: 2 },
    attributes: { "_MS.baseType": "PageViewData", "microsoft.client.ip": "0.0.0.0" },
  });
  expect(JSON.stringify({
    request: requests.map(({ name, attributes, events, status }) => ({ name, attributes, events, status })),
    page: pageViews.map(({ body, attributes }) => ({ body, attributes })),
  })).not.toMatch(/private-id|token=secret|192\.0\.2\.3|example\.test|Mozilla/);
});

it("adds MCP dimensions only to the active MCP POST span", async () => {
  vi.stubEnv("APPLICATION_INSIGHTS_NO_STATSBEAT", "1");
  const exports = vi.spyOn(AzureMonitorTraceExporter.prototype, "export").mockImplementation(async (_, done) => done({ code: 0 }));
  const analytics = createTrafficAnalytics("InstrumentationKey=00000000-0000-0000-0000-000000000001");
  if (!analytics) throw new Error("The fixture must enable analytics");
  const dimensions = { "mcp.method": "ping", "mcp.tool": "", "mcp.key": "0123456789ab", "mcp.client": "node" };
  const server = createServer((req, res) => analytics.trackRequest(req, res, () => {
    queueMicrotask(() => {
      analytics.recordMcpTraffic(dimensions);
      res.writeHead(204).end();
    });
  }));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IP listener");
    const base = `http://127.0.0.1:${address.port}`;
    await Promise.all([fetch(`${base}/api/mcp`, { method: "POST" }), fetch(`${base}/api/mcp`)]);
    await analytics.shutdown();
  } finally {
    server.close();
  }
  const spans = exports.mock.calls.flatMap(([batch]) => batch);
  expect(spans.find((span) => span.name === "POST /api/mcp")?.attributes).toMatchObject(dimensions);
  expect(spans.find((span) => span.name === "GET /api/mcp")?.attributes).not.toHaveProperty(["mcp.method"]);
});
