import path from "node:path";
import { test, expect } from "./fixtures";
import { createDocument, signIn, uniqueLogin, waitForHydration } from "./helpers";

test("folder counts align with navigation counts and leave room for visible actions", async ({ browser }, testInfo) => {
  const { page } = await signIn(browser, uniqueLogin("folder-alignment"));
  const names = ["Automation use cases and reference notes", "Blog posts", "Private"];
  const ids: string[] = [];
  for (const name of names) {
    const response = await page.request.post("/api/folders", { data: { name } });
    expect(response.ok()).toBeTruthy();
    ids.push((await response.json()).folder.id);
  }
  for (let i = 0; i < 7; i++) {
    const id = await createDocument(page, `# Project note ${i + 1}\n\nWork in progress.\n`, `Project note ${i + 1}`);
    const folderId = i < 3 ? ids[0] : i < 5 ? ids[i - 2] : null;
    if (folderId) expect((await page.request.post("/api/documents/move", { data: { documentIds: [id], folderId } })).ok()).toBeTruthy();
  }
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await waitForHydration(page);
  let mobile = false;
  const sidebar = () => page.getByTestId(mobile ? "library-drawer" : "library-sidebar");
  const longFolder = () => sidebar().getByTestId("folder-chip").filter({ hasText: names[0] });
  const actions = () => longFolder().locator("..").getByTestId("folder-menu");
  await expect(longFolder()).toBeVisible();
  const countRight = await longFolder().locator("span").last().evaluate((element) => element.getBoundingClientRect().right);
  const unfiledRight = await page.getByTestId("folder-unfiled").locator("span").last().evaluate((element) => element.getBoundingClientRect().right);
  const allRight = await page.getByTestId("filter-all").locator("span").last().evaluate((element) => element.getBoundingClientRect().right);
  async function screenshot(width: number) {
    const name = `preview-privacy-folder-alignment-${process.env.FOLDER_ALIGNMENT_PHASE ?? "after"}-${width}.png`;
    await page.screenshot({
      path: process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR ? path.join(process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR, name) : testInfo.outputPath(name),
      fullPage: true, animations: "disabled",
    });
  }
  await screenshot(1600);
  await longFolder().hover();
  await expect(actions()).toHaveCSS("opacity", "1");
  const desktopLabelRight = await longFolder().locator("span").first().evaluate((element) => element.getBoundingClientRect().right);
  const desktopMenuLeft = await actions().evaluate((element) => element.getBoundingClientRect().left);
  await page.mouse.move(600, 100);
  await longFolder().focus();
  await page.keyboard.press("Tab");
  await expect(actions()).toBeFocused();
  await expect(actions()).toHaveCSS("opacity", "1");
  const focusedLabelRight = await longFolder().locator("span").first().evaluate((element) => element.getBoundingClientRect().right);
  expect(focusedLabelRight).toBeLessThanOrEqual(desktopMenuLeft);
  await page.getByTestId("search").focus();
  await page.setViewportSize({ width: 390, height: 1000 });
  mobile = true;
  await page.getByRole("button", { name: "Open library" }).click();
  await expect(page.getByTestId("library-drawer")).toBeVisible();
  await expect(actions()).toHaveCSS("opacity", "1");
  await expect(longFolder().locator("span").last()).toHaveCSS("opacity", "0");
  const label = await longFolder().locator("span").first().evaluate((element) => ({
    right: element.getBoundingClientRect().right, width: element.clientWidth, textWidth: element.scrollWidth,
  }));
  const menu = await actions().boundingBox();
  await screenshot(390);
  expect(Math.abs(countRight - unfiledRight)).toBeLessThanOrEqual(1);
  expect(Math.abs(countRight - allRight)).toBeLessThanOrEqual(1);
  expect(desktopLabelRight).toBeLessThanOrEqual(desktopMenuLeft);
  expect(menu).not.toBeNull();
  expect(label.right).toBeLessThanOrEqual(menu!.x);
  expect(label.textWidth).toBeGreaterThan(label.width);
  expect(menu!.width).toBeGreaterThanOrEqual(44 - 0.01);
});
