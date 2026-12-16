export const PAGE_VIEW_ENDPOINT = "/api/analytics/page-view";
export const PAGE_VIEW_ROUTE_HEADER = "x-markdoc-page-route";

const pageRoutes: ReadonlySet<string> = new Set([
  "/", "/login", "/settings", "/signout", "/connect/copilot", "/d/:id", "/f/:id", "/p/:id",
]);

export function isPageViewRoute(route: string): boolean {
  return pageRoutes.has(route);
}

export function pageViewRoute(pathname: string): string | undefined {
  const path = pathname.replace(/\/$/, "") || "/";
  const dynamic = /^\/(d|f|p)\/[^/?#]+$/.exec(path);
  const route = dynamic ? `/${dynamic[1]}/:id` : path;
  return isPageViewRoute(route) ? route : undefined;
}
