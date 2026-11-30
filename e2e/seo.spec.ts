import { test, expect } from "./fixtures";
import { createDocument, signIn } from "./helpers";

const BOT = { "user-agent": "Googlebot" };

test("the public homepage has one canonical URL and crawlable product metadata", async ({ request, baseURL }) => {
  const canonical = new URL("/", baseURL).href;
  for (const path of ["/", "/?ref=producthunt&utm_source=test"]) {
    const response = await request.get(path, { headers: BOT });
    expect(response.ok()).toBeTruthy();
    expect(response.headers()["x-robots-tag"]).toBeUndefined();
    const html = await response.text();
    const head = html.match(/<head[^>]*>([\s\S]*?)<\/head>/)?.[1];
    expect(head).toBeDefined();
    const canonicals = [...head!.matchAll(/<link rel="canonical" href="([^"]+)"\/>/g)];
    expect(canonicals).toHaveLength(1);
    expect(new URL(canonicals[0][1]).href).toBe(canonical);
    expect(head).toContain("Collaborative Markdown Editor for Teams and AI Agents");
    expect(head).toMatch(/<meta name="robots" content="index, follow"/);
    expect(head).toMatch(/<meta property="og:title" content="Markdoc/);
    expect(head).toMatch(/<meta name="twitter:card" content="summary_large_image"/);
    expect(html).toContain("A collaborative Markdown editor with offline editing, version history and GitHub publishing.");

    const json = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)?.[1];
    expect(json).toBeDefined();
    const schema = JSON.parse(json!) as { "@graph": Array<{ "@type": string; url: string }> };
    expect(schema["@graph"].map((item) => [item["@type"], item.url])).toEqual([
      ["WebSite", canonical],
      ["SoftwareApplication", canonical],
    ]);
  }
});

test("the crawler files list only the public homepage", async ({ request, baseURL }) => {
  const origin = new URL("/", baseURL).origin;
  const robots = await request.get("/robots.txt");
  expect(robots.ok()).toBeTruthy();
  expect(await robots.text()).toContain(`Sitemap: ${origin}/sitemap.xml`);
  expect(await robots.text()).not.toContain("Disallow:");

  const sitemap = await request.get("/sitemap.xml");
  expect(sitemap.ok()).toBeTruthy();
  expect((await sitemap.text()).match(/<loc>[^<]+<\/loc>/g)).toEqual([`<loc>${origin}/</loc>`]);
});

test("transactional routes and documents are noindex without losing social cards", async ({ request, browser }) => {
  for (const path of ["/login", "/settings", "/signout", "/api/health", "/api/auth/session", "/f/missing", "/d/missing", "/p/missing", "/embed/missing"]) {
    const response = await request.get(path, { maxRedirects: 0, headers: BOT });
    expect(response.headers()["x-robots-tag"], path).toContain("noindex");
  }
  const login = await request.get("/login", { headers: BOT });
  expect(await login.text()).toMatch(/<meta name="robots" content="noindex/);

  const owner = await signIn(browser, "seo-owner");
  const title = "A shared Markdown plan";
  const id = await createDocument(owner.page, `# ${title}\n\nA short shared plan.`, title);
  expect((await owner.page.request.patch(`/api/documents/${id}`, { data: { linkAccess: "view" } })).ok()).toBeTruthy();

  const dashboard = await owner.page.request.get("/");
  expect(dashboard.headers()["x-robots-tag"]).toContain("noindex");
  expect(await dashboard.text()).not.toContain('type="application/ld+json"');

  const editor = await owner.page.request.get(`/d/${id}`, { headers: BOT });
  expect(editor.headers()["x-robots-tag"]).toContain("noindex");
  expect(await editor.text()).toMatch(/<meta name="robots" content="noindex/);

  const reader = await request.get(`/p/${id}`, { headers: BOT });
  expect(reader.ok()).toBeTruthy();
  expect(reader.headers()["x-robots-tag"]).toContain("noindex");
  const html = await reader.text();
  expect(html).toMatch(/<meta name="robots" content="noindex/);
  expect(html).toContain(`<meta property="og:title" content="${title}"/>`);
  expect(html).toContain(`/p/${id}/opengraph-image`);

  const sitemap = await request.get("/sitemap.xml");
  expect(await sitemap.text()).not.toContain(id);
  await owner.context.close();
});
