import { test, expect } from "./fixtures";
import { encode } from "next-auth/jwt";
import { createDocument, mintToken, signIn } from "./helpers";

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
  const dashboardHtml = await dashboard.text();
  expect(dashboardHtml).toMatch(/<meta name="robots" content="noindex, nofollow"/);
  expect(dashboardHtml).not.toContain('type="application/ld+json"');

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

test("stale sessions and revoked embed tokens leave the public homepage indexable", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL });
  const token = await encode({
    token: { sub: "ghost" },
    secret: "previous-secret-previous-secret-1",
    salt: "authjs.session-token",
  });
  await context.addCookies([{ name: "authjs.session-token", value: token, url: baseURL!, httpOnly: true }]);
  const stale = await context.request.get("/", { headers: BOT });
  expect(stale.headers()["x-robots-tag"]).toBeUndefined();
  expect(await stale.text()).toMatch(/<meta name="robots" content="index, follow"/);

  const owner = await signIn(browser, "seo-embed-owner");
  const id = await createDocument(owner.page, "# Embed");
  const minted = await mintToken(owner.page, "SEO embed", { documentIds: [id] });
  try {
    const parentOrigin = "http://localhost:4749";
    const handoff = await context.request.post("/api/embed/handoff", {
      headers: { authorization: `Bearer ${minted.token}` },
      data: { documentId: id, parentOrigin },
    });
    expect(handoff.status()).toBe(201);
    const { url } = await handoff.json() as { url: string };
    const embed = await context.request.get(url, {
      headers: { "sec-fetch-dest": "iframe", referer: `${parentOrigin}/` },
      maxRedirects: 0,
    });
    expect(embed.status()).toBe(302);
    await minted.revoke();
    const revoked = await context.request.get("/", { headers: BOT });
    expect(revoked.ok()).toBeTruthy();
    expect(revoked.headers()["x-robots-tag"]).toBeUndefined();
    const html = await revoked.text();
    expect(html).toMatch(/<meta name="robots" content="index, follow"/);
    expect(html).toContain('type="application/ld+json"');
  } finally {
    await minted.revoke();
    await context.close();
    await owner.context.close();
  }
});
