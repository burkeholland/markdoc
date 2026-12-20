import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AzureMonitorLogExporter, AzureMonitorTraceExporter } from "@azure/monitor-opentelemetry-exporter";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, type Span } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { isPageViewRoute, PAGE_VIEW_ENDPOINT, PAGE_VIEW_ROUTE_HEADER, pageViewRoute } from "../src/lib/traffic-analytics";
import { requestPath, routeShape } from "./route-shape";
import { mcpClient, type McpTrafficDimensions } from "../src/server/mcp-traffic";

declare global {
  var markdocReportRequestError: ((error: unknown) => void) | undefined;
}

const automation = /bot|crawler|spider|slurp|headless|lighthouse|synthetic|uptime|monitor|pingdom|preview|facebookexternalhit|curl\/|wget\/|python-requests|go-http-client/i;
const browser = /Mozilla\/5\.0 .* (?:Chrome|Chromium|Firefox|Safari|CriOS|FxiOS)\//;
const commonMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const errorTypes = new Set(["Error", "TypeError", "SyntaxError", "ReferenceError", "RangeError", "URIError", "AggregateError"]);
const maskedLocation = { "microsoft.client.ip": "0.0.0.0" };

type Request = Pick<IncomingMessage, "url" | "method" | "headers">;

export function browserPageView(req: Request): string | undefined {
  const userAgent = req.headers["user-agent"] ?? "";
  const route = req.headers[PAGE_VIEW_ROUTE_HEADER];
  if (req.method !== "POST" || !browser.test(userAgent) || automation.test(userAgent) ||
      req.headers["sec-fetch-site"] !== "same-origin" || req.headers["sec-fetch-mode"] !== "same-origin" ||
      req.headers["sec-fetch-dest"] !== "empty" || typeof route !== "string" || !isPageViewRoute(route)) return;
  return route;
}

export function requestTelemetry(req: Request) {
  const path = requestPath(req.url ?? "");
  const route = pageViewRoute(path) ?? routeShape(path);
  if (route === "/api/health" || path === PAGE_VIEW_ENDPOINT ||
      /^\/(?:_next|brand)(?:\/|$)/.test(path) || route === "/favicon.ico") return;
  const method = req.method && commonMethods.has(req.method) ? req.method : "OTHER";
  const userAgent = req.headers["user-agent"];
  const traffic = userAgent && browser.test(userAgent) && !automation.test(userAgent) ? "browser" : "automation-or-unknown";
  return { route, method, traffic };
}

export function createTrafficAnalytics(connectionString = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING?.trim()) {
  if (!connectionString) return;
  const resource = resourceFromAttributes({ "service.name": "markdoc" });
  const options = { connectionString, disableOfflineStorage: true };
  // Don't register a global provider: automatic Next/HTTP spans can carry URLs, headers and IPs.
  const traces = new BasicTracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor(new AzureMonitorTraceExporter(options), { exportTimeoutMillis: 2500 })],
  });
  const logs = new LoggerProvider({
    resource,
    processors: [new BatchLogRecordProcessor({ exporter: new AzureMonitorLogExporter(options), exportTimeoutMillis: 2500 })],
  });
  const tracer = traces.getTracer("markdoc-traffic");
  const logger = logs.getLogger("markdoc-traffic");
  const current = new AsyncLocalStorage<{ span: Span; failed: boolean; mcp: boolean }>();

  function reportError(error: unknown) {
    const request = current.getStore();
    if (!request || request.failed) return;
    request.failed = true;
    const type = error instanceof Error && errorTypes.has(error.name) ? error.name : "Error";
    // Error messages and stack frames may contain document IDs, queries or tokens.
    request.span.recordException({ name: type, message: "Unhandled server request error" });
  }

  return {
    reportError,
    recordMcpTraffic(dimensions: McpTrafficDimensions) {
      const request = current.getStore();
      if (request?.mcp) request.span.setAttributes({ ...dimensions });
    },
    trackRequest(req: Request, res: ServerResponse, handle: () => void) {
      const request = requestTelemetry(req);
      if (!request) return handle();
      const { method, route, traffic } = request;
      const span = tracer.startSpan(`${method} ${route}`, {
        kind: SpanKind.SERVER,
        attributes: {
          ...maskedLocation,
          "http.request.method": method,
          "http.route": route,
          "markdoc.traffic": traffic,
        },
      }, ROOT_CONTEXT);
      const mcp = method === "POST" && requestPath(req.url ?? "") === "/api/mcp";
      if (mcp) span.setAttributes({
        "mcp.method": "",
        "mcp.tool": "",
        "mcp.key": "",
        "mcp.client": mcpClient(req.headers["user-agent"]),
      });
      const tracked = { span, failed: false, mcp };
      const complete = () => {
        res.off("finish", complete);
        res.off("close", complete);
        const status = res.headersSent ? res.statusCode : 0;
        span.setAttribute("http.response.status_code", status);
        if (status >= 400 || !res.writableFinished || tracked.failed) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
      };
      res.once("finish", complete);
      res.once("close", complete);
      current.run(tracked, handle);
    },
    trackPageView(route: string) {
      logger.emit({
        // Azure Monitor maps this log envelope to AppPageViews rather than AppTraces.
        attributes: { ...maskedLocation, "_MS.baseType": "PageViewData" },
        body: { name: route, version: 2 },
      });
    },
    async shutdown() {
      const results = await Promise.allSettled([traces.shutdown(), logs.shutdown()]);
      if (results.some((result) => result.status === "rejected")) console.warn("[analytics] export shutdown failed");
    },
  };
}
