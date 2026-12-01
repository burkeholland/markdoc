import path from "node:path";
import { test, expect } from "./fixtures";
import { createDocument, signIn, uniqueLogin, waitForEditor, waitForHydration } from "./helpers";

for (const width of [1600, 390]) {
  test(`document list privacy persists, searches safely and opens normally at ${width}px`, async ({ browser }, testInfo) => {
    const user = await signIn(browser, uniqueLogin(`privacy-${width}`));
    const { page } = user;
    await page.setViewportSize({ width, height: 1000 });
    const id = await createDocument(page, "# Personal planning\n\nConfidential pangolin appointment details.\n", "Personal planning");
    expect((await page.request.put(`/api/documents/${id}/star`)).ok()).toBeTruthy();
    await createDocument(page, "# Team handbook\n\nHow we work together.\n", "Team handbook");
    await page.goto("/");
    await waitForHydration(page);
    const row = () => page.getByTestId("document-card").filter({ hasText: "Personal planning" }).locator("..");
    const screenshot = async (name: string) => {
      const file = `preview-privacy-${name}-${width}.png`;
      await page.screenshot({ path: process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR ? path.join(process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR, file) : testInfo.outputPath(file), fullPage: true, animations: "disabled" });
    };
    await expect(row()).toBeVisible();
    await screenshot("before");
    await row().getByTestId("document-menu").click();
    await screenshot("menu");
    // Radix's checkbox items support the same keyboard path as the rest of the menu.
    const hidePreview = page.getByRole("menuitemcheckbox", { name: "Hide preview", exact: true });
    await hidePreview.focus();
    await hidePreview.press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await waitForHydration(page);
    await expect(row()).not.toContainText("pangolin");
    await expect(row().getByLabel("Preview hidden")).toBeVisible();
    await screenshot("preview-hidden");
    await row().getByTestId("document-menu").click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Hide preview", exact: true })).toBeChecked();
    await page.getByRole("menuitemcheckbox", { name: "Hide title too", exact: true }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await waitForHydration(page);
    await expect(page.getByTestId("document-card").filter({ hasText: "Hidden document" })).toHaveCount(1);
    expect((await page.getByTestId("document-card").allTextContents()).join("\n")).not.toMatch(/Personal planning|pangolin/);
    await screenshot("title-hidden");
    if (width === 1600) {
      await page.getByTestId("filter-starred").click();
      await expect(page.getByTestId("document-card")).toHaveCount(1);
      await expect(page.getByTestId("document-card").getByRole("heading")).toHaveText("Hidden document");
      await page.getByTestId("filter-all").click();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      await page.getByTestId("palette-item-dash:recent").click();
      const option = page.getByTestId(`palette-item-doc:${id}`);
      await expect(option).toContainText("Hidden document");
      await expect(option.locator("svg.lucide-lock")).toBeVisible();
      expect(await option.innerHTML()).not.toContain("Personal planning");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    for (const q of ["pangolin", "Personal planning"]) {
      await page.getByTestId("search").fill(q);
      const result = page.getByTestId("search-result");
      await expect(result).toHaveCount(1);
      await expect(result.getByRole("heading")).toHaveText("Hidden document");
      await expect(result.getByTestId("search-snippet")).toHaveCount(0);
      expect(await result.innerHTML()).not.toMatch(/Personal planning|pangolin/);
      const response = await page.request.get(`/api/documents?q=${encodeURIComponent(q)}`);
      expect(response.ok()).toBeTruthy();
      expect(JSON.stringify((await response.json()).documents)).not.toMatch(/Personal planning|pangolin/);
    }
    await screenshot("search");
    await page.goto(`/d/${id}`);
    await waitForEditor(page);
    await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved");
    await expect(page.getByTestId("title-text")).toHaveText("Personal planning");
    await page.getByTestId("more-menu").click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Hide title too", exact: true })).toBeChecked();
    await screenshot("opened-menu");
    await page.getByRole("menuitemcheckbox", { name: "Hide preview", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Hide preview", exact: true })).not.toBeChecked();
    await page.keyboard.press("Escape");
    await page.goto("/");
    await waitForHydration(page);
    await expect(row()).toBeVisible();
    const access = await page.request.get(`/api/documents/${id}`);
    expect(await access.json()).toMatchObject({ role: "owner", document: { title: "Personal planning", linkAccess: "private", listPrivacy: "visible" } });
  });
}

test("folder policy covers later documents and moves, without changing sharing or granting access", async ({ browser }) => {
  const owner = await signIn(browser, uniqueLogin("privacy-folder"));
  const viewer = await signIn(browser, uniqueLogin("privacy-viewer"));
  const { page } = owner;
  await page.setViewportSize({ width: 1600, height: 1000 });
  const folderResponse = await page.request.post("/api/folders", { data: { name: "Personal" } });
  expect(folderResponse.ok()).toBeTruthy();
  const { folder } = await folderResponse.json() as { folder: { id: string } };
  const first = await createDocument(page, "Confidential otter notes.", "Existing appointment");
  expect((await page.request.post("/api/documents/move", { data: { documentIds: [first], folderId: folder.id } })).ok()).toBeTruthy();
  await page.goto("/");
  await waitForHydration(page);
  await page.getByTestId("folder-chip").filter({ hasText: "Personal" }).locator("..").getByTestId("folder-menu").click();
  if (process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR, "preview-privacy-folder-menu-1600.png"), fullPage: true, animations: "disabled" });
  }
  await page.getByRole("menuitemcheckbox", { name: "Hide title too", exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await waitForHydration(page);
  await page.goto(`/f/${folder.id}`);
  await waitForHydration(page);
  await expect(page.getByTestId("folder-document-row")).toContainText("Hidden document");
  await page.getByRole("button", { name: "Folder settings" }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Hide title too", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  const later = await page.request.post("/api/documents", { data: { title: "Later appointment", content: "Confidential otter follow-up." } });
  expect(later.ok()).toBeTruthy();
  const { document } = await later.json() as { document: { id: string } };
  expect((await page.request.post("/api/documents/move", { data: { documentIds: [document.id], folderId: folder.id } })).ok()).toBeTruthy();
  const privateResponse = await viewer.page.request.get(`/api/documents/${first}`);
  expect(privateResponse.status()).toBe(404);
  expect((await page.request.patch(`/api/folders/${folder.id}`, { data: { linkAccess: "view" } })).ok()).toBeTruthy();
  await viewer.page.goto(`/f/${folder.id}`);
  await waitForHydration(viewer.page);
  await expect(viewer.page.getByTestId("folder-document-row")).toHaveCount(2);
  await expect(viewer.page.getByTestId("folder-document-row").getByRole("link")).toHaveText(["Hidden document", "Hidden document"]);
  if (process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR) {
    for (const width of [1600, 390]) {
      await viewer.page.setViewportSize({ width, height: 1000 });
      await viewer.page.screenshot({ path: path.join(process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR, `preview-privacy-folder-inherited-${width}.png`), fullPage: true, animations: "disabled" });
    }
  }
  const opened = await viewer.page.request.get(`/api/documents/${document.id}`);
  expect(await opened.json()).toMatchObject({ role: "viewer", document: { title: "Later appointment", linkAccess: "private" } });
  await viewer.page.setViewportSize({ width: 1600, height: 1000 });
  await viewer.page.goto(`/d/${document.id}`);
  await waitForEditor(viewer.page);
  await expect(viewer.page.getByTestId("title-text")).toHaveText("Later appointment");
  await viewer.page.goto("/");
  await waitForHydration(viewer.page);
  await viewer.page.getByTestId("filter-shared").click();
  await expect(viewer.page.getByTestId("document-card").getByRole("heading")).toHaveText("Hidden document");
  expect((await viewer.page.request.patch(`/api/documents/${first}`, { data: { listPrivacy: "visible" } })).status()).toBe(403);
  expect((await viewer.page.request.patch(`/api/folders/${folder.id}`, { data: { listPrivacy: "visible" } })).status()).toBe(404);
  expect((await page.request.patch(`/api/documents/${first}`, { data: { listPrivacy: "preview" } })).ok()).toBeTruthy();
  expect((await page.request.post("/api/documents/move", { data: { documentIds: [first], folderId: null } })).ok()).toBeTruthy();
  const list = await page.request.get("/api/documents");
  expect((await list.json()).documents).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first, title: "Existing appointment", listPrivacy: "preview", effectiveListPrivacy: "preview", excerpt: "" }),
    expect.objectContaining({ id: document.id, title: "Hidden document", effectiveListPrivacy: "title", excerpt: "" }),
  ]));
});

test("moves refresh the visible list and active content search, and folder deletion preserves hiding in Trash", async ({ browser }) => {
  const { page } = await signIn(browser, uniqueLogin("privacy-move"));
  await page.setViewportSize({ width: 1600, height: 1000 });
  const response = await page.request.post("/api/folders", { data: { name: "Personal" } });
  expect(response.ok()).toBeTruthy();
  const { folder } = await response.json() as { folder: { id: string } };
  expect((await page.request.patch(`/api/folders/${folder.id}`, { data: { listPrivacy: "title" } })).ok()).toBeTruthy();
  const id = await createDocument(page, "# Travel appointment\n\nConfidential marmot details.\n", "Travel appointment");
  await page.goto("/");
  await waitForHydration(page);
  const row = () => page.locator(`[data-testid="document-card"][href="/d/${id}"]`).locator("..");
  const move = async (target: "move-to-folder" | "move-to-top-level") => {
    await row().getByTestId("document-menu").click();
    await page.getByTestId(target).click();
  };
  await expect(row()).toContainText("Confidential marmot details.");
  await move("move-to-folder");
  await expect(row().getByRole("heading")).toHaveText("Hidden document");
  await expect(row()).not.toContainText("marmot");
  await page.getByTestId("search").fill("marmot");
  await expect(page.getByTestId("search-result")).toHaveCount(1);
  await expect(row().getByRole("heading")).toHaveText("Hidden document");
  await move("move-to-top-level");
  await expect(row().getByRole("heading")).toHaveText("Travel appointment");
  await expect(row().getByTestId("search-snippet")).toContainText("marmot");
  await move("move-to-folder");
  await expect(row().getByRole("heading")).toHaveText("Hidden document");
  await expect(row().getByTestId("search-snippet")).toHaveCount(0);
  if (process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR, "preview-privacy-move-search-1600.png"), fullPage: true, animations: "disabled" });
  }
  await page.getByTestId("search").fill("");
  await page.getByTestId("folder-chip").locator("..").getByTestId("folder-menu").click();
  await page.getByRole("menuitem", { name: "Delete folder…" }).click();
  await page.getByTestId("delete-folder-submit").click();
  await expect(page.getByTestId("folder-chip")).toHaveCount(0);
  await page.getByTestId("filter-trash").click();
  await expect(page.getByTestId("trash-card")).toContainText("Hidden document");
  await expect(page.getByTestId("trash-card")).not.toContainText("Travel appointment");
  await expect(page.getByTestId("trash-card")).not.toContainText("marmot");
  if (process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(process.env.PREVIEW_PRIVACY_SCREENSHOT_DIR, "preview-privacy-deleted-folder-trash-1600.png"), fullPage: true, animations: "disabled" });
  }
});
