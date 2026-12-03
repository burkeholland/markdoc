import { expect, test } from "./fixtures";
import { createDocument, signIn } from "./helpers";

const extensionModule = "../extensions/markdoc/extension-core.mjs";

interface TestCanvas {
  open(context: { instanceId: string; input: { id: string } }): Promise<{ url: string }>;
  onClose(context: { instanceId: string }): Promise<void>;
  actions: { name: string; handler: (context: { instanceId: string; input: Record<string, unknown> }) => unknown }[];
}

interface CanvasTool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<{ textResultForLlm: string; resultType: string }>;
}

const SOURCE = "# Canvas\n\nEdit this document with Copilot.\n\n## Goals\n\nShip the bridge.\n";

/** `frame-ancestors x; frame-src a b` → { "frame-ancestors": ["x"], "frame-src": ["a", "b"] }. */
function directives(header: string | undefined): Record<string, string[]> {
  return Object.fromEntries((header ?? "").split(";").map((part) => part.trim().split(/\s+/)).filter((part) => part[0]).map(([name, ...values]) => [name, values]));
}

test("the loopback canvas signs in through Markdoc, spends a token handoff, and frames the editor without dashboard chrome", async ({ browser }) => {
  const owner = await signIn(browser, "copilot-canvas-owner");
  const canvasContext = await browser.newContext();
  let canvas: TestCanvas | undefined;
  let connectedTokenId: string | undefined;
  try {
    const { startMarkdocExtension } = await import(extensionModule);
    const documentId = await createDocument(owner.page, SOURCE, "Canvas document");
    const authorizeUrls: string[] = [];
    const handlers = new Map<string, () => void>();
    let canvasTools: CanvasTool[] = [];
    await startMarkdocExtension({
      createCanvas: (options: TestCanvas) => {
        canvas = options;
        return options;
      },
      joinSession: async (options: { tools?: CanvasTool[] }) => {
        canvasTools = options.tools ?? [];
        return {
          send: async () => "message-id",
          log: async () => {},
          on: (name: string, handler: () => void) => {
            handlers.set(name, handler);
            return () => handlers.delete(name);
          },
        };
      },
      environment: { ...process.env, MARKDOC_URL: new URL(owner.page.url()).origin, MARKDOC_TOKEN: "" },
      // The owner's signed-in browser plays the system browser the extension would open.
      openExternal: async (url: string) => {
        authorizeUrls.push(url);
      },
    });
    expect(canvas).toBeDefined();
    // #2646: with no MARKDOC_TOKEN the canvas asks only for sign-in; no address, no key.
    const setup = await canvas!.open({ instanceId: "e2e-canvas", input: { id: documentId } });

    const page = await canvasContext.newPage();
    await page.setViewportSize({ width: 500, height: 800 });
    await page.goto(setup.url);
    await expect(page.getByRole("heading", { name: "Sign in to Markdoc" })).toBeVisible();
    await expect(page.locator("input")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("canvas-signin-500.png") });
    await page.getByRole("button", { name: "Sign in to Markdoc" }).click();
    await expect(page.getByRole("status")).toContainText(/Finish signing in in your browser/);
    expect(authorizeUrls).toHaveLength(1);
    // A panel that reloads while consent is open keeps waiting and still opens the document afterwards.
    await page.reload();
    await expect(page.getByRole("status")).toContainText(/Finish signing in in your browser/);
    await expect(page.getByRole("button", { name: "Sign in to Markdoc" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "open the sign-in page" })).toHaveAttribute("href", authorizeUrls[0]);

    const consent = owner.page;
    await consent.setViewportSize({ width: 1280, height: 800 });
    await consent.goto(authorizeUrls[0]);
    await expect(consent.getByTestId("connect-copilot-card")).toBeVisible();
    await expect(consent.getByLabel(/Edit/)).toBeChecked();
    await expect(consent.getByTestId("connect-copilot-allow")).toBeEnabled();
    await consent.screenshot({ path: test.info().outputPath("connect-copilot-consent.png") });
    await consent.getByTestId("connect-copilot-allow").click();
    await expect(consent.getByRole("heading", { name: "Markdoc is connected" })).toBeVisible();

    await page.waitForURL((url) => url.href !== setup.url);
    const opened = { url: page.url() };
    const tokens = await (await consent.request.get("/api/tokens")).json() as { tokens: { id: string; name: string; expiresAt: string | null }[] };
    const connected = tokens.tokens.find((item) => item.name === "Copilot app");
    expect(connected).toBeDefined();
    connectedTokenId = connected!.id;
    expect(new Date(connected!.expiresAt!).getTime() - Date.now()).toBeLessThanOrEqual(24 * 3_600_000 + 60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator("iframe")).toBeVisible();
    const editor = page.frameLocator("iframe");
    await expect
      .poll(() => page.frames().find((frame) => frame !== page.mainFrame())?.url())
      .toMatch(new RegExp(`/d/${documentId}\\?embed=1$`));
    await expect(editor.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });

    const header = editor.getByTestId("header");
    await expect(header).toHaveAttribute("data-embed", "true");
    await expect(editor.getByTestId("embed-logo")).toBeVisible();
    await expect(editor.getByTestId("toolbar")).toBeVisible();
    // #1075: no separate ask button; the toolbar ends with Comment, and a comment that mentions an agent is the request.
    await expect(editor.getByTestId("tb-comment")).toBeVisible();
    await expect(editor.locator(`[data-testid^="${["ask", "agent"].join("-")}"]`)).toHaveCount(0);
    await expect(editor.getByTestId("comments-toggle")).toBeVisible();
    await expect(editor.getByTestId("mode-switcher")).toBeVisible();
    await expect(editor.getByTestId("presence")).toBeVisible();
    // Agent state lives in the presence stack in the embed too: no purple pills in the header.
    await expect(header.locator('[data-testid="agent-pill"], [data-testid="agent-requests-pill"], [data-testid="agent-activity"]')).toHaveCount(0);
    await expect(editor.locator(".cm-content")).toBeVisible();
    await expect(editor.locator(".md-rich")).toBeVisible();

    await expect(header.getByRole("link", { name: "Back to documents" })).toHaveCount(0);
    await expect(editor.getByTestId("header-star")).toHaveCount(0);
    await expect(editor.getByTestId("share-button")).toHaveCount(0);
    await expect(editor.getByTestId("more-menu")).toHaveCount(0);
    await expect(editor.getByTestId("publish-button")).toHaveCount(0);
    await expect(editor.getByTestId("storage-indicator")).toBeDisabled();

    const embeddedFrame = page.frames().find((frame) => frame !== page.mainFrame());
    expect(embeddedFrame).toBeDefined();
    const appOrigin = new URL(authorizeUrls[0]).origin;
    const cookies = await canvasContext.cookies(appOrigin);
    expect(cookies.some((cookie) => cookie.name === "markdoc.embed-session")).toBe(true);
    expect(cookies.some((cookie) => cookie.name === "authjs.session-token")).toBe(false);
    // Since de84c79 the proxy scopes the frame-ancestors policy to the embedded document URL (`?embed=1`).
    const documentResponse = await embeddedFrame!.goto(`${appOrigin}/d/${documentId}?embed=1`);
    // Only the canvas shell may frame the document; it may frame the link card hosts (#2317) and play its own media, like any editor.
    const policy = directives(documentResponse?.headers()["content-security-policy"]);
    expect(Object.keys(policy).sort()).toEqual(["frame-ancestors", "frame-src", "media-src"]);
    expect(policy["frame-ancestors"]).toEqual([new URL(opened.url).origin]);
    expect(policy["frame-src"]).toEqual(expect.arrayContaining(["https://www.youtube-nocookie.com", "https://platform.twitter.com"]));
    expect(policy["frame-src"]).not.toContain("'self'");
    expect(policy["media-src"]).toEqual(["'self'", "blob:"]);
    await expect(editor.getByTestId("header")).toHaveAttribute("data-embed", "true");
    await expect(editor.getByTestId("storage-indicator")).toBeDisabled();
    // The editors mount on the client, so once they are visible the freshly navigated frame is hydrated and clicks land.
    await expect(editor.locator(".md-rich")).toBeVisible();
    await expect(editor.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });

    await editor.getByTestId("comments-toggle").click();
    await expect(editor.getByTestId("comments-panel")).toBeVisible();
    // The Copilot app sits in presence as an agent, so the `@` picker offers it as one that is here; the request made
    // from the embed shows up as a chip on the thread and in the popover's Requests section (Cancel included) — no
    // waiting placeholder and no "Connect an AI agent" while it is here.
    const stack = editor.getByTestId("presence");
    await expect(stack.locator('[data-testid="presence-avatar"][data-agent]')).toHaveCount(1);
    await editor.getByTestId("comment-document").click();
    const composer = editor.getByTestId("pending-comment").getByTestId("comment-composer");
    await expect(composer).toBeFocused();
    await composer.pressSequentially("@Cop");
    const option = editor.getByTestId("mention-suggestions").locator(`[data-testid="mention-option"][data-login="${owner.login}/Copilot-app"]`);
    await expect(option).toHaveCount(1);
    await option.click();
    await expect(composer).toHaveValue(`@${owner.login}/Copilot-app `);
    await expect(editor.getByTestId("composer-agent-row")).toBeVisible();
    await composer.pressSequentially("Tighten this");
    await editor.getByTestId("comment-submit").click();
    const thread = editor.getByTestId("comment-thread").filter({ hasText: "Tighten this" });
    await expect(thread.getByTestId("comment-request-chip")).toHaveAttribute("data-status", "open");
    await stack.click();
    const popover = editor.getByTestId("presence-popover");
    await expect(popover.getByTestId("presence-request")).toHaveCount(1);
    await expect(popover.getByTestId("presence-request")).toContainText("Tighten this");
    await expect(popover.getByTestId("presence-request-cancel")).toBeVisible();
    await expect(stack.getByTestId("presence-waiting")).toHaveCount(0);
    await expect(popover.getByTestId("connect-agent")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // #2647: the request is addressed to the canvas's own agent, and the canvas tools act as that agent, so the
    // whole claim → reply → complete round trip works without any other Markdoc key in the session.
    const listed = await (await owner.page.request.get(`/api/documents/${documentId}/requests`)).json() as { requests: { id: string; threadId: string | null; status: string }[] };
    const asked = listed.requests.find((item) => item.status === "open");
    expect(asked).toBeDefined();
    const tool = async (name: string, args: Record<string, unknown>) => {
      const result = await canvasTools.find((item) => item.name === name)!.handler(args);
      expect(result.resultType, `${name}: ${result.textResultForLlm}`).toBe("success");
      return result.textResultForLlm;
    };
    expect(await tool("markdoc_canvas_claim_request", { documentId, requestId: asked!.id })).toContain(`Claimed request ${asked!.id}`);
    expect(await tool("markdoc_canvas_read_document", { id: documentId })).toContain("Ship the bridge");
    await tool("markdoc_canvas_comment", { id: documentId, action: "reply", threadId: asked!.threadId, body: "Tightened.", requestId: asked!.id });
    expect(await tool("markdoc_canvas_complete_request", { documentId, requestId: asked!.id, summary: "Replied in the thread." })).toContain("is done");
    await expect(thread.getByTestId("comment-request-chip")).toHaveAttribute("data-status", "done");
    const elsewhere = await canvasTools.find((item) => item.name === "markdoc_canvas_read_document")!.handler({ id: "not-the-open-document" });
    expect(elsewhere.resultType).toBe("failure");

    // #2637: the editor reports where the user is to the shell, and the agent can move the view.
    const action = (name: string, input: Record<string, unknown> = {}) =>
      Promise.resolve(canvas!.actions.find((item) => item.name === name)!.handler({ instanceId: "e2e-canvas", input }));
    type ViewState = { available: boolean; documentId?: string; heading?: { text: string } | null; selection?: { from: number; to: number; text: string } | null };
    await expect.poll(async () => ((await action("get_view_state")) as ViewState).available).toBe(true);
    expect(await action("jump_to_heading", { heading: "goals" })).toMatchObject({ heading: { text: "Goals" } });
    await expect.poll(async () => ((await action("get_view_state")) as ViewState).heading?.text).toBe("Goals");
    const from = SOURCE.indexOf("Ship the bridge");
    await action("reveal_range", { from, to: from + "Ship the bridge".length, select: true });
    await expect.poll(async () => ((await action("get_view_state")) as ViewState).selection?.text).toBe("Ship the bridge");
    const view = (await action("get_view_state")) as ViewState & Record<string, unknown>;
    expect(view.documentId).toBe(documentId);
    expect(JSON.stringify(view)).not.toContain("Edit this document with Copilot");
    await expect(action("jump_to_heading", { heading: "Nowhere" })).rejects.toThrow(/heading/i);
    await editor.getByTestId("comments-toggle").click();
    await expect(editor.getByTestId("comments-panel")).toHaveCount(0);
    await action("show_comments");
    await expect(editor.getByTestId("comments-panel")).toBeVisible();
    await editor.getByTestId("comments-toggle").click();

    // A narrow side panel keeps every control on screen: mode and presence stay visible, the rest folds into one menu.
    for (const width of [900, 600, 500, 400]) {
      await page.setViewportSize({ width, height: 800 });
      const toolbar = editor.getByTestId("toolbar");
      if (width <= 600) {
        await expect(editor.getByTestId("tb-more")).toBeVisible();
        await expect(editor.getByTestId("embed-status")).toBeVisible();
      } else {
        await expect(editor.getByTestId("tb-more")).toHaveCount(0);
      }
      await expect(editor.getByTestId("mode-switcher")).toBeVisible();
      await expect(editor.getByTestId("presence")).toBeVisible();
      await expect(editor.getByTestId("tb-comment")).toBeVisible();
      expect(await toolbar.evaluate((el) => el.scrollWidth - el.clientWidth), `toolbar fits at ${width}px`).toBeLessThanOrEqual(1);
      const header = await editor.getByTestId("header").evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(header, `header fits at ${width}px`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: test.info().outputPath(`canvas-${width}.png`) });

      // #2644: the floating format bar never sits on top of Comments when it covers the editor (phone sheet, tablet overlay).
      await editor.locator(".md-rich p", { hasText: "Ship the bridge" }).dblclick({ position: { x: 12, y: 8 } });
      await expect(editor.getByTestId("selection-bubble")).toBeVisible();
      await action("show_comments");
      await expect(editor.getByTestId("comments-panel")).toBeVisible();
      await expect(editor.getByTestId("selection-bubble")).toBeHidden();
      await page.screenshot({ path: test.info().outputPath(`canvas-${width}-comments.png`) });
      await editor.getByTestId("comments-panel").getByRole("button", { name: "Close comments" }).click();
      await expect(editor.getByTestId("comments-panel")).toHaveCount(0);
    }
    await editor.getByTestId("tb-more").click();
    await expect(editor.getByTestId("tb-more-menu")).toBeVisible();
    await expect(editor.getByRole("menuitem", { name: /Table/ })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("canvas-400-menu.png") });
    await page.keyboard.press("Escape");
  } finally {
    await canvas?.onClose({ instanceId: "e2e-canvas" });
    // After the extension has let go of the document: revoking disconnects the token's collab sessions.
    if (connectedTokenId) await owner.page.request.delete(`/api/tokens/${connectedTokenId}`);
    await canvasContext.close();
    await owner.context.close();
  }
});
