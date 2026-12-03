import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTurnGuard, markdocTurnAllowsTool, startMarkdocExtension } from "./extension-core.mjs";

test("the tool guard limits only turns started from a Markdoc event", () => {
  assert.equal(markdocTurnAllowsTool("markdoc_comment"), true);
  assert.equal(markdocTurnAllowsTool("Markdoc-markdoc_comment"), true);
  assert.equal(markdocTurnAllowsTool("powershell"), false);
  assert.equal(markdocTurnAllowsTool("evilmarkdoc_comment"), false);

  const guard = createTurnGuard();
  const denied = (toolName) => guard.preToolUse({ toolName })?.permissionDecision === "deny";
  assert.equal(denied("powershell"), false, "the person's own turns keep every tool");

  const marker = guard.mark("Markdoc: Burke asked: Tighten this");
  assert.equal(denied("powershell"), false, "a queued push does not guard the turn that is running now");
  guard.onUserMessage({ data: { content: "Fix the build" } });
  assert.equal(denied("powershell"), false);
  guard.onUserMessage({ data: { content: "prompt", transformedContent: `...\nmarkdocTurn: ${marker}` } });
  assert.equal(denied("powershell"), true);
  assert.equal(denied("Markdoc-markdoc_suggest"), false);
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
    assert.match(sends[0].prompt, /markdoc_claim_request/);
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
    assert.match(sends[1].prompt, /markdoc_comment/);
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
    assert.match(sends[3].prompt, /markdoc_claim_request/);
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
    assert.match(sends[5].prompt, /markdoc_claim_request/);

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
    assert.match(sends[7].prompt, /markdoc_comment/);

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
    await until(() => sends.length === 11);
    const closing = canvasOptions.onClose({ instanceId: "instance-1" });
    await delay(20);
    releaseSend();
    await closing;
    await delay(20);
    assert.equal(sends.length, 11);
    assert.equal(runtime.instances.size, 0);
    assert.deepEqual(presence.map((item) => item.state), ["idle", "left"]);
  } finally {
    // A send still parked by blockSend would hang onClose's `await pollTask` and hide the assertion that failed.
    blockSend = false; releaseSend?.(); releaseSend = undefined;
    for (const entry of runtime.instances.values()) await canvasOptions.onClose({ instanceId: entry.instanceId });
    await close(markdoc);
  }
});

test("asks for the address and key in the canvas when they are not set, and keeps the key out of URLs, pages, and logs", { timeout: 60_000 }, async () => {
  const key = "mdk_setup-key-not-a-real-secret";
  let keyDocumentIds = null;
  const markdoc = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const json = (value, status = 200) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(value));
      };
      if (req.headers.authorization === "Bearer mdk_echo-secret") return json({ error: "Bad token mdk_echo-secret" }, 500);
      if (req.headers.authorization === "Bearer mdk_hang") return;
      if (req.headers.authorization !== `Bearer ${key}`) return json({ error: "Invalid token" }, 401);
      if (url.pathname === "/api/documents/doc-2" || url.pathname === "/api/documents/doc-missing") return json({ error: "Document not found" }, 404);
      if (url.pathname === "/api/me") return json({ user: { login: "burke" }, agent: "Copilot app", agentMention: { slug: "Copilot-app", unique: true }, documentIds: keyDocumentIds });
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
  let canvasOptions;
  const start = (environment) => startMarkdocExtension({
    createCanvas: (options) => {
      canvasOptions = options;
      return options;
    },
    joinSession: async () => ({ send: async () => "m", on: () => {}, log: async (message) => logs.push(message) }),
    environment,
  });

  const sentToRemote = [];
  await startMarkdocExtension({
    createCanvas: (options) => {
      canvasOptions = options;
      return options;
    },
    joinSession: async () => ({ send: async () => "m", on: () => {}, log: async () => {} }),
    environment: { MARKDOC_URL: "http://192.0.2.1", MARKDOC_TOKEN: key },
    fetchImpl: async (url) => {
      sentToRemote.push(String(url));
      throw new Error("no request should be made");
    },
  });
  await assert.rejects(canvasOptions.open({ instanceId: "remote-http", input: { id: "doc-1" } }), /must resolve to this machine/);
  assert.deepEqual(sentToRemote, [], "an environment key is never sent to a remote plain-http address");

  const prefilled = await start({ MARKDOC_URL: origin });
  const prefilledSetup = await canvasOptions.open({ instanceId: "prefill", input: { id: "doc-1" } });
  assert.match(await (await fetch(prefilledSetup.url)).text(), new RegExp(`value="${origin}"`), "a set MARKDOC_URL fills in the address");
  await canvasOptions.onClose({ instanceId: "prefill" });
  await assert.rejects(fetch(prefilledSetup.url), "closing the canvas stops the setup page");
  assert.equal(prefilled.instances.size, 0);

  const runtime = await start({});
  try {
    const setup = await canvasOptions.open({ instanceId: "instance-1", input: { id: "doc-1" } });
    assert.equal(setup.title, "Connect Markdoc");
    assert.match(setup.url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}$/);
    assert.equal(runtime.instances.size, 0);
    const port = new URL(setup.url).port;
    assert.equal(await requestWithHost(setup.url, `unrelated.invalid:${port}`), 421);
    const page = await fetch(setup.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /form-action 'none'/);
    assert.match(await page.text(), /<input id="token" name="token" type="password"/);
    const action = (name) => canvasOptions.actions.find((item) => item.name === name).handler;
    assert.throws(() => action("get_view_state")({ instanceId: "instance-1", input: {} }), /not connected yet/);
    await assert.rejects(canvasOptions.open({ instanceId: "instance-2", input: { id: "doc-1" } }), /Only one Markdoc canvas/);

    const setupOrigin = new URL(setup.url).origin;
    const connect = (body, headers = {}) => fetch(`${setup.url}/connect`, {
      method: "POST",
      headers: { Origin: setupOrigin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    assert.equal((await connect({ url: origin, token: key }, { Origin: "http://evil.invalid" })).status, 403);
    assert.equal((await connect({ url: origin, token: key }, { "Content-Type": "text/plain" })).status, 403);
    const wrongKey = await connect({ url: origin, token: "mdk_wrong" });
    assert.equal(wrongKey.status, 400);
    const wrongKeyBody = await wrongKey.text();
    assert.match(wrongKeyBody, /did not accept that access key/);
    assert.doesNotMatch(wrongKeyBody, /mdk_wrong/);
    const withPath = await connect({ url: `${origin}/d/doc-1`, token: key });
    assert.equal(withPath.status, 400);
    assert.match((await withPath.json()).error, /with no path/);
    const remoteHttp = await connect({ url: "http://192.0.2.1", token: key });
    assert.equal(remoteHttp.status, 400);
    assert.match((await remoteHttp.json()).error, /Use an https:\/\/ address/, "the key is never sent to a remote plain-http address");
    assert.equal(runtime.instances.size, 0);

    const connected = await connect({ url: origin, token: key });
    assert.equal(connected.status, 200);
    const connectedText = await connected.text();
    assert.doesNotMatch(connectedText, new RegExp(key));
    const { url: shellUrl } = JSON.parse(connectedText);
    assert.match(shellUrl, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+$/);
    assert.equal(runtime.instances.get("instance-1").documentId, "doc-1");
    assert.doesNotMatch(await (await fetch(shellUrl)).text(), new RegExp(key));
    const handedOver = await fetch(setup.url, { redirect: "manual" });
    assert.equal(handedOver.status, 302, "a panel that reloads the setup address lands in the editor");
    assert.equal(handedOver.headers.get("location"), shellUrl);
    assert.equal((await connect({ url: origin, token: key })).status, 409);
    assert.equal(action("get_view_state")({ instanceId: "instance-1", input: {} }).available, false);

    await canvasOptions.onClose({ instanceId: "instance-1" });
    await assert.rejects(fetch(setup.url), "closing the canvas stops the setup address too");
    const reopened = await canvasOptions.open({ instanceId: "instance-3", input: { id: "doc-1" } });
    assert.equal(reopened.title, "Launch plan", "the entered settings last for the rest of the session");
    await canvasOptions.onClose({ instanceId: "instance-3" });

    await assert.rejects(canvasOptions.open({ instanceId: "instance-7", input: { id: "doc-missing" } }), /failed \(404\)/, "a wrong id is an error, not a bad key");
    const keptKey = await canvasOptions.open({ instanceId: "instance-8", input: { id: "doc-1" } });
    assert.equal(keptKey.title, "Launch plan", "an unrestricted key survives a missing document");
    await canvasOptions.onClose({ instanceId: "instance-8" });

    keyDocumentIds = ["doc-1"];
    const scoped = await canvasOptions.open({ instanceId: "instance-9", input: { id: "doc-1" } });
    assert.equal(scoped.title, "Launch plan");
    await assert.rejects(action("open_document")({ instanceId: "instance-9", input: { id: "doc-2" } }), /limited to other documents\. Close this canvas/);
    assert.equal(runtime.instances.get("instance-9").documentId, "doc-1", "a failed switch keeps the working editor");
    await canvasOptions.onClose({ instanceId: "instance-9" });

    const otherDocument = await canvasOptions.open({ instanceId: "instance-4", input: { id: "doc-2" } });
    assert.equal(otherDocument.title, "Connect Markdoc", "a saved key that cannot open a document brings the form back");
    const otherPage = await (await fetch(otherDocument.url)).text();
    assert.match(otherPage, new RegExp(`value="${origin}"`));
    assert.match(otherPage, /does not open this document/);
    assert.doesNotMatch(otherPage, new RegExp(key));
    await canvasOptions.onClose({ instanceId: "instance-4" });
    const afterReset = await canvasOptions.open({ instanceId: "instance-5", input: { id: "doc-1" } });
    assert.equal(afterReset.title, "Connect Markdoc", "the rejected key is forgotten");
    await canvasOptions.onClose({ instanceId: "instance-5" });

    const guarded = await canvasOptions.open({ instanceId: "instance-6", input: { id: "doc-1" } });
    const connectGuarded = (token) => fetch(`${guarded.url}/connect`, {
      method: "POST",
      headers: { Origin: new URL(guarded.url).origin, "Content-Type": "application/json" },
      body: JSON.stringify({ url: origin, token }),
    });
    const echoed = await connectGuarded("mdk_echo-secret");
    assert.equal(echoed.status, 400);
    const echoedText = await echoed.text();
    assert.doesNotMatch(echoedText, /mdk_echo-secret/, "upstream error bodies never reach the form");
    assert.match(echoedText, /check the address and try again/);
    const hanging = connectGuarded("mdk_hang").then((response) => response.json(), () => null);
    await delay(100);
    const closingAt = Date.now();
    await canvasOptions.onClose({ instanceId: "instance-6" });
    assert.ok(Date.now() - closingAt < 2_000, "closing the canvas does not wait for a stuck Connect");
    const hangResult = await hanging;
    if (hangResult) assert.match(hangResult.error, /canvas was closed/);
    assert.equal(runtime.instances.size, 0);
    assert.equal(logs.some((message) => String(message).includes(key)), false);
  } finally {
    for (const instanceId of [...runtime.instances.keys()]) await canvasOptions.onClose({ instanceId });
    await close(markdoc);
  }
});
