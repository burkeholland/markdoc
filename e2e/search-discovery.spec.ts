import { expect, test } from "./fixtures";

test("homepage and crawler endpoints describe the public site", async ({ page, request, baseURL }) => {
  for (const path of ["/", "/?utm_source=campaign"]) {
    await page.goto(path);
    await expect(page).toHaveTitle("Markdoc — Collaborative Markdown Editor");
    await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", /collaborative Markdown editor/i);
    const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
    expect(new URL(canonical!).href).toBe(`${baseURL}/`);
    await expect(page.getByText(/A collaborative Markdown editor for your team/)).toBeVisible();
  }

  const robots = await request.get("/robots.txt");
  expect(robots.status()).toBe(200);
  expect(await robots.text()).toContain(`Sitemap: ${baseURL}/sitemap.xml`);
  expect(await robots.text()).not.toContain("Disallow:");

  const sitemap = await request.get("/sitemap.xml");
  expect(sitemap.status()).toBe(200);
  const xml = await sitemap.text();
  expect([...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1])).toEqual([`${baseURL}/`]);
});

test("sign-in is not indexed, including document return paths", async ({ request }) => {
  for (const path of ["/login", "/login?next=%2Fd%2Funknown-document"]) {
    const response = await request.get(path, { headers: { "User-Agent": "Googlebot" } });
    expect(response.status()).toBe(200);
    expect(await response.text()).toMatch(/<meta name="robots" content="noindex(?:,[^"]*)?"\s*\/?>/);
  }
});
