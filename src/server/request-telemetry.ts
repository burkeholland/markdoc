export type RequestTelemetryAttributes = Record<string, string>;
type RequestTelemetrySink = (attributes: RequestTelemetryAttributes) => void;

declare global {
  var markdocRequestTelemetrySink: RequestTelemetrySink | undefined;
}

export function setRequestTelemetrySink(sink: RequestTelemetrySink | undefined): void {
  globalThis.markdocRequestTelemetrySink = sink;
}

export function recordRequestTelemetry(attributes: RequestTelemetryAttributes): void {
  globalThis.markdocRequestTelemetrySink?.(attributes);
}
