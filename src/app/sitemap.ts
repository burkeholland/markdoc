import type { MetadataRoute } from "next";
import { publicOrigin } from "@/server/public-origin";

export const dynamic = "force-dynamic";

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: `${publicOrigin()}/` }];
}
