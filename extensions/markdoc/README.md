# Markdoc canvas for GitHub Copilot

Open a Markdoc document in the GitHub Copilot app's canvas panel. Requests (a comment that @-mentions the agent), mentions, comments, and reviews are pushed into the attached Copilot session. Copilot CLI loads the same extension as a push-only integration.

## Install

Copy this directory into your personal extensions directory. The extension host
provides the SDK, so there is no build or runtime install:

```sh
mkdir -p ~/.copilot/extensions/markdoc
cp -R extensions/markdoc/. ~/.copilot/extensions/markdoc/
```

Set these environment variables before launching Copilot, then start a new app
session:

```text
MARKDOC_URL
MARKDOC_TOKEN
```

`MARKDOC_URL` must be the Markdoc origin, such as `http://192.168.1.20:3000`, without a path. The quickest way to get both values is **Connect an AI agent** in a document (Share, the people menu, or `/agent`): **Create access key** makes a key limited to that document, comment-only, that expires in 90 days, and the **Using the Markdoc canvas in the GitHub Copilot app?** section shows `MARKDOC_URL` and `MARKDOC_TOKEN` with copy buttons. Paste them when the app asks for the extension's settings. **Settings -> Agents & API access** creates keys with other scopes or lifetimes. The key is shown once; the extension never prints it.

The app has no secure way for a web page to hand an extension a secret, so setup stays a copy-and-paste step rather than a link that would carry the key in a URL. The key is long-lived only as long as you choose; every canvas session it opens is a separate 60-second, one-time handoff.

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
