// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { HeadingInfo } from "@/editor/markdown/parse";
import { buildViewState, findHeading, isTrustedParentMessage, parseNavigateCommand, SELECTION_TEXT_LIMIT, useEmbedBridge, type EmbedBridgeOptions } from "./embed-bridge";

const headings: HeadingInfo[] = [
  { level: 1, text: "Launch plan", from: 0, line: 1, id: "launch-plan" },
  { level: 2, text: "Open  Questions", from: 40, line: 5, id: "open-questions" },
];

describe("embed bridge", () => {
  it("reports only the active heading and the selection, with the text capped", () => {
    const source = "y".repeat(5_000);
    const state = buildViewState("doc-1", headings, 45, { from: 50, to: 4_050 }, (from, to) => source.slice(from, to));
    expect(state).toEqual({
      type: "markdoc:view-state",
      documentId: "doc-1",
      heading: { id: "open-questions", text: "Open  Questions", level: 2 },
      selection: { from: 50, to: 4_050, text: "y".repeat(SELECTION_TEXT_LIMIT), truncated: true },
    });
    expect(Object.keys(state.heading ?? {})).not.toContain("from");
    expect(buildViewState("doc-1", headings, null, null, () => "").heading).toBeNull();
    expect(buildViewState("doc-1", headings, 1, { from: 3, to: 3 }, () => "").selection).toBeNull();
  });

  it("trusts only the parent window at the handed-off origin", () => {
    const parent = {};
    expect(isTrustedParentMessage({ origin: "http://127.0.0.1:5000", source: parent as Window }, "http://127.0.0.1:5000", parent)).toBe(true);
    expect(isTrustedParentMessage({ origin: "http://evil.test", source: parent as Window }, "http://127.0.0.1:5000", parent)).toBe(false);
    expect(isTrustedParentMessage({ origin: "http://127.0.0.1:5000", source: {} as Window }, "http://127.0.0.1:5000", parent)).toBe(false);
    expect(isTrustedParentMessage({ origin: "", source: parent as Window }, "", parent)).toBe(false);
  });

  it("accepts only well-formed navigation commands", () => {
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "heading", heading: " Goals " })).toEqual({ id: "a", action: "heading", heading: "Goals" });
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "range", from: 2, to: 9 })).toEqual({ id: "a", action: "range", from: 2, to: 9, select: true });
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "comments", tab: "resolved", threadId: "t1" })).toEqual({
      id: "a",
      action: "comments",
      tab: "resolved",
      threadId: "t1",
    });
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "range", from: 9, to: 2 })).toBeNull();
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "range", from: -1, to: 2 })).toBeNull();
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "comments", tab: "all" })).toBeNull();
    expect(parseNavigateCommand({ type: "markdoc:navigate", id: "a", action: "delete" })).toBeNull();
    expect(parseNavigateCommand({ type: "other", id: "a", action: "heading", heading: "x" })).toBeNull();
    expect(parseNavigateCommand(null)).toBeNull();
  });

  it("finds a heading by id or by text", () => {
    expect(findHeading(headings, "open-questions")?.from).toBe(40);
    expect(findHeading(headings, "## open questions")?.from).toBe(40);
    expect(findHeading(headings, "Missing")).toBeNull();
  });

  it("waits for the document to load, then follows a new collaboration session after a role change", () => {
    const parent = { postMessage: vi.fn() };
    const realParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
    try {
      const first = vi.fn(() => () => {});
      const second = vi.fn(() => () => {});
      const base: EmbedBridgeOptions = {
        enabled: true,
        ready: false,
        documentId: "doc-1",
        parentOrigin: "https://shell.invalid",
        read: () => ({ headings, cursor: 0, selection: null, sourceLength: 100 }),
        sliceSource: () => "",
        subscribe: first,
        revealHeading: () => {},
        revealRange: () => {},
        showComments: () => true,
      };
      const { rerender, unmount } = renderHook((options: EmbedBridgeOptions) => useEmbedBridge(options), { initialProps: base });
      expect(parent.postMessage).not.toHaveBeenCalled();
      rerender({ ...base, ready: true });
      expect(first).toHaveBeenCalledTimes(1);
      expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "markdoc:view-state", documentId: "doc-1" }), "https://shell.invalid");
      rerender({ ...base, ready: true, subscribe: second });
      expect(second).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      if (realParent) Object.defineProperty(window, "parent", realParent);
    }
  });
});
