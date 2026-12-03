"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import type { HeadingInfo } from "@/editor/markdown/parse";
import { activeHeadingIndex } from "./outline";

/**
 * The embedded editor's side of the Copilot app canvas bridge. It tells the parent shell which heading the cursor is
 * under and what is selected (nothing else from the document), and it follows navigation commands from that shell.
 */

export const VIEW_STATE_THROTTLE_MS = 250;
export const SELECTION_TEXT_LIMIT = 2_000;

export type CommentsTab = "open" | "resolved" | "suggestions";

export interface EmbedViewState {
  type: "markdoc:view-state";
  documentId: string;
  heading: { id: string; text: string; level: number } | null;
  selection: { from: number; to: number; text: string; truncated: boolean } | null;
}

export type NavigateCommand =
  | { id: string; action: "heading"; heading: string }
  | { id: string; action: "range"; from: number; to: number; select: boolean }
  | { id: string; action: "comments"; tab?: CommentsTab; threadId?: string };

export interface NavigateResult {
  type: "markdoc:navigate-result";
  id: string;
  ok: boolean;
  error?: string;
  [detail: string]: unknown;
}

export function buildViewState(
  documentId: string,
  headings: HeadingInfo[],
  cursor: number | null,
  selection: { from: number; to: number } | null,
  sliceSource: (from: number, to: number) => string,
): EmbedViewState {
  const index = activeHeadingIndex(headings, cursor);
  const active = index >= 0 ? headings[index] : null;
  let selected: EmbedViewState["selection"] = null;
  if (selection && selection.to > selection.from) {
    const end = Math.min(selection.to, selection.from + SELECTION_TEXT_LIMIT);
    selected = {
      from: selection.from,
      to: selection.to,
      text: sliceSource(selection.from, end),
      truncated: end < selection.to,
    };
  }
  return {
    type: "markdoc:view-state",
    documentId,
    heading: active ? { id: active.id, text: active.text, level: active.level } : null,
    selection: selected,
  };
}

/** A message the editor may act on: from the parent window, at the origin the embed handoff named. */
export function isTrustedParentMessage(event: Pick<MessageEvent, "origin" | "source">, parentOrigin: string, parent: unknown): boolean {
  return !!parentOrigin && event.origin === parentOrigin && event.source === parent;
}

const offset = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null);

export function parseNavigateCommand(data: unknown): NavigateCommand | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (value.type !== "markdoc:navigate" || typeof value.id !== "string" || !value.id || value.id.length > 64) return null;
  const id = value.id;
  if (value.action === "heading") {
    if (typeof value.heading !== "string") return null;
    const heading = value.heading.trim();
    return heading && heading.length <= 300 ? { id, action: "heading", heading } : null;
  }
  if (value.action === "range") {
    const from = offset(value.from);
    const to = offset(value.to);
    if (from === null || to === null || to < from) return null;
    return { id, action: "range", from, to, select: value.select !== false };
  }
  if (value.action === "comments") {
    const command: NavigateCommand = { id, action: "comments" };
    if (value.tab !== undefined) {
      if (value.tab !== "open" && value.tab !== "resolved" && value.tab !== "suggestions") return null;
      command.tab = value.tab;
    }
    if (value.threadId !== undefined) {
      if (typeof value.threadId !== "string" || !value.threadId || value.threadId.length > 64) return null;
      command.threadId = value.threadId;
    }
    return command;
  }
  return null;
}

/** Find a heading by its anchor id, or else by its text (case and spacing ignored, a leading `#` allowed). */
export function findHeading(headings: HeadingInfo[], query: string): HeadingInfo | null {
  const raw = query.trim().replace(/^#+\s*/, "");
  const byId = headings.find((h) => h.id === raw);
  if (byId) return byId;
  const norm = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
  const wanted = norm(raw);
  return headings.find((h) => norm(h.text) === wanted) ?? null;
}

export interface EmbedBridgeOptions {
  enabled: boolean;
  /** True once the document content has loaded; navigation against an empty document would fail. */
  ready: boolean;
  documentId: string;
  parentOrigin: string | null | undefined;
  /** Current view facts, read on demand so posting does not re-render the editor. */
  read: () => { headings: HeadingInfo[]; cursor: number | null; selection: { from: number; to: number } | null; sourceLength: number };
  sliceSource: (from: number, to: number) => string;
  /** Subscribe to editor changes that can move the cursor or selection. */
  subscribe: (listener: () => void) => () => void;
  revealHeading: (heading: HeadingInfo) => void;
  revealRange: (range: { from: number; to: number }, select: boolean) => void;
  showComments: (tab: CommentsTab | undefined, threadId: string | undefined) => boolean;
}

export function useEmbedBridge(options: EmbedBridgeOptions) {
  const ref = useRef(options);
  useLayoutEffect(() => {
    ref.current = options;
  });
  // A new collaboration session (after a role change) brings a new `subscribe`; the effect re-subscribes to it.
  const { enabled, ready, documentId, parentOrigin, subscribe } = options;

  useEffect(() => {
    // Until the document has loaded, the frame stays silent so the shell keeps navigation queued.
    if (!enabled || !ready || !parentOrigin || typeof window === "undefined" || window.parent === window) return;
    const parent = window.parent;
    let last = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastPost = 0;

    const post = () => {
      timer = null;
      lastPost = Date.now();
      const { headings, cursor, selection } = ref.current.read();
      const state = buildViewState(documentId, headings, cursor, selection, ref.current.sliceSource);
      const text = JSON.stringify(state);
      if (text === last) return;
      last = text;
      parent.postMessage(state, parentOrigin);
    };
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(post, Math.max(0, VIEW_STATE_THROTTLE_MS - (Date.now() - lastPost)));
    };
    const reply = (result: Omit<NavigateResult, "type">) => {
      parent.postMessage({ type: "markdoc:navigate-result", ...result }, parentOrigin);
    };
    const onMessage = (event: MessageEvent) => {
      if (!isTrustedParentMessage(event, parentOrigin, parent)) return;
      const command = parseNavigateCommand(event.data);
      if (!command) {
        const id = (event.data as { type?: unknown; id?: unknown } | null)?.id;
        if ((event.data as { type?: unknown } | null)?.type === "markdoc:navigate" && typeof id === "string" && id.length <= 64) {
          reply({ id, ok: false, error: "Invalid navigation request" });
        }
        return;
      }
      const bridge = ref.current;
      try {
        if (command.action === "heading") {
          const { headings } = bridge.read();
          const heading = findHeading(headings, command.heading);
          if (!heading) {
            reply({ id: command.id, ok: false, error: `No heading matches "${command.heading.slice(0, 80)}"` });
            return;
          }
          bridge.revealHeading(heading);
          reply({ id: command.id, ok: true, heading: { id: heading.id, text: heading.text, level: heading.level } });
        } else if (command.action === "range") {
          const { sourceLength } = bridge.read();
          if (command.from > sourceLength) {
            reply({ id: command.id, ok: false, error: `The document is ${sourceLength} characters long` });
            return;
          }
          const range = { from: command.from, to: Math.min(command.to, sourceLength) };
          bridge.revealRange(range, command.select);
          reply({ id: command.id, ok: true, range, selected: command.select });
        } else {
          if (!bridge.showComments(command.tab, command.threadId)) {
            reply({ id: command.id, ok: false, error: "No comment thread or suggestion has that id" });
            return;
          }
          reply({ id: command.id, ok: true, panel: "comments", ...(command.tab ? { tab: command.tab } : {}), ...(command.threadId ? { threadId: command.threadId } : {}) });
        }
      } catch (error) {
        reply({ id: command.id, ok: false, error: error instanceof Error ? error.message : "Navigation failed" });
      }
      schedule();
    };

    window.addEventListener("message", onMessage);
    const unsubscribe = subscribe(schedule);
    document.addEventListener("selectionchange", schedule);
    // Posted at once so the shell knows the editor is listening and can deliver queued commands.
    post();
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      document.removeEventListener("selectionchange", schedule);
      unsubscribe();
    };
  }, [enabled, ready, documentId, parentOrigin, subscribe]);
}
