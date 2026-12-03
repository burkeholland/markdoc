# Markdoc canvas for GitHub Copilot

Open a Markdoc document in the GitHub Copilot app's canvas panel. Requests (a comment that @-mentions the agent), mentions, comments, and reviews are pushed into the attached Copilot session. Copilot CLI loads the same extension as a push-only integration.

## Install

Copy this directory into your personal extensions directory. The extension host
provides the SDK, so there is no build or runtime install:

```sh
mkdir -p ~/.copilot/extensions/markdoc
cp -R extensions/markdoc/. ~/.copilot/extensions/markdoc/
```

The first time you open the canvas, the panel shows **Sign in to Markdoc**. Choose it: your browser opens markdoc.app, where you sign in with GitHub if you are not already, pick what Copilot may do (Edit, Comment, or Read), and choose **Allow**. The panel then opens the document. There is no address or key to copy.

Sign-in follows the native-app OAuth pattern (RFC 8252 with PKCE). Markdoc sends a one-time code, valid for 60 seconds, back to the extension's private `127.0.0.1` address, and only the extension holds the verifier that turns it into a key. The key lasts one day, is listed as **Copilot app** under **Settings -> Agents & API access**, where you can revoke it, and is kept in memory for the rest of the Copilot session only: it is not written to disk, added to the chat or session history, or put in a URL. You have one **Copilot app** agent: each sign-in takes over that name and revokes the previous key, so mentions go to the Copilot session that signed in last. It is offered in the @-mention picker only while a canvas has it on the document. The key can be revoked but not renamed, so the next sign-in can always replace it. When it expires or is revoked, the next document you open asks you to sign in again. Choosing **Cancel** on the consent page creates nothing.

The canvas uses `https://markdoc.app` unless `MARKDOC_URL` names another server (self-hosting or local development). Setting `MARKDOC_TOKEN` in the environment that launches the Copilot app skips sign-in and uses that key instead; the app passes through only variables that already exist there, so restart it after setting them.

Ask Copilot to call the `markdoc-document` canvas with a document id, or use:

```text
/markdoc open <document-id>
```

The app opens the editor in its right-side panel. In Copilot CLI, start with `copilot --experimental`; event push works there, but the CLI has no canvas panel.

The extension starts a random local shell for the panel. The shell obtains a one-time, 60-second Markdoc handoff bound to its exact origin and frames the editor; the token never appears in the panel URL or HTML. Markdoc uses a short-lived, document-scoped embed cookie without replacing the user's normal login, renews it while the editor stays open, and prevents any other origin from framing the session. The shell obtains a fresh handoff before expiry if in-frame renewal is interrupted. For plain HTTP, `MARKDOC_URL` must resolve to this machine so the shell can use the same hostname and keep the cookie same-site. Remote Markdoc servers must use HTTPS. One Markdoc canvas is active per Copilot session; a second panel is refused so document-scoped sessions cannot collide. Reuse the existing panel with `open_document`, or close it before opening another.

## Canvas actions

| Action | What it does |
| --- | --- |
| `open_document` | Open another document in the panel. |
| `focus_document` | Bring the panel forward. |
| `list_open_documents` | The open document's id and title. |
| `get_view_state` | The heading the user is reading and the text they selected (up to 2,000 characters). Nothing else in the document is sent. |
| `jump_to_heading` | Scroll to a heading by its text or id. |
| `reveal_range` | Scroll to, and optionally select, a range of Markdown source offsets. |
| `show_comments` | Open the comments panel, a tab, or one thread. |

The editor reports its view state to the panel shell only, after checking the shell's exact origin, at most four times a second. Navigation commands are accepted only from that same origin. Agent navigation never takes keyboard focus from the chat.

## Agent tools

The extension gives the session its own Markdoc tools: `markdoc_canvas_read_document`, `markdoc_canvas_comments`, `markdoc_canvas_comment`, `markdoc_canvas_suggest`, `markdoc_canvas_replace_content`, `markdoc_canvas_claim_request`, and `markdoc_canvas_complete_request`. They act as the signed-in **Copilot app** agent, so requests addressed to it can be claimed and answered without a separate Markdoc MCP key. They work only on the document open in the canvas; any other document is refused before a request is sent.

## Events

The extension sends each request, mention, comment, and review event once. A
comment or reply that @-mentions the agent produces a mention and a request
(and, for a new comment, a comment event) for the same thread; the extension
waits briefly for the request and pushes only that one, so one ask is one
prompt. An
event arriving during a Copilot turn is queued; an event arriving while the
session is idle starts a turn immediately. Closing the canvas aborts the event
poll and removes the Copilot app presence from the document. A turn started by a
Markdoc event may use only the Markdoc tools it needs; shell, filesystem,
browser, and other global tools are refused for that turn. The limit ends when
you send your own message or the session goes idle, so loading the extension
never removes tools from your own turns.
