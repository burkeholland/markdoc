// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PageViewTracker } from "./page-view-tracker";

const route = vi.hoisted(() => ({ pathname: "/d/first-private-id" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));

afterEach(() => vi.unstubAllGlobals());

it("reports initial and client-side page views without sending IDs, cookies, or a referrer", () => {
  const send = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", send);
  const view = render(<PageViewTracker />);
  view.rerender(<PageViewTracker />);
  route.pathname = "/d/second-private-id";
  view.rerender(<PageViewTracker />);
  route.pathname = "/api/health";
  view.rerender(<PageViewTracker />);
  expect(send).toHaveBeenCalledTimes(2);
  for (const call of send.mock.calls) {
    expect(call).toEqual(["/api/analytics/page-view", {
      method: "POST", mode: "same-origin", credentials: "omit", referrerPolicy: "no-referrer",
      keepalive: true, headers: { "x-markdoc-page-route": "/d/:id" },
    }]);
  }
});
