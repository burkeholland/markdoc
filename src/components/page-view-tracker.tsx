"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { PAGE_VIEW_ENDPOINT, PAGE_VIEW_ROUTE_HEADER, pageViewRoute } from "@/lib/traffic-analytics";

export function PageViewTracker() {
  const pathname = usePathname();
  const lastPath = useRef<string | null>(null);

  useEffect(() => {
    if (!pathname || lastPath.current === pathname || navigator.webdriver) return;
    lastPath.current = pathname;
    const route = pageViewRoute(pathname);
    if (!route) return;

    void fetch(PAGE_VIEW_ENDPOINT, {
      method: "POST",
      mode: "same-origin",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      keepalive: true,
      headers: { [PAGE_VIEW_ROUTE_HEADER]: route },
    }).then((response) => {
      if (!response.ok) console.warn("[analytics] page view not accepted");
    }, () => console.warn("[analytics] page view could not be sent"));
  }, [pathname]);

  return null;
}
