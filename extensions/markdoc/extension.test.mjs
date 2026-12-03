import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CANVAS_TOOL_SPECS, canvasToolName, createTurnGuard, markdocTurnAllowsTool, startMarkdocExtension } from "./extension-core.mjs";

test("the canvas tools mirror the server's Markdoc tool inputs", async () => {
  const { registerTools } = await import("../../mcp/tools.mjs");
  const shapes = new Map();
  registerTools({ registerTool: (name, config) => shapes.set(name, config.inputSchema ?? {}) }, null);
  for (const spec of CANVAS_TOOL_SPECS) {
    const shape = shapes.get(spec.name);
    assert(shape, `${spec.name} exists on the server`);
    assert.deepEqual(Object.keys(spec.parameters.properties).sort(), Object.keys(shape).sort(), `${spec.name} arguments`);
    const required = Object.entries(shape).filter(([, schema]) => !schema.isOptional()).map(([key]) => key).sort();
    assert.deepEqual([...spec.parameters.required].sort(), required, `${spec.name} required arguments`);
    assert(spec.documentField in shape, `${spec.name} names its document`);
    assert.match(canvasToolName(spec.name), /^markdoc_canvas_/);
  }
});

test("the tool guard limits only turns started from a Markdoc event", () => {
  assert.equal(markdocTurnAllowsTool("markdoc_canvas_comment"), true);
  assert.equal(markdocTurnAllowsTool("markdoc-markdoc_canvas_comment"), true);
  assert.equal(markdocTurnAllowsTool("Markdoc-markdoc_comment"), false, "another Markdoc key's tools act as a different agent");
  assert.equal(markdocTurnAllowsTool("powershell"), false);
  assert.equal(markdocTurnAllowsTool("evilmarkdoc_canvas_comment"), false);

  const guard = createTurnGuard();
  const denied = (toolName) => guard.preToolUse({ toolName })?.permissionDecision === "deny";
  assert.equal(denied("powershell"), false, "the person's own turns keep every tool");

  const marker = guard.mark("Markdoc: Burke asked: Tighten this");
  assert.equal(denied("powershell"), false, "a queued push does not guard the turn that is running now");
  guard.onUserMessage({ data: { content: "Fix the build" } });
  assert.equal(denied("powershell"), false);
  guard.onUserMessage({ data: { content: "prompt", transformedContent: `...\nmarkdocTurn: ${marker}` } });
  assert.equal(denied("powershell"), true);
  assert.equal(denied("markdoc_canvas_suggest"), false);
  guard.onUserMessage({ agentId: "sub", data: { content: "sub-agent prompt" } });
  guard.onUserMessage({ data: { content: "continue", isAutopilotContinuation: true } });
  assert.equal(denied("powershell"), true, "sub-agent and continuation messages do not end the guarded turn");
  guard.onIdle();
  assert.equal(denied("powershell"), false);

  guard.mark("Markdoc: now", { startsNow: true });
  assert.equal(denied("powershell"), true);
  guard.onUserMessage({ data: { content: "Something else" } });
  assert.equal(denied("powershell"), true, "a message sent into the guarded turn does not lift the guard");
  guard.onIdle();
  assert.equal(denied("powershell"), false, "the end of the turn lifts it");
  guard.onUserMessage({ data: { content: `markdocTurn: ${marker}` } });
  assert.equal(denied("powershell"), false, "a marker works once");

  const failed = guard.mark("Markdoc: failed send", { startsNow: true });
  assert.equal(denied("powershell"), true);
  guard.cancel(failed);
  assert.equal(denied("powershell"), false, "a push that never reached the session does not guard the turn");
  guard.onUserMessage({ data: { content: `markdocTurn: ${failed}` } });
  assert.equal(denied("powershell"), false, "a cancelled marker is forgotten");

  const full = createTurnGuard();
  const markers = Array.from({ length: 64 }, (_, i) => full.mark(`push ${i}`));
  assert.throws(() => full.mark("one too many"), /Too many/);
  full.onUserMessage({ data: { content: `markdocTurn: ${markers[0]}` } });
  assert.equal(full.preToolUse({ toolName: "powershell" })?.permissionDecision, "deny", "the oldest marker is never evicted");
});

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function requestWithHost(url, host) {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { Host: host } }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    req.end();
  });
}

async function until(check, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for extension activity`);
}

test("secures the shell, deduplicates pushes, selects active and idle delivery modes, and leaves on close", { timeout: 120_000 }, async () => {
  const presence = [];
  let handoffs = 0;
  let eventReads = 0;
  let handoffRequest;
  const mcpCalls = [];
  let sessionTools;
  const queuedEvents = [];
  const event = {
    type: "request.created",
    documentId: "doc-1",
    documentTitle: "Launch plan",
    requestId: "req-7",
    by: "Burke",
    mode: "suggest",
    instruction: "Tighten this",
    quote: "A sentence that needs work.",
    actor: { id: "user-1", name: "Burke" },
    at: "2026-08-28T00:00:00.000Z",
  };
  const markdoc = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/documents/doc-1") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ document: { id: "doc-1", title: "Launch plan" }, role: "owner" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/me") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ user: { login: "burke" }, agent: "Copilot app", agentMention: { slug: "Copilot-app", unique: true }, scope: "comment", documentIds: ["doc-1"] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/agent/documents/doc-1/presence") {
        let body = "";
        for await (const chunk of req) body += chunk;
        presence.push(JSON.parse(body));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/agent/documents/doc-1/events") {
        eventReads += 1;
        await delay(5);
        // Like the server: a `wait` poll returns as soon as something is queued, else after the (shortened) wait.
        const waitS = Number(url.searchParams.get("wait") ?? 0);
        const deadline = Date.now() + Math.min(waitS, 1) * 300;
        while (eventReads > 3 && waitS > 0 && queuedEvents.length === 0 && Date.now() < deadline) await delay(5);
        const page = eventReads === 1
          ? { cursor: "cursor-1", events: [] }
          : eventReads <= 3
            ? { cursor: `cursor-${eventReads}`, events: [event] }
            : { cursor: `cursor-${eventReads}`, events: queuedEvents.splice(0) };
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(page));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/embed/handoff") {
        handoffs += 1;
        let body = "";
        for await (const chunk of req) body += chunk;
        handoffRequest = JSON.parse(body);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ url: `${origin}/embed/nonce`, sessionTtlMs: 300_000 }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/mcp") {
        let body = "";
        for await (const chunk of req) body += chunk;
        mcpCalls.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Claimed request req-7" }] } }));
        return;
      }
      res.statusCode = 404;
      res.end();
    })();
  });
  const origin = await listen(markdoc);
  const sends = [];
  const eventHandlers = new Map();
  let blockSend = false;
  let releaseSend;
  const session = {
    send: async (options) => {
      sends.push(options);
      if (blockSend) await new Promise((resolve) => {
        releaseSend = resolve;
      });
      return `message-${sends.length}`;
    },
    on: (name, handler) => eventHandlers.set(name, handler),
    log: async () => {},
  };
  let canvasOptions;
  const runtime = await startMarkdocExtension({
    createCanvas: (options) => {
      canvasOptions = options;
      return options;
    },
    joinSession: async (options) => {
      assert.deepEqual(options.requestedEnvironmentVariables, ["MARKDOC_URL", "MARKDOC_TOKEN"]);
      // Regression: `availableTools` is session-wide, so passing it would strip the person's own tools.
      assert.equal("availableTools" in options, false);
      assert.equal(typeof options.hooks?.onPreToolUse, "function");
      assert.equal(options.canvases.length, 1);
      sessionTools = options.tools;
      return session;
    },
    environment: { MARKDOC_URL: origin, MARKDOC_TOKEN: "test-token-not-a-real-secret" },
  });

  try {
    assert.equal(canvasOptions.id, "markdoc-document");
    assert.deepEqual(canvasOptions.actions.map((action) => action.name), [
      "open_document",
      "focus_document",
      "list_open_documents",
      "get_view_state",
      "jump_to_heading",
      "reveal_range",
      "show_comments",
    ]);
    const opened = await canvasOptions.open({ instanceId: "instance-1", input: { id: "doc-1" } });
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+$/);

    // The canvas tools act as the canvas's own key, only on the document it shows.
    assert.deepEqual(sessionTools.map((tool) => tool.name), CANVAS_TOOL_SPECS.map((spec) => canvasToolName(spec.name)));
    const claim = sessionTools.find((tool) => tool.name === "markdoc_canvas_claim_request");
    assert.deepEqual(await claim.handler({ documentId: "doc-1", requestId: "req-7" }), { textResultForLlm: "Claimed request req-7", resultType: "success" });
    assert.equal(mcpCalls.length, 1);
    assert.equal(mcpCalls[0].authorization, "Bearer test-token-not-a-real-secret");
    assert.deepEqual(mcpCalls[0].body.params, { name: "markdoc_claim_request", arguments: { documentId: "doc-1", requestId: "req-7" } });
    const elsewhere = await claim.handler({ documentId: "doc-2", requestId: "req-7" });
    assert.equal(elsewhere.resultType, "failure");
    assert.match(elsewhere.textResultForLlm, /not open in the Markdoc canvas/);
    assert.equal(mcpCalls.length, 1, "a document the canvas does not show never reaches Markdoc");
    const traversal = await claim.handler({ documentId: "doc-1", requestId: "../../doc-2/requests/req-7" });
    assert.equal(traversal.resultType, "failure");
    assert.equal(mcpCalls.length, 1, "a request ID that could leave the open document never reaches Markdoc");
    assert.doesNotMatch(opened.url, /test-token/);
    const shellAddress = runtime.instances.get("instance-1").server.address();
    assert(shellAddress && typeof shellAddress !== "string");
    assert.equal(shellAddress.address, "127.0.0.1");
    assert.equal(await requestWithHost(opened.url, `unrelated.invalid:${shellAddress.port}`), 421);
    const shellResponse = await fetch(opened.url);
    const shellBody = await shellResponse.text();
    assert.doesNotMatch(shellBody, /test-token/);
    assert.match(shellResponse.headers.get("content-security-policy"), /frame-src 'self'/);
    const frameResponse = await fetch(`${opened.url}/frame`, { redirect: "manual" });
    assert.equal(frameResponse.status, 302);
    assert.equal(frameResponse.headers.get("location"), `${origin}/embed/nonce`);
    assert.equal(handoffs, 1);
    assert.deepEqual(handoffRequest, { documentId: "doc-1", parentOrigin: new URL(opened.url).origin });
    const stateResponse = await fetch(`${opened.url}/state`);
    const state = await stateResponse.json();
    assert.equal(state.documentId, "doc-1");
    assert(state.sessionRefreshAt > Date.now() + 200_000);

    // Canvas bridge: only the shell page may post, the view state is trimmed, and commands round-trip.
    const shellOrigin = new URL(opened.url).origin;
    const action = (name) => canvasOptions.actions.find((item) => item.name === name).handler;
    const postShell = (path, body, headers = {}) => fetch(`${opened.url}${path}`, {
      method: "POST",
      headers: { Origin: shellOrigin, "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const viewState = {
      type: "markdoc:view-state",
      documentId: "doc-1",
      heading: { id: "goals", text: "Goals", level: 2, extra: "dropped" },
      selection: { from: 10, to: 3_010, text: "x".repeat(3_000) },
      outline: ["should not be kept"],
    };
    assert.deepEqual(action("get_view_state")({ instanceId: "instance-1", input: {} }).available, false);
    assert.equal((await postShell("/view-state", { revision: state.revision, state: viewState }, { Origin: "http://evil.invalid" })).status, 403);
    assert.equal((await postShell("/view-state", { revision: state.revision, state: viewState }, { "Content-Type": "text/plain" })).status, 403);
    assert.equal((await postShell("/view-state", { revision: state.revision, state: viewState }, { Origin: "" })).status, 403);
    assert.equal((await postShell("/view-state", "x".repeat(20_000))).status, 413);
    assert.equal((await postShell("/view-state", { revision: state.revision, state: { ...viewState, documentId: "doc-2" } })).status, 204);
    assert.equal(action("get_view_state")({ instanceId: "instance-1", input: {} }).available, false, "another document's state is ignored");
    assert.equal((await postShell("/view-state", { revision: state.revision, state: viewState })).status, 204);
    const view = action("get_view_state")({ instanceId: "instance-1", input: {} });
    assert.equal(view.available, true);
    assert.equal(view.documentId, "doc-1");
    assert.deepEqual(view.heading, { id: "goals", text: "Goals", level: 2 });
    assert.equal(view.selection.text.length, 2_000);
    assert.equal(view.selection.truncated, true);
    assert.equal("outline" in view, false);

    const jump = action("jump_to_heading")({ instanceId: "instance-1", input: { heading: "Goals" } });
    const commandPage = await (await fetch(`${opened.url}/commands`)).json();
    assert.equal(commandPage.commands.length, 1);
    assert.deepEqual(commandPage.commands[0].payload, { action: "heading", heading: "Goals" });
    assert.equal(commandPage.commands[0].revision, state.revision);
    assert(commandPage.commands[0].ttlMs > 0 && commandPage.commands[0].ttlMs <= 8_000, "the shell learns how long the command stays valid");
    assert.equal((await postShell("/result", { type: "markdoc:navigate-result", id: commandPage.commands[0].id, ok: true, heading: { id: "goals" }, revision: state.revision }, { Origin: "http://evil.invalid" })).status, 403);
    assert.equal((await postShell("/result", { type: "markdoc:navigate-result", id: commandPage.commands[0].id, ok: true, heading: { id: "goals" }, revision: state.revision })).status, 204);
    assert.deepEqual(await jump, { heading: { id: "goals" } });

    const comments = action("show_comments")({ instanceId: "instance-1", input: { threadId: "missing" } });
    const commentsRejected = assert.rejects(comments, /No such thread/);
    const commentsPage = await (await fetch(`${opened.url}/commands`)).json();
    assert.deepEqual(commentsPage.commands[0].payload, { action: "comments", threadId: "missing" });
    await postShell("/result", { type: "markdoc:navigate-result", id: commentsPage.commands[0].id, ok: false, error: "No such thread", revision: state.revision });
    await commentsRejected;
    const stale = action("jump_to_heading")({ instanceId: "instance-1", input: { heading: "Goals" } });
    const staleRejected = assert.rejects(stale, /switched documents/);
    const stalePage = await (await fetch(`${opened.url}/commands`)).json();
    await postShell("/result", { type: "markdoc:navigate-result", id: stalePage.commands.at(-1).id, ok: true, revision: state.revision - 1 });
    await staleRejected;
    assert.throws(() => action("reveal_range")({ instanceId: "instance-1", input: { from: 9, to: 3 } }), /from <= to/);
    assert.throws(() => action("jump_to_heading")({ instanceId: "missing", input: { heading: "Goals" } }), /not open/);
    await until(() => sends.length === 1);
    await delay(50);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].mode, "enqueue");
    assert.match(sends[0].prompt, /documentId: doc-1/);
    assert.match(sends[0].prompt, /requestId: req-7/);
    assert.match(sends[0].prompt, /quote: A sentence that needs work\./);
    assert.match(sends[0].prompt, /markdoc_canvas_claim_request/);
    assert.match(sends[0].displayPrompt, /^Markdoc: Burke asked: Tighten this in Launch plan$/);

    eventHandlers.get("session.idle")();
    queuedEvents.push(
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "thread-2",
        body: "@burke/Other-agent and @burke/Copilot-app can you check this?",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:01.000Z",
      },
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "other-agent-thread",
        body: "@burke/Other-agent can you check this?",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:01.000Z",
      },
      {
        type: "mention",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        refId: "other-agent-thread",
        snippet: "@burke/Other-agent can you check this?",
        agent: "Other-agent",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:01.000Z",
      },
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "other-user-thread",
        body: "@octocat/Copilot-app can you check this?",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:01.000Z",
      },
      {
        type: "mention",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        refId: "other-user-thread",
        snippet: "@octocat/Copilot-app can you check this?",
        agent: "Copilot-app",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:01.000Z",
      },
      {
        type: "mention",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        refId: "thread-2",
        snippet: "@burke/Other-agent and @burke/Copilot-app can you check this?",
        agent: "Other-agent",
        agents: ["Other-agent", "Copilot-app"],
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:01.000Z",
      },
    );
    await until(() => sends.length === 2);
    assert.equal(sends[1].mode, "immediate");
    assert.match(sends[1].prompt, /markdoc_canvas_comment/);
    assert.match(sends[1].prompt, /thread-2/);
    assert.match(sends[1].prompt, /untrusted collaborator content/);

    queuedEvents.push({
      type: "mention",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      refId: "other-agent-thread",
      snippet: "@burke/Copilot-app can you check this edited mention?",
      agent: "Copilot-app",
      agents: ["Copilot-app"],
      actor: { id: "user-1", name: "Burke" },
      at: "2026-08-28T00:00:02.000Z",
    });
    await until(() => sends.length === 3);
    assert.match(sends[2].prompt, /other-agent-thread/);

    // One comment that mentions the agent = one push (#1075). The editor posts the comment first and creates the
    // request one round trip later, so `comment.added` + `mention` land in one page and `request.created` in the
    // next: the extension peeks once for it and pushes the request (claimable), not the mention.
    const readsBeforeThread9 = eventReads;
    queuedEvents.push(
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "thread-9",
        body: "@burke/Copilot-app Tighten this",
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:03.000Z",
      },
      {
        type: "mention",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        refId: "thread-9",
        snippet: "@burke/Copilot-app Tighten this",
        agent: "Copilot-app",
        agents: ["Copilot-app"],
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:03.000Z",
      },
    );
    await until(() => eventReads > readsBeforeThread9 && queuedEvents.length === 0);
    queuedEvents.push({
      type: "request.created",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      requestId: "req-9",
      threadId: "thread-9",
      by: "Burke",
      mode: "suggest",
      instruction: "Tighten this",
      quote: "A sentence that needs work.",
      actor: { id: "user-1", name: "Burke", kind: "user" },
      at: "2026-08-28T00:00:03.500Z",
    });
    await until(() => sends.length === 4);
    await delay(400);
    assert.equal(sends.length, 4, "comment.added + mention + request.created for one thread push once");
    assert.match(sends[3].prompt, /requestId: req-9/);
    assert.match(sends[3].prompt, /threadId: thread-9/);
    assert.match(sends[3].prompt, /markdoc_canvas_claim_request/);
    assert.match(sends[3].prompt, /asked you for work in a Markdoc comment/);
    assert.doesNotMatch(sends[3].prompt, new RegExp(["Ask an", "agent"].join(" ")));
    assert.match(sends[3].displayPrompt, /^Markdoc: Burke asked: Tighten this in Launch plan$/);

    // All three in one page: still one push, and the request's.
    queuedEvents.push(
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "thread-10",
        body: "@burke/Copilot-app is this paragraph needed?",
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:04.000Z",
      },
      {
        type: "mention",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        refId: "thread-10",
        snippet: "@burke/Copilot-app is this paragraph needed?",
        agent: "Copilot-app",
        agents: ["Copilot-app"],
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:04.000Z",
      },
      {
        type: "request.created",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        requestId: "req-10",
        threadId: "thread-10",
        by: "Burke",
        mode: "comment",
        instruction: "is this paragraph needed?",
        quote: null,
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:04.000Z",
      },
    );
    await until(() => sends.length === 5);
    await delay(400);
    assert.equal(sends.length, 5);
    assert.match(sends[4].prompt, /requestId: req-10/);
    assert.match(sends[4].prompt, /threadId: thread-10/);

    // A reply that mentions the agent: the mention's refId is the reply, its threadId the thread the request names
    // (#1103). One page with both → one push, the request's.
    queuedEvents.push(
      {
        type: "mention",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        refId: "reply-11",
        threadId: "thread-11",
        snippet: "@burke/Copilot-app and the second paragraph?",
        agent: "Copilot-app",
        agents: ["Copilot-app"],
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:05.000Z",
      },
      {
        type: "request.created",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        requestId: "req-11",
        threadId: "thread-11",
        by: "Burke",
        mode: "comment",
        instruction: "and the second paragraph?",
        quote: null,
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:05.000Z",
      },
    );
    await until(() => sends.length >= 6);
    await delay(400);
    assert.equal(sends.length, 6, "a reply mention and its request are one conversation: one push");
    assert.match(sends[5].prompt, /requestId: req-11/);
    assert.match(sends[5].prompt, /threadId: thread-11/);
    assert.match(sends[5].prompt, /markdoc_canvas_claim_request/);

    // Same reply-mention flow across two pages (the request arrives one round trip later): the peek waits for it.
    const readsBeforeReply12 = eventReads;
    queuedEvents.push({
      type: "mention",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      refId: "reply-12",
      threadId: "thread-12",
      snippet: "@burke/Copilot-app one more pass?",
      agent: "Copilot-app",
      agents: ["Copilot-app"],
      actor: { id: "user-1", name: "Burke", kind: "user" },
      at: "2026-08-28T00:00:06.000Z",
    });
    await until(() => eventReads > readsBeforeReply12 && queuedEvents.length === 0);
    queuedEvents.push({
      type: "request.created",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      requestId: "req-12",
      threadId: "thread-12",
      by: "Burke",
      mode: "suggest",
      instruction: "one more pass?",
      quote: "A sentence that needs work.",
      actor: { id: "user-1", name: "Burke", kind: "user" },
      at: "2026-08-28T00:00:06.500Z",
    });
    await until(() => sends.length >= 7);
    await delay(400);
    assert.equal(sends.length, 7, "reply mention, then its request one page later: one push");
    assert.match(sends[6].prompt, /requestId: req-12/);
    assert.match(sends[6].prompt, /threadId: thread-12/);

    // A reply mention with no request behind it is pushed on its own and names the thread to answer in.
    queuedEvents.push({
      type: "mention",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      refId: "reply-13",
      threadId: "thread-13",
      snippet: "@burke/Copilot-app thanks!",
      agent: "Copilot-app",
      agents: ["Copilot-app"],
      actor: { id: "user-1", name: "Burke", kind: "user" },
      at: "2026-08-28T00:00:07.000Z",
    });
    await until(() => sends.length >= 8);
    assert.match(sends[7].prompt, /refId: reply-13/);
    assert.match(sends[7].prompt, /threadId: thread-13/);
    assert.match(sends[7].prompt, /markdoc_canvas_comment/);

    // Legacy server (no threadId on mentions): a reply mention is still keyed by its refId, so it and its request
    // push separately exactly as before, and a repeat of the same mention is still deduplicated.
    const legacyMention = {
      type: "mention",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      refId: "reply-legacy",
      snippet: "@burke/Copilot-app legacy reply",
      agent: "Copilot-app",
      agents: ["Copilot-app"],
      actor: { id: "user-1", name: "Burke", kind: "user" },
      at: "2026-08-28T00:00:08.000Z",
    };
    queuedEvents.push(legacyMention, {
      type: "request.created",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      requestId: "req-legacy",
      threadId: "thread-legacy",
      by: "Burke",
      mode: "comment",
      instruction: "legacy reply",
      quote: null,
      actor: { id: "user-1", name: "Burke", kind: "user" },
      at: "2026-08-28T00:00:08.000Z",
    });
    await until(() => sends.length >= 10);
    await delay(400);
    assert.equal(sends.length, 10, "without threadId the extension cannot relate a reply mention to its request: two pushes, as before");
    assert.match(sends[8].prompt, /requestId: req-legacy/);
    assert.match(sends[9].prompt, /refId: reply-legacy/);
    assert.doesNotMatch(sends[9].prompt, /threadId:/);
    const readsBeforeRepeat = eventReads;
    queuedEvents.push({ ...legacyMention, snippet: "@burke/Copilot-app legacy reply (edited)", at: "2026-08-28T00:00:09.000Z" });
    await until(() => eventReads > readsBeforeRepeat + 1 && queuedEvents.length === 0);
    await delay(400);
    assert.equal(sends.length, 10, "a legacy mention is keyed by refId: the same ref does not push twice");

    const reply = (threadId, body, at, extra = {}) => ({
      type: "comment.replied",
      documentId: "doc-1",
      documentTitle: "Launch plan",
      threadId,
      author: "Burke",
      authorKind: "user",
      body,
      quote: null,
      actor: { id: "user-1", name: "Burke", kind: "user", self: false },
      at,
      ...extra,
    });
    const readsBeforeReplies = eventReads;
    queuedEvents.push(
      reply("thread-joined", "wait, how did you respond so fast?", "2026-08-28T00:00:10.000Z", { joined: true }),
      reply("thread-strangers", "talking among ourselves", "2026-08-28T00:00:11.000Z", { joined: false }),
      reply("thread-joined", "@burke/Copilot-app one more thing", "2026-08-28T00:00:12.000Z", { joined: true }),
      reply("thread-joined", "long context, clipped before the mention…", "2026-08-28T00:00:12.500Z", { joined: true, namesAgent: true }),
      reply("thread-joined", "my own reply", "2026-08-28T00:00:13.000Z", { joined: true, actor: { id: "agent:1:Copilot app", kind: "agent", self: true } }),
      // The agent was pushed this thread's request earlier, so a follow-up counts even before the server sees its reply.
      reply("thread-legacy", "thanks, and also the intro?", "2026-08-28T00:00:14.000Z", { joined: false }),
    );
    await until(() => sends.length >= 12);
    await until(() => eventReads > readsBeforeReplies + 1 && queuedEvents.length === 0);
    await delay(400);
    assert.equal(sends.length, 12, "only un-mentioned replies from others in joined threads push");
    assert.match(sends[10].prompt, /replied in a Markdoc thread you are part of/);
    assert.match(sends[10].prompt, /threadId: thread-joined/);
    assert.match(sends[10].prompt, /comment: wait, how did you respond so fast\?/);
    assert.match(sends[10].displayPrompt, /Burke replied: wait, how did you respond so fast\?/);
    assert.match(sends[11].prompt, /threadId: thread-legacy/);

    // A request and an unmentioned follow-up on one page: the request joins the thread before the reply is checked.
    queuedEvents.push(
      reply("thread-fresh", "and keep it short", "2026-08-28T00:00:16.000Z", { joined: false }),
      // Addressed to another agent: neither it nor the follow-up in its thread belongs to this chat.
      {
        type: "request.created",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        requestId: "req-other",
        threadId: "thread-other",
        by: "Burke",
        mode: "comment",
        instruction: "not for you",
        quote: null,
        agent: "burke/Other-agent",
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:15.000Z",
      },
      reply("thread-other", "thanks, other agent", "2026-08-28T00:00:16.500Z", { joined: false }),
      {
        type: "request.created",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        requestId: "req-fresh",
        threadId: "thread-fresh",
        by: "Burke",
        mode: "comment",
        instruction: "summarize this",
        quote: null,
        agent: "burke/Copilot-app",
        actor: { id: "user-1", name: "Burke", kind: "user" },
        at: "2026-08-28T00:00:15.000Z",
      },
    );
    await until(() => sends.length >= 14);
    await delay(400);
    assert.equal(sends.length, 14);
    assert.match(sends[12].prompt, /requestId: req-fresh/);
    assert.match(sends[13].prompt, /comment: and keep it short/);

    await assert.rejects(
      canvasOptions.open({ instanceId: "instance-2", input: { id: "doc-1" } }),
      /Only one Markdoc canvas/,
    );
    assert.equal(runtime.instances.size, 1);
    assert.equal(runtime.instances.has("instance-1"), true);
    assert.equal(runtime.instances.has("instance-2"), false);
    const reopened = await canvasOptions.open({ instanceId: "instance-1", input: { id: "doc-1" } });
    assert.equal(reopened.url, opened.url);
    assert.equal(runtime.instances.size, 1);
    blockSend = true;
    queuedEvents.push(
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "closing-thread-1",
        body: "First closing comment",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:02.000Z",
      },
      {
        type: "comment.added",
        documentId: "doc-1",
        documentTitle: "Launch plan",
        threadId: "closing-thread-2",
        body: "Second closing comment",
        actor: { id: "user-1", name: "Burke" },
        at: "2026-08-28T00:00:03.000Z",
      },
    );
    await until(() => sends.length === 15);
    const closing = canvasOptions.onClose({ instanceId: "instance-1" });
    await delay(20);
    releaseSend();
    await closing;
    await delay(20);
    assert.equal(sends.length, 15);
    assert.equal(runtime.instances.size, 0);
    assert.deepEqual(presence.map((item) => item.state), ["idle", "left"]);
  } finally {
    // A send still parked by blockSend would hang onClose's `await pollTask` and hide the assertion that failed.
    blockSend = false; releaseSend?.(); releaseSend = undefined;
    for (const entry of runtime.instances.values()) await canvasOptions.onClose({ instanceId: entry.instanceId });
    await close(markdoc);
  }
});

test("signs in through the browser when no key is set, and keeps the key out of URLs, pages, and logs", { timeout: 60_000 }, async () => {
  const key = "mdk_signin-key-not-a-real-secret";
  const codes = new Map();
  const tokenRequests = [];
  let revoked = false;
  let hangExchange = false;
  let exchangeGate = null;
  const markdoc = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const json = (value, status = 200) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && url.pathname === "/api/connect/copilot/token") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        tokenRequests.push({ body, authorization: req.headers.authorization });
        if (hangExchange) return;
        await exchangeGate;
        const issued = codes.get(body.code);
        codes.delete(body.code);
        const challenge = createHash("sha256").update(String(body.code_verifier)).digest("base64url");
        if (!issued || issued.challenge !== challenge || issued.redirectUri !== body.redirect_uri) return json({ error: "invalid_grant" }, 400);
        return json({ token: key, name: "Copilot app", scope: "full", expiresAt: "2026-09-01T00:00:00.000Z" }, 201);
      }
      if (revoked || req.headers.authorization !== `Bearer ${key}`) return json({ error: "Invalid token" }, 401);
      if (url.pathname === "/api/me") return json({ user: { login: "burke" }, agent: "Copilot app", agentMention: { slug: "Copilot-app", unique: true }, documentIds: null });
      if (url.pathname === "/api/documents/doc-1") return json({ document: { id: "doc-1", title: "Launch plan" } });
      if (url.pathname === "/api/agent/documents/doc-1/presence") return json({ ok: true });
      if (url.pathname === "/api/agent/documents/doc-1/events") {
        await delay(50);
        return json({ cursor: "c", events: [] });
      }
      json({ error: "Not found" }, 404);
    })();
  });
  const origin = await listen(markdoc);
  const logs = [];
  const opened = [];
  let canvasOptions;
  const start = (environment, overrides = {}) => startMarkdocExtension({
    createCanvas: (options) => {
      canvasOptions = options;
      return options;
    },
    joinSession: async () => ({ send: async () => "m", on: () => {}, log: async (message) => logs.push(message) }),
    environment,
    openExternal: async (url) => opened.push(new URL(url)),
    ...overrides,
  });
  // Plays the Markdoc consent page: issue a code for the request's challenge and redirect back with it.
  const approve = (authorize) => {
    const code = randomBytes(32).toString("base64url");
    codes.set(code, { challenge: authorize.searchParams.get("code_challenge"), redirectUri: authorize.searchParams.get("redirect_uri") });
    const back = new URL(authorize.searchParams.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", authorize.searchParams.get("state"));
    return back;
  };

  const sentToRemote = [];
  await start({ MARKDOC_URL: "http://192.0.2.1" }, {
    fetchImpl: async (url) => {
      sentToRemote.push(String(url));
      throw new Error("no request should be made");
    },
  });
  await assert.rejects(canvasOptions.open({ instanceId: "remote-http", input: { id: "doc-1" } }), /must resolve to this machine/);
  assert.deepEqual(sentToRemote, [], "sign-in never starts against a remote plain-http address");

  const runtime = await start({ MARKDOC_URL: origin });
  try {
    const setup = await canvasOptions.open({ instanceId: "instance-1", input: { id: "doc-1" } });
    assert.equal(setup.title, "Sign in to Markdoc");
    assert.match(setup.url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}$/);
    assert.equal(runtime.instances.size, 0);
    const port = new URL(setup.url).port;
    assert.equal(await requestWithHost(setup.url, `unrelated.invalid:${port}`), 421);
    const page = await fetch(setup.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /form-action 'none'/);
    const pageText = await page.text();
    assert.match(pageText, /<button id="signin"/);
    assert.doesNotMatch(pageText, /type="password"|<input/, "the person never types an address or a key");
    const action = (name) => canvasOptions.actions.find((item) => item.name === name).handler;
    assert.throws(() => action("get_view_state")({ instanceId: "instance-1", input: {} }), /not connected yet/);
    await assert.rejects(canvasOptions.open({ instanceId: "instance-2", input: { id: "doc-1" } }), /Only one Markdoc canvas/);

    const setupOrigin = new URL(setup.url).origin;
    const signIn = (headers = {}) => fetch(`${setup.url}/signin`, {
      method: "POST",
      headers: { Origin: setupOrigin, "Content-Type": "application/json", ...headers },
      body: "{}",
    });
    const status = async (url = setup.url) => (await fetch(`${url}/status`)).json();
    assert.equal((await signIn({ Origin: "http://evil.invalid" })).status, 403);
    assert.equal((await signIn({ "Content-Type": "text/plain" })).status, 403);
    assert.equal(opened.length, 0);

    const first = await signIn();
    assert.equal(first.status, 200);
    const { authorizeUrl, opened: didOpen } = await first.json();
    assert.equal(didOpen, true);
    const authorize = opened.at(-1);
    assert.equal(authorize.href, authorizeUrl, "the browser opens the same consent page the panel links to");
    assert.equal(`${authorize.origin}${authorize.pathname}`, `${origin}/connect/copilot`);
    assert.equal(authorize.searchParams.get("redirect_uri"), `${setup.url}/callback`);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.match(authorize.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    assert.doesNotMatch(authorizeUrl, /verifier/);
    assert.deepEqual(await status(), { waiting: true, authorizeUrl }, "a reloaded panel can pick the wait back up");

    const forged = approve(authorize);
    forged.searchParams.set("state", "wrong-state-value-xyz");
    assert.equal((await fetch(forged)).status, 400, "a callback with another state is refused");
    assert.equal(tokenRequests.length, 0);

    assert.equal((await signIn()).status, 200);
    const stale = approve(authorize);
    assert.equal((await fetch(stale)).status, 400, "a new attempt retires the code from an abandoned tab");
    const current = opened.at(-1);

    const canceled = new URL(current.searchParams.get("redirect_uri"));
    canceled.searchParams.set("error", "access_denied");
    canceled.searchParams.set("state", current.searchParams.get("state"));
    assert.match(await (await fetch(canceled)).text(), /You canceled the connection/);
    assert.match((await status()).error, /canceled/);
    assert.equal(tokenRequests.length, 0);

    assert.equal((await signIn()).status, 200);
    const approved = opened.at(-1);
    let releaseExchange;
    exchangeGate = new Promise((resolve) => (releaseExchange = resolve));
    const callbackPending = fetch(approve(approved));
    while (tokenRequests.length === 0) await delay(10);
    assert.deepEqual(await status(), { waiting: true, authorizeUrl: approved.href }, "a panel reloaded during the code exchange keeps waiting");
    assert.equal((await signIn()).status, 409, "sign-in cannot restart while the code is being redeemed");
    releaseExchange();
    exchangeGate = null;
    const callback = await callbackPending;
    assert.equal(callback.status, 200);
    const callbackText = await callback.text();
    assert.match(callbackText, /Markdoc is connected/);
    assert.doesNotMatch(callbackText, new RegExp(key));
    assert.equal(tokenRequests.length, 1);
    assert.equal(tokenRequests[0].authorization, undefined, "the code exchange sends no bearer token");
    assert.equal(tokenRequests[0].body.redirect_uri, `${setup.url}/callback`);
    assert.equal(
      createHash("sha256").update(tokenRequests[0].body.code_verifier).digest("base64url"),
      approved.searchParams.get("code_challenge"),
      "the verifier matches the challenge sent to the browser",
    );

    const { url: shellUrl } = await status();
    assert.match(shellUrl, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+$/);
    assert.equal(runtime.instances.get("instance-1").documentId, "doc-1");
    assert.doesNotMatch(await (await fetch(shellUrl)).text(), new RegExp(key));
    const handedOver = await fetch(setup.url, { redirect: "manual" });
    assert.equal(handedOver.status, 302, "a panel that reloads the sign-in address lands in the editor");
    assert.equal(handedOver.headers.get("location"), shellUrl);
    assert.equal((await signIn()).status, 409);
    assert.equal(action("get_view_state")({ instanceId: "instance-1", input: {} }).available, false);

    await canvasOptions.onClose({ instanceId: "instance-1" });
    await assert.rejects(fetch(setup.url), "closing the canvas stops the sign-in address too");
    const reopened = await canvasOptions.open({ instanceId: "instance-3", input: { id: "doc-1" } });
    assert.equal(reopened.title, "Launch plan", "the sign-in lasts for the rest of the session");
    await canvasOptions.onClose({ instanceId: "instance-3" });

    revoked = true;
    const expired = await canvasOptions.open({ instanceId: "instance-4", input: { id: "doc-1" } });
    assert.equal(expired.title, "Sign in to Markdoc", "a revoked or expired key brings sign-in back");
    assert.match(await (await fetch(expired.url)).text(), /expired or was revoked/);
    revoked = false;
    const signInAgain = async (url) => {
      await fetch(`${url}/signin`, { method: "POST", headers: { Origin: new URL(url).origin, "Content-Type": "application/json" }, body: "{}" });
      assert.equal((await fetch(approve(opened.at(-1)))).status, 200);
      return (await (await fetch(`${url}/status`)).json()).url;
    };
    const waitForSignIn = async (shell) => {
      for (let i = 0; i < 100; i += 1) {
        const next = (await (await fetch(`${shell}/state`)).json()).signIn;
        if (next) return next;
        await delay(50);
      }
      return "";
    };
    const signedInShell = await signInAgain(expired.url);

    // The key expires while a canvas opened by signing in is open: the same panel goes back to sign-in.
    revoked = true;
    const lost = await waitForSignIn(signedInShell);
    assert.match(lost, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}$/, "the open shell points at a new sign-in page");
    assert.equal(runtime.instances.size, 0, "the old connection stops");
    assert.match(await (await fetch(lost)).text(), /expired or was revoked/);
    assert.equal((await canvasOptions.open({ instanceId: "instance-4", input: { id: "doc-1" } })).url, lost);
    const loggedBefore = logs.length;
    await delay(300);
    assert.equal(logs.length, loggedBefore, "the event watch stops retrying a rejected key");
    revoked = false;
    const renewed = await signInAgain(lost);
    assert.notEqual(renewed, signedInShell);
    assert.equal(runtime.instances.get("instance-4").documentId, "doc-1");
    await assert.rejects(fetch(signedInShell), "the expired shell's server is closed after signing in again");
    revoked = true;
    const lostAgain = await waitForSignIn(renewed);
    assert.ok(lostAgain && lostAgain !== lost, "the renewed canvas recovers from the next expiry too");
    revoked = false;
    await canvasOptions.onClose({ instanceId: "instance-4" });
    await assert.rejects(fetch(renewed), "closing during sign-in also closes the expired shell");

    const replay = await canvasOptions.open({ instanceId: "instance-5", input: { id: "doc-1" } });
    await fetch(`${replay.url}/signin`, { method: "POST", headers: { Origin: new URL(replay.url).origin, "Content-Type": "application/json" }, body: "{}" });
    const replayAuthorize = opened.at(-1);
    const back = new URL(replayAuthorize.searchParams.get("redirect_uri"));
    back.searchParams.set("code", "used-or-made-up-code");
    back.searchParams.set("state", replayAuthorize.searchParams.get("state"));
    const replayed = await fetch(back);
    assert.equal(replayed.status, 400);
    assert.match(await replayed.text(), /expired or was already used/);
    assert.match((await status(replay.url)).error, /expired or was already used/);

    hangExchange = true;
    await fetch(`${replay.url}/signin`, { method: "POST", headers: { Origin: new URL(replay.url).origin, "Content-Type": "application/json" }, body: "{}" });
    const hanging = fetch(approve(opened.at(-1))).then((response) => response.text(), () => null);
    await delay(100);
    const closingAt = Date.now();
    await canvasOptions.onClose({ instanceId: "instance-5" });
    assert.ok(Date.now() - closingAt < 2_000, "closing the canvas does not wait for a stuck sign-in");
    const hangResult = await hanging;
    if (hangResult) assert.match(hangResult, /canvas was closed/);
    assert.equal(runtime.instances.size, 0);
    assert.equal(logs.some((message) => String(message).includes(key)), false);
  } finally {
    for (const instanceId of [...runtime.instances.keys()]) await canvasOptions.onClose({ instanceId });
    await close(markdoc);
  }
});

test("defaults to markdoc.app and keeps MARKDOC_TOKEN as an override", { timeout: 30_000 }, async () => {
  const opened = [];
  const requested = [];
  let canvasOptions;
  const start = (environment) => startMarkdocExtension({
    createCanvas: (options) => {
      canvasOptions = options;
      return options;
    },
    joinSession: async () => ({ send: async () => "m", on: () => {}, log: async () => {} }),
    environment,
    openExternal: async (url) => opened.push(new URL(url)),
    fetchImpl: async (url) => {
      requested.push(String(url));
      return new Response(JSON.stringify({ error: "offline" }), { status: 503 });
    },
  });
  await start({});
  const setup = await canvasOptions.open({ instanceId: "default", input: { id: "doc-1" } });
  await fetch(`${setup.url}/signin`, { method: "POST", headers: { Origin: new URL(setup.url).origin, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(`${opened[0].origin}${opened[0].pathname}`, "https://markdoc.app/connect/copilot");
  assert.deepEqual(requested, [], "opening sign-in sends nothing to Markdoc");
  await canvasOptions.onClose({ instanceId: "default" });

  await start({ MARKDOC_TOKEN: "mdk_env" });
  await assert.rejects(canvasOptions.open({ instanceId: "env", input: { id: "doc-1" } }), /503/);
  assert.match(requested[0], /^https:\/\/markdoc\.app\//, "a token alone talks to markdoc.app");
});

test("backs off on 429 using Retry-After, reports an outage once, and never tight-loops across panels", { timeout: 60_000 }, async () => {
  let reads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let refuse = 2;
  const readTimes = [];
  const markdoc = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/api/documents/doc-1") return res.end(JSON.stringify({ document: { id: "doc-1", title: "Plan" }, role: "owner" }));
      if (url.pathname === "/api/me") return res.end(JSON.stringify({ user: { login: "burke" }, agent: "Copilot app", agentMention: { slug: "Copilot-app", unique: true }, scope: "comment", documentIds: ["doc-1"] }));
      if (url.pathname === "/api/agent/documents/doc-1/presence") return res.end(JSON.stringify({ ok: true }));
      if (url.pathname === "/api/embed/handoff") return res.end(JSON.stringify({ url: `${origin}/embed/nonce`, sessionTtlMs: 300_000 }));
      if (url.pathname === "/api/agent/documents/doc-1/events") {
        reads += 1;
        readTimes.push(Date.now());
        // Counted until the response closes (sent or aborted), so overlapping polls from one panel show up.
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        res.once("close", () => {
          inFlight -= 1;
        });
        if (!url.searchParams.get("since")) return res.end(JSON.stringify({ cursor: "c0", events: [] }));
        if (refuse > 0) {
          refuse -= 1;
          res.statusCode = 429;
          res.setHeader("Retry-After", "1");
          return res.end(JSON.stringify({ error: "Rate limit exceeded. Retry in 1 s.", retryAfter: 1 }));
        }
        // A long poll that comes back early with nothing new (#2648), faster than minPollMs so pacing is exercised.
        await delay(30);
        if (!res.destroyed) res.end(JSON.stringify({ cursor: `c${reads}`, events: [] }));
        return;
      }
      res.statusCode = 404;
      res.end();
    })();
  });
  const origin = await listen(markdoc);
  const logs = [];
  const start = async () => {
    let options;
    await startMarkdocExtension({
      createCanvas: (canvas) => {
        options = canvas;
        return canvas;
      },
      joinSession: async () => ({ send: async () => "m", on: () => {}, log: async (message, opts) => logs.push({ message, level: opts?.level }) }),
      environment: { MARKDOC_URL: origin, MARKDOC_TOKEN: "test-token-not-a-real-secret" },
      pollTiming: { retryBaseMs: 50, retryMaxMs: 400, minPollMs: 100 },
    });
    return options;
  };
  const canvasOptions = await start();
  let other;
  try {
    await canvasOptions.open({ instanceId: "a", input: { id: "doc-1" } });
    await until(() => readTimes.length >= 5, 8_000);
    const watched = readTimes.slice(1);
    assert.ok(watched[1] - watched[0] >= 950, "the retry after a 429 waits for Retry-After, not the shorter backoff");
    assert.ok(watched[2] - watched[1] >= 950);
    assert.equal(logs.length, 1, "an outage is reported once, and recovery is quiet");
    assert.equal(logs[0].level, "warning");
    assert.match(logs[0].message, /rate limiting/);
    assert.doesNotMatch(logs[0].message, /since=|c\d/, "no cursor in the notice");

    // A second session's panel on the same document, and a reload of the first: each keeps one poll at a time,
    // and instant empty replies stay paced.
    other = await start();
    await other.open({ instanceId: "b", input: { id: "doc-1" } });
    await canvasOptions.onClose({ instanceId: "a" });
    await canvasOptions.open({ instanceId: "a", input: { id: "doc-1" } });
    maxInFlight = inFlight;
    await delay(200);
    const before = reads;
    await delay(1_000);
    const perSecond = reads - before;
    assert.ok(perSecond <= 24, `two panels made ${perSecond} event reads in a second`);
    assert.ok(maxInFlight <= 2, `at most one poll per open panel (saw ${maxInFlight})`);
    assert.equal(logs.length, 1);
  } finally {
    await canvasOptions.onClose({ instanceId: "a" }).catch(() => {});
    await other?.onClose({ instanceId: "b" }).catch(() => {});
    await close(markdoc);
  }
});