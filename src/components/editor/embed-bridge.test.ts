import { describe, expect, it } from "vitest";
import type { HeadingInfo } from "@/editor/markdown/parse";
import { buildViewState, findHeading, isTrustedParentMessage, parseNavigateCommand, SELECTION_TEXT_LIMIT } from "./embed-bridge";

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
});
