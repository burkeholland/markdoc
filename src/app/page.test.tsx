import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const { homeAuth } = vi.hoisted(() => ({ homeAuth: vi.fn(async (): Promise<{ user: { id: string } } | null> => null) }));
vi.mock("@/auth", () => ({
  auth: homeAuth,
  githubConfigured: false,
}));
vi.mock("@/server/http", () => ({
  embeddedDocumentPath: vi.fn(async () => null),
}));

import HomePage, { generateMetadata } from "./page";

describe("Landing heading outline", () => {
  it("uses the rendered homepage identity to choose indexing", async () => {
    expect(await generateMetadata()).toMatchObject({ robots: { index: true, follow: true } });
    homeAuth.mockResolvedValueOnce({ user: { id: "signed-in" } });
    expect(await generateMetadata()).toMatchObject({ robots: { index: false, follow: false } });
  });

  it("keeps just the hero and product preview above a minimal footer", async () => {
    const markup = renderToStaticMarkup(await HomePage());
    const headings = [...markup.matchAll(/<h([1-6])\b[^>]*>(.*?)<\/h\1>/g)].map(([, level, text]) => [Number(level), text.replace(/<br\/>/g, " ")]);

    expect(headings).toEqual([
      [1, "Markdown, together."],
    ]);
    expect(markup.match(/<section\b/g)).toHaveLength(2);
    expect(markup).toContain("<footer");
    expect(markup).toContain("Offline mode launch");
    expect(markup).toContain("Write, preview, edit, comment – all in realtime with your team or agent");
    expect(markup).toContain("A collaborative Markdown editor with offline editing, version history and GitHub publishing.");
  });

  it("keeps both sign-in entry points without links to removed sections", async () => {
    const markup = renderToStaticMarkup(await HomePage());
    expect([...markup.matchAll(/href="\/login"/g)]).toHaveLength(2);
    expect(markup).toContain("Start writing");
    expect(markup).not.toContain('href="#');
    expect(markup).not.toMatch(/<(button|input)\b/);
  });

  it("describes the site and application without ratings or reviews", async () => {
    const markup = renderToStaticMarkup(await HomePage());
    const json = markup.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)?.[1];
    expect(json).toBeDefined();
    const schema = JSON.parse(json!) as { "@graph": Array<Record<string, unknown>> };
    expect(schema["@graph"].map((item) => item["@type"])).toEqual(["WebSite", "SoftwareApplication"]);
    expect(schema["@graph"][1]).toMatchObject({
      name: "Markdoc",
      applicationCategory: "DeveloperApplication",
      offers: { price: 0, description: "Free while in preview." },
    });
    expect(schema["@graph"][1]).not.toHaveProperty("aggregateRating");
    expect(schema["@graph"][1]).not.toHaveProperty("review");
  });
});
