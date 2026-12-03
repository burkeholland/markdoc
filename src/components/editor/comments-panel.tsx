"use client";

import { cloneElement, createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { markRefsRead, useUnreadRefs } from "@/lib/notifications-store";
import { ArrowRight, Bot, Check, CheckCheck, ChevronDown, ChevronRight, ExternalLink, FileText, Hourglass, Loader2, Lock, MessageSquare, MessageSquarePlus, MoreHorizontal, Reply, RotateCcw, SmilePlus, Trash2, X, Pencil, Sparkles, ThumbsDown, ThumbsUp, Wand2 } from "lucide-react";
import type { CollabSession } from "@/editor/collab/session";
import { QUICK_REACTIONS, isDocumentRange, type CommentReply, type CommentThread, type Reactions } from "@/editor/collab/comments";
import { SuggestionConflictError, type SuggestionGroup } from "@/editor/collab/suggestions";
import { agentDisplayName, agentMentionLogin, mentionTriggerAt, parseAgentMentions, splitMentions } from "@/editor/collab/mentions";
import { renderCommentBody, wrapLink, wrapSelection } from "@/editor/collab/comment-markdown";
import { isSuggestionOutdated, parseSuggestionBlock, reviewSuggestionNote, reviewSummaryLabel, reviewVerdictLabel, suggestionBlockFor, suggestionOutdatedCause, type SuggestionBlock } from "@/editor/collab/suggestion-block";
import type { ReviewDto } from "@/server/reviews";
import { Avatar, EmptyState, Menu, MenuContent, MenuItem, MenuTrigger, Popover, PopoverAnchor, PopoverContent, PopoverTrigger, Tip } from "@/components/ui/primitives";
import { api, apiErrorText } from "@/lib/api";
import { AGENT_CONNECT_DISMISSED_KEY, AGENT_DOCS_URL } from "@/lib/mcp";
import { rovingIndex } from "@/lib/a11y";
import { cn, isMac, relativeTime } from "@/lib/utils";
import { jsonEqual, useSessionValue } from "./use-session";
import { claimerName, describeResult, QUICK_INSTRUCTIONS, REQUEST_QUOTE_MAX, requestInstruction, useThreadRequests, waitForSynced, type AgentRequestMirror, type AgentRequestMode } from "./agent-requests";
import "./comments.css";

type Tab = "open" | "resolved" | "suggestions";

/** The anchored text above a comment: a soft rounded highlight, never a coloured bar (docs/agents.md, UI conventions). */
const QUOTE_CLASS = "mb-2 truncate rounded-md bg-amber-50 px-2 py-0.5 text-xs text-ink-3 dark:bg-amber-950/40";

/** Controls inside a comment card: clicks on them act on the control, not on the card. */
const CARD_CONTROLS = "a, button, input, textarea, select, [role='menu'], [role='menuitem'], [role='listbox']";

/** Someone who can be @mentioned: present in the document, a collaborator, or an agent (present or recently active). */
export interface MentionCandidate {
  /** What follows `@` when picked; for agents `<ownerLogin>/<slug>`. */
  login: string;
  name: string;
  image: string | null;
  /** Set for agents (API tokens): whose it is and whether this user may address a request to it. */
  agent?: MentionCandidateAgent | null;
  /** One of the current user's own tokens that has not been in this document yet (listed so it can still be asked). */
  own?: boolean;
}

export interface MentionCandidateAgent {
  /** The login of the user the token acts for. */
  ownerLogin: string;
  /** That user's display name, when the collaborators route knows it (the login stands in otherwise). */
  ownerName?: string | null;
  /**
   * Whether the current user may address a request to it: their own tokens always; someone else's only once its
   * owner switched `collaboratorsMayAsk` on (#1296). A locked agent can still be *mentioned* — the picker greys it.
   */
  canAsk: boolean;
}

/** The agent's owner as the UI names them: display name when known, else the login. */
export function agentOwnerName(agent: Pick<MentionCandidateAgent, "ownerLogin" | "ownerName">): string {
  return agent.ownerName?.trim() || agent.ownerLogin;
}

/**
 * What the composer says instead of sending to a locked agent — the same sentence the server would answer with
 * (`403 agent-owner-only`, `resolveAddressee` in src/server/agent-requests.ts): `Burke's Copilot CLI only takes
 * requests from Burke.` The server's 403 stays as the fallback when the two disagree (stale picker, owner just
 * switched it off).
 */
export function agentOwnerOnlyMessage(candidate: MentionCandidate & { agent: MentionCandidateAgent }, viewerLogin: string | null | undefined): string {
  return `${agentDisplayName({ name: candidate.name, ownerLogin: candidate.agent.ownerLogin, ownerName: candidate.agent.ownerName }, viewerLogin)} only takes requests from ${agentOwnerName(candidate.agent)}.`;
}

/**
 * Display name of a user by login, as far as the panel knows them: a collaborator or present person, or the owner of
 * an agent the collaborators route listed. Null when unknown (callers then show the login).
 */
export function displayNameOf(candidates: MentionCandidate[], login: string): string | null {
  const key = login.toLowerCase();
  for (const c of candidates) if (!c.agent && c.login.toLowerCase() === key && c.name) return c.name;
  for (const c of candidates) if (c.agent && c.agent.ownerLogin.toLowerCase() === key && c.agent.ownerName) return c.agent.ownerName;
  return null;
}

/** Candidates matching a picker query: login or name prefix; agents also by their slug. Humans first, then agents. */
export function filterMentionCandidates(candidates: readonly MentionCandidate[], query: string, max: number): MentionCandidate[] {
  const q = query.toLowerCase();
  const hit = (c: MentionCandidate) => {
    if (c.login.toLowerCase().startsWith(q) || c.name.toLowerCase().startsWith(q)) return true;
    if (!c.agent) return false;
    const slug = c.login.slice(c.login.indexOf("/") + 1).toLowerCase();
    return slug.startsWith(q) || slug.replace(/-/g, " ").startsWith(q);
  };
  const humans = candidates.filter((c) => !c.agent && hit(c));
  const agents = candidates.filter((c) => c.agent && hit(c));
  return [...humans, ...agents].slice(0, max);
}

/** The agents a body mentions that the picker knows (`@owner/slug` matched case-insensitively), in order of first mention. */
export function mentionedAgents(body: string, candidates: readonly MentionCandidate[]): MentionCandidate[] {
  const agents = candidates.filter((c) => c.agent);
  if (agents.length === 0) return [];
  const out: MentionCandidate[] = [];
  for (const m of parseAgentMentions(body)) {
    const login = `${m.login}/${m.agent}`.toLowerCase();
    const hit = agents.find((c) => c.login.toLowerCase() === login);
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/** Offset just past the last `@owner/agent` mention in a body, or -1 when there is none. */
function lastAgentMentionEnd(body: string): number {
  let offset = 0;
  let end = -1;
  for (const part of splitMentions(body)) {
    const length = part.type === "mention" ? 1 + part.value.length + (part.agent ? 1 + part.agent.length : 0) : part.value.length;
    offset += length;
    if (part.type === "mention" && part.agent) end = offset;
  }
  return end;
}

/** Renders a comment body: inline Markdown plus `@login` chips. A ```suggestion block is lifted out (see SuggestionBox). */
export function MentionBody({ body, className }: { body: string; className?: string }) {
  const content = useMemo(() => renderCommentBody(parseSuggestionBlock(body)?.prose ?? body), [body]);
  if (content === null) return null;
  return (
    <div className={cn("comment-body min-w-0 break-words", className)} data-testid="comment-body">
      {content}
    </div>
  );
}

/** The proposed replacement as plain text: the passage it applies to is already highlighted in the document, so no diff. */
export function SuggestionText({ text }: { text: string }) {
  return (
    <div className="suggestion-text" data-testid="suggestion-text">
      {text === "" ? (
        <span className="italic text-ink-4" data-testid="suggestion-deletes">
          Deletes the highlighted text
        </span>
      ) : (
        text
      )}
    </div>
  );
}

type CommentSuggestionState = "pending" | "accepted" | "rejected" | "outdated";

interface CommentSuggestionTarget {
  thread: CommentThread;
  reply: CommentReply | null;
  block: SuggestionBlock;
  state: CommentSuggestionState;
}

function commentSuggestionState(thread: CommentThread, stored: CommentReply["suggestionState"] | CommentThread["suggestionState"], text: string): CommentSuggestionState {
  return stored ?? (isSuggestionOutdated(thread, text) ? "outdated" : "pending");
}

/** Root and reply suggestion blocks in display order, with each reply retaining its own decision. */
function commentSuggestionTargets(threads: CommentThread[], text: string): CommentSuggestionTarget[] {
  return threads.flatMap((thread) => {
    const targets: CommentSuggestionTarget[] = [];
    const root = parseSuggestionBlock(thread.body);
    if (root) targets.push({ thread, reply: null, block: root, state: commentSuggestionState(thread, thread.suggestionState, text) });
    for (const reply of thread.replies) {
      const block = parseSuggestionBlock(reply.body);
      if (block) targets.push({ thread, reply, block, state: commentSuggestionState(thread, reply.suggestionState, text) });
    }
    return targets;
  });
}

/**
 * An undecided suggestion that still asks for a decision: one that can be applied, or an outdated one on a
 * thread that is still open. An outdated suggestion on a resolved thread was set aside with its thread: it
 * stays undecided, shows there with its Outdated badge, and counts again once the thread is reopened or the
 * quoted text reads as before (#2327).
 */
function isLiveSuggestionState(state: CommentSuggestionState, threadResolved: boolean): boolean {
  return state === "pending" || (state === "outdated" && !threadResolved);
}

interface PendingInsertionRange {
  readonly from: number;
  readonly to: number;
}

/** Ranges of the text that pending tracked insertions put into the document, in document order. */
function pendingInsertionRanges(suggestions: readonly { type: string; from: number; to: number }[]): PendingInsertionRange[] {
  return suggestions
    .filter((suggestion) => suggestion.type === "insert" && suggestion.to > suggestion.from)
    .map((suggestion) => ({ from: suggestion.from, to: suggestion.to }))
    .sort((left, right) => left.from - right.from || left.to - right.to);
}

const SUGGESTION_ACTIONS_CLASS = "mt-2 flex flex-wrap items-center gap-2";
const SUGGESTION_ACCEPT_CLASS = "btn btn-sm btn-primary shrink-0 gap-1.5 whitespace-nowrap";
const SUGGESTION_REJECT_CLASS = "btn btn-sm btn-outline shrink-0 gap-1.5 whitespace-nowrap";
const SUGGESTION_NAVIGATION_KEYS = new Set(["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Home", "End"]);

/** Arrow keys, Home and End move focus between a card's enabled decisions, without wrapping or leaving the card. */
function moveSuggestionActionFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!SUGGESTION_NAVIGATION_KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")];
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const next =
    event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? index - 1 : index + 1;
  const destination = buttons[next];
  if (!destination || next === index) return;
  event.preventDefault();
  destination.focus({ preventScroll: true });
}

function SuggestionActions({
  state,
  canAccept,
  canReject,
  disabled = false,
  onAccept,
  onReject,
}: {
  state: CommentSuggestionState;
  canAccept: boolean;
  canReject: boolean;
  disabled?: boolean;
  onAccept: () => void | Promise<void>;
  onReject: () => void | Promise<unknown>;
}) {
  if ((state !== "pending" && state !== "outdated") || (!canAccept && !canReject)) return null;
  return (
    <div className={SUGGESTION_ACTIONS_CLASS} onKeyDown={moveSuggestionActionFocus} data-testid="suggestion-actions">
      {canAccept && (
        <button
          type="button"
          className={SUGGESTION_ACCEPT_CLASS}
          disabled={disabled || state === "outdated"}
          onClick={() => void onAccept()}
          data-testid="suggestion-accept-comment"
        >
          <Check size={13} /> Accept suggestion
        </button>
      )}
      {canReject && (
        <button
          type="button"
          className={SUGGESTION_REJECT_CLASS}
          disabled={disabled}
          onClick={() => void onReject()}
          data-testid="suggestion-reject-comment"
        >
          <X size={13} /> Reject
        </button>
      )}
    </div>
  );
}

/** Review card author label: token name for agents, display name for humans. */
function verdictTone(verdict: ReviewDto["verdict"]): string {
  return verdict === "approve" ? "text-success" : verdict === "request_changes" ? "text-amber-700 dark:text-amber-300" : "text-ink-2";
}

/** "(edited)" with the edit time as a tooltip. */
function EditedMarker({ at }: { at?: number | null }) {
  if (!at) return null;
  return (
    <span className="shrink-0 text-xs italic text-ink-4" title={`Edited ${new Date(at).toLocaleString()}`} data-testid="comment-edited">
      (edited)
    </span>
  );
}

type LazyMenuDirection = "first" | "last";

/**
 * Comments can contain hundreds of action disclosures, and a Radix menu or popover root is ~20 fibers even
 * while closed. Until armed, the trigger is rendered as a plain button that arms on hover and arms-and-opens
 * on pointer down / Enter / Space / ArrowDown (ArrowUp opens on the last item), so the first interaction
 * behaves exactly like the Radix trigger. Once armed it stays mounted (focus return, etc.).
 */
function useLazyTrigger() {
  const [armed, setArmed] = useState(false);
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<LazyMenuDirection>("first");
  const plainProps = useMemo(
    () => ({
      "aria-haspopup": "menu" as const,
      "aria-expanded": false,
      onPointerEnter: () => setArmed(true),
      onPointerDown: (event: React.PointerEvent) => {
        if (event.button !== 0 || event.ctrlKey) return;
        setDirection("first");
        setArmed(true);
        setOpen(true);
      },
      onKeyDown: (event: React.KeyboardEvent) => {
        if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.nativeEvent.isComposing) return;
        if ((event.currentTarget as HTMLButtonElement).disabled) return;
        event.preventDefault();
        setDirection(event.key === "ArrowUp" ? "last" : "first");
        setArmed(true);
        setOpen(true);
      },
    }),
    [],
  );
  return { armed, open, setOpen, plainProps, direction, setDirection };
}

// DropdownMenu forwards this Menu primitive callback at runtime but omits the private prop from its public type.
const DirectionalMenuContent = MenuContent as React.ComponentType<
  React.ComponentProps<typeof MenuContent> & {
    onOpenAutoFocus?: (event: Event) => void;
  }
>;

/** Mounts a Radix DropdownMenu root only once the user reaches for its trigger (see useLazyTrigger). */
function LazyMenu({
  trigger,
  children,
  ...content
}: {
  trigger: React.ReactElement<React.ComponentProps<"button">>;
  children: React.ReactNode;
} & Omit<React.ComponentProps<typeof MenuContent>, "children">) {
  const { armed, open, setOpen, plainProps, direction, setDirection } = useLazyTrigger();
  if (!armed) return cloneElement(trigger, plainProps);
  const focusDirectionalItem = (event: Event) => {
    const contentElement = event.currentTarget as HTMLElement | null;
    const items = contentElement
      ? [...contentElement.querySelectorAll<HTMLElement>("[role='menuitem']:not([data-disabled])")]
      : [];
    const item = direction === "last" ? items[items.length - 1] : items[0];
    if (!item) return;
    event.preventDefault();
    item.focus({ preventScroll: true });
  };
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>
        {cloneElement(trigger, {
          onPointerDown: () => setDirection("first"),
          onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Enter" && event.key !== " ") return;
            setDirection(event.key === "ArrowUp" ? "last" : "first");
            // Radix opens on Enter, Space and ArrowDown only; ArrowUp opens on the last item.
            if (event.key === "ArrowUp" && !open && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat && !event.nativeEvent.isComposing) {
              event.preventDefault();
              setOpen(true);
            }
          },
        })}
      </MenuTrigger>
      <DirectionalMenuContent {...content} onOpenAutoFocus={focusDirectionalItem}>
        {children}
      </DirectionalMenuContent>
    </Menu>
  );
}

/** Arrow keys (wrapping), Home and End move focus between the quick reaction options. */
function moveReactionFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!SUGGESTION_NAVIGATION_KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.nativeEvent.isComposing) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")];
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const count = buttons.length;
  const next =
    event.key === "Home" ? 0
    : event.key === "End" ? count - 1
    : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index - 1 + count) % count
    : (index + 1) % count;
  if (next === index) return;
  event.preventDefault();
  buttons[next]?.focus({ preventScroll: true });
}

/** Reaction chips plus the quick picker for one thread body or reply. */
function ReactionRow({
  reactions,
  names,
  me,
  canReact,
  disabled = false,
  onToggle,
}: {
  reactions: Reactions;
  names: Record<string, string>;
  me: string;
  canReact: boolean;
  disabled?: boolean;
  onToggle: (emoji: string) => void;
}) {
  const { armed, open, setOpen, plainProps } = useLazyTrigger();
  const entries = Object.entries(reactions).filter(([, ids]) => ids.length > 0);
  if (entries.length === 0 && !canReact) return null;
  const addButton = (
    <button type="button" className="reaction-add" aria-label="Add reaction" title="Add reaction" disabled={disabled} data-testid="reaction-add">
      <SmilePlus size={14} />
    </button>
  );
  return (
    <div className="reaction-row" onClick={(e) => e.stopPropagation()} data-testid="reaction-row">
      {entries.map(([emoji, ids]) => {
        const mine = ids.includes(me);
        return (
          <button
            key={emoji}
            type="button"
            className="reaction-chip"
            data-mine={mine ? "true" : undefined}
            data-emoji={emoji}
            title={ids.map((id) => names[id] ?? id).join(", ")}
            aria-pressed={mine}
            aria-label={`${emoji} ${ids.length}`}
            disabled={!canReact || disabled}
            onClick={() => onToggle(emoji)}
            data-testid="reaction-chip"
          >
            <span>{emoji}</span> <span className="reaction-count">{ids.length}</span>
          </button>
        );
      })}
      {canReact &&
        (!armed ? (
          cloneElement(addButton, { ...plainProps, "aria-haspopup": "dialog" })
        ) : (
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>{addButton}</PopoverTrigger>
            <PopoverContent side="top" align="start" className="p-1" data-testid="reaction-picker">
              <div className="reaction-picker" role="group" aria-label="Pick a reaction" onKeyDown={moveReactionFocus}>
                {QUICK_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    data-mine={reactions[emoji]?.includes(me) ? "true" : undefined}
                    aria-label={`React with ${emoji}`}
                    disabled={disabled}
                    onClick={() => {
                      onToggle(emoji);
                      setOpen(false);
                    }}
                    data-testid="reaction-option"
                    data-emoji={emoji}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        ))}
    </div>
  );
}

/**
 * Collaborators and recently active agents of the document, fetched once while the panel is open, merged with who
 * is present. With `withOwnTokens` (set the first time a composer's `@` picker opens) the user's own API tokens join
 * the list too, so an agent that has never been in this document can still be asked; one already known through
 * presence or activity is listed once, as that entry. `tokenCount` is how many tokens that fetch returned — null
 * until it has, or when it failed — so the picker can offer "Connect an agent" to a user who has none (#1025).
 */
function useMentionCandidates(session: CollabSession, withOwnTokens: boolean): { candidates: MentionCandidate[]; tokenCount: number | null } {
  const ownerLogin = session.user.login ?? null;
  const me = ownerLogin?.toLowerCase() ?? null;
  const [collaborationResult, setCollaborationResult] = useState<{
    session: CollabSession;
    documentId: string;
    viewerLogin: string | null;
    collaborators: MentionCandidate[];
    knownAgents: MentionCandidate[];
  } | null>(null);
  const [tokenResult, setTokenResult] = useState<{
    session: CollabSession;
    viewerLogin: string;
    viewerName: string;
    candidates: MentionCandidate[];
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const documentId = session.docId;
    const viewerLogin = me;
    api.documents
      .collaborators(documentId)
      .then((res) => {
        if (cancelled) return;
        const list: MentionCandidate[] = [];
        if (res.owner?.login) list.push({ login: res.owner.login, name: res.owner.name ?? res.owner.login, image: res.owner.image });
        for (const c of res.collaborators) list.push({ login: c.login, name: c.name ?? c.login, image: c.image });
        setCollaborationResult({
          session,
          documentId,
          viewerLogin,
          collaborators: list,
          knownAgents: (res.agents ?? []).map((a) => ({
            login: a.login,
            name: a.name,
            image: null,
            agent: { ownerLogin: a.ownerLogin, ownerName: a.ownerName ?? null, canAsk: a.ownerLogin.toLowerCase() === viewerLogin || a.collaboratorsMayAsk === true },
          })),
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, session.docId, me]);
  useEffect(() => {
    if (!withOwnTokens || !ownerLogin) return;
    let cancelled = false;
    const viewerLogin = ownerLogin.toLowerCase();
    const viewerName = session.user.name;
    api.tokens
      .list()
      .then((res) => {
        if (cancelled) return;
        setTokenResult({
          session,
          viewerLogin,
          viewerName,
          candidates: res.tokens.map((t) => ({ login: agentMentionLogin(ownerLogin, t.name), name: t.name, image: null, agent: { ownerLogin, ownerName: viewerName, canAsk: true }, own: true })),
        });
      })
      .catch((err: unknown) => {
        // Agents' sessions cannot list tokens (403); the picker simply offers what the document knows.
        if (!cancelled) console.debug("[comments] own tokens not listed for the mention picker", err);
      });
    return () => {
      cancelled = true;
    };
  }, [withOwnTokens, session, ownerLogin, session.user.name]);
  const present = useSessionValue(
    session,
    (s) =>
      s
        .presence()
        .filter((u) => !u.isLocal && (u.isAgent ? u.ownerLogin : u.login))
        .map((u): MentionCandidate =>
          u.isAgent
            ? // Presence does not carry the owner's switch; the merge below fills `canAsk` in from the collaborators route.
              { login: agentMentionLogin(u.ownerLogin!, u.name), name: u.name, image: null, agent: { ownerLogin: u.ownerLogin!, ownerName: u.ownerName, canAsk: u.ownerLogin!.toLowerCase() === me } }
            : { login: u.login!, name: u.name, image: u.avatar ?? null },
        ),
    jsonEqual,
  );
  const currentCollaboration =
    collaborationResult?.session === session && collaborationResult.documentId === session.docId && collaborationResult.viewerLogin === me ? collaborationResult : null;
  const ownTokens =
    me !== null && tokenResult?.session === session && tokenResult.viewerLogin === me && tokenResult.viewerName === session.user.name ? tokenResult.candidates : null;
  return useMemo(() => {
    const collaborators = currentCollaboration?.collaborators ?? [];
    const knownAgents = currentCollaboration?.knownAgents ?? [];
    const seen = new Set<string>();
    const out: MentionCandidate[] = [];
    const known = new Map(knownAgents.map((a) => [a.login.toLowerCase(), a] as const));
    // Your own agent stays in the list even though you are not: it is the agent that needs the mention.
    // Own tokens come last so one that is present or recently active keeps its ordinary entry.
    for (const c of [...present, ...collaborators, ...knownAgents, ...(ownTokens ?? [])]) {
      const key = c.login.toLowerCase();
      if (key === me || seen.has(key)) continue;
      seen.add(key);
      const listed = c.agent ? known.get(key)?.agent : undefined;
      out.push(listed && c.agent ? { ...c, agent: { ...c.agent, ownerName: c.agent.ownerName ?? listed.ownerName, canAsk: c.agent.canAsk || listed.canAsk } } : c);
    }
    return { candidates: out, tokenCount: ownTokens ? ownTokens.length : null };
  }, [present, currentCollaboration, ownTokens, me]);
}

const MAX_SUGGESTIONS = 6;

/** The "Connect an agent" row under the `@` picker, for a user whose token list came back empty (#1025). */
interface MentionConnectValue {
  /** Show the row: the user has no API token and has not dismissed the row on this browser. */
  due: boolean;
  /** Opens the agent dialog (the row's button is hidden without it). */
  onConnectAgent?: () => void;
  onDismiss: () => void;
}

interface MentionCandidatesValue {
  candidates: MentionCandidate[];
  /** The current user's login; someone else's agent is labelled with its owner relative to them ("Drew's Copilot CLI"). */
  viewerLogin: string | null;
  /** A composer's `@` picker opened: the panel fetches the user's own tokens once (see useMentionCandidates). */
  onPickerOpen: () => void;
  connect: MentionConnectValue;
}

/** What a thread card's request chip needs to name the agent that claimed a request (#1330): the owner's name by login. */
interface AgentNamesValue {
  /** The current user's login; someone else's agent is labelled with its owner relative to them ("Drew's Copilot CLI"). */
  viewerLogin: string | null;
  /** Display name of an agent's owner by login, as far as the agent entries know it; null when unknown (the login stands in). */
  nameOf: (login: string) => string | null;
}

/**
 * Mention candidates reach the composers through context rather than as a ThreadCard prop: the list
 * arrives a moment after the panel opens (collaborators fetch) and would otherwise re-render every
 * memoised card for a value only an open composer reads. The one thing a card itself needs from the
 * list — an agent's owner name for the request chip — comes through AgentNamesContext, whose value
 * only changes when an agent entry does (#1382): a person joining or leaving, the token list loading
 * or the "Connect an agent" row flipping never re-render a card.
 */
const MentionCandidatesContext = createContext<MentionCandidatesValue>({ candidates: [], viewerLogin: null, onPickerOpen: () => {}, connect: { due: false, onDismiss: () => {} } });
const AgentNamesContext = createContext<AgentNamesValue>({ viewerLogin: null, nameOf: () => null });

/** An agent entry as a chip can see it (no image, `canAsk` or `own`); AgentNamesContext is stable while these are (jsonEqual). */
function agentNameTuples(candidates: MentionCandidate[]): [login: string, name: string, ownerLogin: string, ownerName: string | null][] {
  return candidates.map((c) => [c.login, c.name, c.agent?.ownerLogin ?? "", c.agent?.ownerName ?? null]);
}

/**
 * `value` while it is equal (per `isEqual`) to the last one returned, else the new one — a reference that only changes
 * with the content, for a context value memoised consumers must not re-render for. The React docs' "storing
 * information from previous renders": a state set during render re-runs this render at once with the new value.
 */
function useStableValue<T>(value: T, isEqual: (a: T, b: T) => boolean): T {
  const [stable, setStable] = useState(value);
  if (isEqual(stable, value)) return stable;
  setStable(value);
  return value;
}

/** The picker's "Connect an agent" row shares the settings card's `localStorage` flag: dismissed once, gone everywhere. */
function readConnectDismissed(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(AGENT_CONNECT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Avatar for a comment/suggestion author; agents (API tokens) get a bot badge. */
function AuthorAvatar({ id, name, src, size }: { id: string; name: string; src?: string | null; size: number }) {
  if (id.startsWith("agent:")) {
    return (
      <span className="inline-flex shrink-0 items-center justify-center rounded-full bg-violet-100 text-violet-700 ring-2 ring-surface dark:bg-violet-950 dark:text-violet-300" style={{ width: size, height: size }} title={`${name} (agent)`}>
        <Bot size={Math.round(size * 0.55)} />
      </span>
    );
  }
  return <Avatar name={name} src={src} size={size} />;
}

export interface CommentsPanelProps {
  session: CollabSession;
  onClose: () => void;
  onReveal: (offset: number) => void;
  /** Called when the pending (new-comment) composer is posted or cancelled, so focus can return to the editor. */
  onPendingDone?: () => void;
  /** Switch to a tab from outside; bump `nonce` to switch again to the same tab. */
  focusTab?: { tab: "open" | "resolved" | "suggestions"; nonce: number } | null;
  /**
   * Open a composer on the whole document (a zero-width thread at {0,0}, #1025); bump `nonce` to do it again.
   * With `mention` the composer starts with `@` typed, so the agent picker is up at once.
   */
  documentComposer?: { mention: boolean; nonce: number } | null;
  /** Opens the agent dialog, for the picker's "Connect an agent" row (a user with no token); the button is hidden without it. */
  onConnectAgent?: () => void;
  /** Move focus to the selected tab when this panel mounts. */
  focusOnMount?: boolean;
  /** Opened by an agent from chat: a comment draft already open as the panel mounts does not take focus. */
  quietMount?: boolean;
  /** Shell toast (Accept suggestion offers Undo). */
  onToast?: (message: string, kind?: "info" | "success" | "error", action?: { label: string; onClick?: () => void }) => void;
  /** Cancels an open or claimed agent request (the × on a thread card's request chip); the × is hidden when omitted. */
  onCancelRequest?: (requestId: string) => void;
}

/** Writes comment changes either to the shared doc (editors) or through the API (commenters). */
function useCommentOps(session: CollabSession) {
  const viaApi = session.commentsViaApi;
  const id = session.docId;
  return useMemo(
    () => ({
      async add(from: number, to: number, body: string, anchor?: CollabSession["pendingCommentAnchor"]) {
        session.assertCanCreateComment();
        if (viaApi) return (await api.documents.comment(id, { action: "add", from, to, anchor: anchor ?? undefined, body })).id ?? null;
        return session.comments.add({ from, to, body, author: session.user });
      },
      /** Accept the thread's suggestion block. Editors apply it locally (one undo step); returns false when it could not be applied. */
      async acceptSuggestion(threadId: string, proposed: string, replyId?: string): Promise<boolean> {
        if (viaApi) {
          await api.documents.comment(id, { action: "suggestion", threadId, replyId, decision: "accept" });
          return true;
        }
        return session.acceptCommentSuggestion(threadId, proposed, replyId);
      },
      async rejectSuggestion(threadId: string, replyId?: string): Promise<boolean> {
        if (viaApi) {
          await api.documents.comment(id, { action: "suggestion", threadId, replyId, decision: "reject" });
          return true;
        }
        if (replyId) return session.comments.rejectReplySuggestion(threadId, replyId, session.user);
        return session.comments.rejectSuggestion(threadId, session.user);
      },
      async reply(threadId: string, body: string) {
        if (viaApi) return api.documents.comment(id, { action: "reply", threadId, body });
        session.comments.reply(threadId, body, session.user);
      },
      async resolve(threadId: string, resolved: boolean) {
        if (viaApi) return api.documents.comment(id, { action: "resolve", threadId, resolved });
        session.comments.setResolved(threadId, resolved, session.user);
      },
      async edit(threadId: string, body: string, replyId?: string) {
        if (viaApi) return api.documents.comment(id, { action: "edit", threadId, replyId, body });
        session.comments.editBody(threadId, body, replyId);
      },
      async remove(threadId: string, replyId?: string) {
        if (viaApi) return api.documents.comment(id, { action: "delete", threadId, replyId });
        if (replyId) session.comments.deleteReply(threadId, replyId);
        else session.comments.remove(threadId);
      },
      async react(threadId: string, replyId: string | null, emoji: string) {
        if (viaApi) return api.documents.comment(id, { action: "react", threadId, replyId: replyId ?? undefined, emoji });
        session.comments.toggleReaction(threadId, replyId, emoji, session.user);
      },
    }),
    [session, viaApi, id],
  );
}

interface CommentPanelVisit {
  readonly marker: "comment-panel-visit";
}

type CommentRowAction =
  | { type: "resolve"; resolved: boolean }
  | { type: "delete" }
  | { type: "react"; emoji: string; reacted: boolean };

type CommentBatchAction = "review-accept" | "review-reject" | "review-resolve" | "suggestions-accept" | "suggestions-reject";

interface CommentTargetIdentity {
  readonly thread: object;
  readonly reply: object | null;
}

interface CommentSuggestionBatchTarget {
  readonly kind: "comment-suggestion";
  readonly key: string;
  readonly threadId: string;
  readonly replyId: string | null;
  readonly identity: CommentTargetIdentity;
  readonly body: string;
  readonly proposed: string;
  readonly initiallyOutdated: boolean;
}

interface CommentResolveBatchTarget {
  readonly kind: "comment-resolve";
  readonly key: string;
  readonly threadId: string;
  readonly replyId: null;
  readonly identity: CommentTargetIdentity;
}

interface LocalSuggestionBatchTarget {
  readonly kind: "local-suggestion";
  readonly key: string;
  readonly suggestionId: string;
  readonly memberIds: readonly string[];
  readonly memberIdentities: readonly object[];
  readonly before: string;
  readonly after: string;
}

type CommentBatchTarget = CommentSuggestionBatchTarget | CommentResolveBatchTarget | LocalSuggestionBatchTarget;

interface CommentBatchOwner {
  readonly session: CollabSession;
  readonly documentId: string;
  readonly visit: CommentPanelVisit;
  readonly scope: string;
  readonly reviewId: string | null;
  readonly reviewSignature: string | null;
  readonly authorName: string | null;
  readonly action: CommentBatchAction;
  readonly operation: number;
  readonly targets: readonly CommentBatchTarget[];
}

function reviewIdentitySignature(review: ReviewDto): string {
  return JSON.stringify([review.id, review.documentId, review.authorId, review.authorName, review.collabAuthorId, review.agent, review.verdict, review.summary, review.threadIds, review.createdAt]);
}

interface CommentRowActionOwner {
  readonly session: CollabSession;
  readonly documentId: string;
  readonly visit: CommentPanelVisit;
  readonly threadId: string;
  readonly replyId: string | null;
  readonly action: Readonly<CommentRowAction>;
}

interface CommentRowActionCoordinator {
  readonly session: CollabSession;
  readonly documentId: string;
  readonly visit: CommentPanelVisit;
  mounted: boolean;
  operation: number;
  targets: Set<string>;
  readonly owners: Map<string, CommentRowActionOwner>;
  readonly errors: Map<string, string>;
  readonly batchOwners: Map<string, CommentBatchOwner>;
  readonly batchTargets: Map<string, CommentBatchOwner>;
  reviewSignatures: Map<string, string>;
  readonly versions: Map<string, number>;
  readonly listeners: Map<string, Set<() => void>>;
  readonly batchVersions: Map<string, number>;
  readonly batchListeners: Map<string, Set<() => void>>;
}

interface CommentRowActionState {
  pending: CommentRowActionOwner | null;
  batch: CommentBatchOwner | null;
  error: string | null;
}

const ROOT_COMMENT_TARGET = "";
const SUGGESTION_TARGET_PREFIX = "suggestion\0";
const REVIEW_SCOPE_PREFIX = "review\0";
const SUGGESTIONS_SCOPE = "suggestions";

function commentTargetKey(threadId: string, replyId: string | null): string {
  return `${threadId}\0${replyId ?? ROOT_COMMENT_TARGET}`;
}

function localSuggestionTargetKey(suggestionId: string): string {
  return `${SUGGESTION_TARGET_PREFIX}${suggestionId}`;
}

function reviewBatchScope(reviewId: string): string {
  return `${REVIEW_SCOPE_PREFIX}${reviewId}`;
}

function storedCommentTargetIdentity(session: CollabSession, threadId: string, replyId: string | null): CommentTargetIdentity | null {
  const thread = session.comments.ymap.get(threadId);
  if (!thread) return null;
  if (replyId === null) return Object.freeze({ thread, reply: null });
  const replies = thread.get("replies");
  if (!replies || typeof replies !== "object" || !("toArray" in replies) || typeof replies.toArray !== "function") return null;
  const reply = (replies.toArray() as object[]).find((value) => "id" in value && value.id === replyId);
  return reply ? Object.freeze({ thread, reply }) : null;
}

function sameCommentTargetIdentity(session: CollabSession, target: CommentSuggestionBatchTarget | CommentResolveBatchTarget): boolean {
  const current = storedCommentTargetIdentity(session, target.threadId, target.replyId);
  return current?.thread === target.identity.thread && current.reply === target.identity.reply;
}

function commentBatchLabel(owner: CommentBatchOwner): string {
  if (owner.action === "review-resolve") return "Resolving comment…";
  if (owner.action === "review-accept" || owner.action === "suggestions-accept") return "Accepting suggestion…";
  return "Rejecting suggestion…";
}

function pendingCommentActionLabel(owner: CommentRowActionOwner): string {
  if (owner.action.type === "resolve") return owner.action.resolved ? "Resolving comment…" : "Re-opening comment…";
  if (owner.action.type === "delete") return owner.replyId ? "Deleting reply…" : "Deleting comment…";
  return `${owner.action.reacted ? "Adding" : "Removing"} ${owner.action.emoji} reaction…`;
}

function failedCommentActionText(error: unknown, owner: CommentRowActionOwner): string {
  const { action } = owner;
  const fallback =
    action.type === "resolve"
      ? `Couldn’t ${action.resolved ? "resolve" : "re-open"} the comment.`
      : action.type === "delete"
        ? `Couldn’t delete the ${owner.replyId ? "reply" : "comment"}.`
        : "Couldn’t update the reaction.";
  const reason = apiErrorText(error, fallback).trim() || fallback;
  return `${reason.replace(/[.\s]+$/, "")}. Try again.`;
}

function CommentActionFeedback({ state }: { state: CommentRowActionState }) {
  if (state.pending) {
    return (
      <div className="mt-1.5 flex items-center gap-1.5 text-xs text-ink-3" role="status" aria-live="polite" data-testid="comment-action-pending" data-action={state.pending.action.type}>
        <Loader2 size={12} className="animate-spin" aria-hidden />
        {pendingCommentActionLabel(state.pending)}
      </div>
    );
  }
  if (state.batch) {
    return (
      <div className="mt-1.5 flex items-center gap-1.5 text-xs text-ink-3" role="status" aria-live="polite" data-testid="comment-batch-pending" data-action={state.batch.action}>
        <Loader2 size={12} className="animate-spin" aria-hidden />
        {commentBatchLabel(state.batch)}
      </div>
    );
  }
  if (!state.error) return null;
  return (
    <div className="mt-1.5 rounded-md bg-red-50 px-2 py-1.5 text-xs text-danger dark:bg-red-950/40 wrap-anywhere" role="alert" aria-atomic="true" data-testid="comment-action-error">
      {state.error}
    </div>
  );
}

function retireCommentRowActions(coordinator: CommentRowActionCoordinator) {
  coordinator.mounted = false;
  coordinator.owners.clear();
  coordinator.errors.clear();
  coordinator.batchOwners.clear();
  coordinator.batchTargets.clear();
  coordinator.reviewSignatures.clear();
  coordinator.listeners.clear();
  coordinator.batchListeners.clear();
}

function mountCommentRowActions(coordinator: CommentRowActionCoordinator) {
  coordinator.mounted = true;
  return () => retireCommentRowActions(coordinator);
}

function syncCommentRowActionTargets(coordinator: CommentRowActionCoordinator, threads: CommentThread[]) {
  const targets = new Set(threads.flatMap((thread) => [commentTargetKey(thread.id, null), ...thread.replies.map((reply) => commentTargetKey(thread.id, reply.id))]));
  coordinator.targets = targets;
  for (const key of coordinator.owners.keys()) if (!targets.has(key)) coordinator.owners.delete(key);
  for (const key of coordinator.errors.keys()) if (!targets.has(key)) coordinator.errors.delete(key);
}

function publishCommentRowAction(coordinator: CommentRowActionCoordinator, threadId: string) {
  coordinator.versions.set(threadId, (coordinator.versions.get(threadId) ?? 0) + 1);
  for (const listener of coordinator.listeners.get(threadId) ?? []) listener();
}

function ownsCommentRowAction(coordinator: CommentRowActionCoordinator, owner: CommentRowActionOwner): boolean {
  const key = commentTargetKey(owner.threadId, owner.replyId);
  return (
    coordinator.mounted &&
    coordinator.session === owner.session &&
    coordinator.documentId === owner.documentId &&
    coordinator.visit === owner.visit &&
    coordinator.targets.has(key) &&
    coordinator.owners.get(key) === owner
  );
}

function createCommentRowActionCoordinator(session: CollabSession, visit: CommentPanelVisit): CommentRowActionCoordinator {
  return {
    session,
    documentId: session.docId,
    visit,
    mounted: true,
    operation: 0,
    targets: new Set(),
    owners: new Map(),
    errors: new Map(),
    batchOwners: new Map(),
    batchTargets: new Map(),
    reviewSignatures: new Map(),
    versions: new Map(),
    listeners: new Map(),
    batchVersions: new Map(),
    batchListeners: new Map(),
  };
}

function publishCommentBatchScope(coordinator: CommentRowActionCoordinator, scope: string) {
  coordinator.batchVersions.set(scope, (coordinator.batchVersions.get(scope) ?? 0) + 1);
  for (const listener of coordinator.batchListeners.get(scope) ?? []) listener();
}

function commentBatchThreadIds(owner: CommentBatchOwner): string[] {
  return [...new Set(owner.targets.flatMap((target) => (target.kind === "local-suggestion" ? [] : [target.threadId])))];
}

function publishCommentBatch(coordinator: CommentRowActionCoordinator, owner: CommentBatchOwner) {
  publishCommentBatchScope(coordinator, owner.scope);
  for (const threadId of commentBatchThreadIds(owner)) publishCommentRowAction(coordinator, threadId);
}

function ownsCommentBatch(coordinator: CommentRowActionCoordinator, owner: CommentBatchOwner): boolean {
  return (
    coordinator.mounted &&
    coordinator.session === owner.session &&
    coordinator.documentId === owner.documentId &&
    coordinator.visit === owner.visit &&
    coordinator.batchOwners.get(owner.scope) === owner &&
    owner.targets.every((target) => coordinator.batchTargets.get(target.key) === owner)
  );
}

function currentCommentBatchContext(coordinator: CommentRowActionCoordinator, owner: CommentBatchOwner): boolean {
  return ownsCommentBatch(coordinator, owner) && (owner.reviewId === null || coordinator.reviewSignatures.get(owner.reviewId) === owner.reviewSignature);
}

function releaseCommentBatch(coordinator: CommentRowActionCoordinator, owner: CommentBatchOwner) {
  if (!ownsCommentBatch(coordinator, owner)) return;
  coordinator.batchOwners.delete(owner.scope);
  for (const target of owner.targets) if (coordinator.batchTargets.get(target.key) === owner) coordinator.batchTargets.delete(target.key);
  publishCommentBatch(coordinator, owner);
}

function commentTargetHasRowConflict(coordinator: CommentRowActionCoordinator, target: CommentBatchTarget): boolean {
  if (target.kind === "local-suggestion") return false;
  if (coordinator.owners.has(target.key)) return true;
  if (target.replyId !== null) return coordinator.owners.get(commentTargetKey(target.threadId, null))?.action.type === "delete";
  return false;
}

function commentTargetHasBatchConflict(coordinator: CommentRowActionCoordinator, target: CommentBatchTarget): boolean {
  if (coordinator.batchTargets.has(target.key)) return true;
  if (target.kind !== "comment-suggestion") return false;
  return [...coordinator.batchOwners.values()].some((owner) =>
    owner.targets.some((claimed) => claimed.kind === "comment-suggestion" && claimed.threadId === target.threadId),
  );
}

function isCommentBatchBlocked(coordinator: CommentRowActionCoordinator, targets: readonly CommentBatchTarget[]): boolean {
  return targets.some((target) => commentTargetHasRowConflict(coordinator, target) || commentTargetHasBatchConflict(coordinator, target));
}

function claimCommentBatch(
  coordinator: CommentRowActionCoordinator,
  input: {
    scope: string;
    review: ReviewDto | null;
    authorName: string | null;
    action: CommentBatchAction;
    targets: readonly CommentBatchTarget[];
  },
): CommentBatchOwner | null {
  if (!coordinator.mounted || coordinator.batchOwners.has(input.scope) || input.targets.length === 0 || isCommentBatchBlocked(coordinator, input.targets)) return null;
  const reviewSignature = input.review ? reviewIdentitySignature(input.review) : null;
  if (input.review && coordinator.reviewSignatures.get(input.review.id) !== reviewSignature) return null;

  const owner = Object.freeze({
    session: coordinator.session,
    documentId: coordinator.documentId,
    visit: coordinator.visit,
    scope: input.scope,
    reviewId: input.review?.id ?? null,
    reviewSignature,
    authorName: input.authorName,
    action: input.action,
    operation: ++coordinator.operation,
    targets: Object.freeze([...input.targets]),
  }) satisfies CommentBatchOwner;
  coordinator.batchOwners.set(owner.scope, owner);
  for (const target of owner.targets) {
    coordinator.batchTargets.set(target.key, owner);
    coordinator.errors.delete(target.key);
  }
  if (!ownsCommentBatch(coordinator, owner)) {
    coordinator.batchOwners.delete(owner.scope);
    for (const target of owner.targets) if (coordinator.batchTargets.get(target.key) === owner) coordinator.batchTargets.delete(target.key);
    return null;
  }
  publishCommentBatch(coordinator, owner);
  return owner;
}

function syncCommentBatchReviews(coordinator: CommentRowActionCoordinator, reviews: ReviewDto[]) {
  coordinator.reviewSignatures = new Map(reviews.map((review) => [review.id, reviewIdentitySignature(review)]));
  for (const owner of [...coordinator.batchOwners.values()]) {
    if (owner.reviewId !== null && coordinator.reviewSignatures.get(owner.reviewId) !== owner.reviewSignature) releaseCommentBatch(coordinator, owner);
  }
}

function useCommentBatchState(
  coordinator: CommentRowActionCoordinator,
  scope: string,
  targets: readonly CommentBatchTarget[],
): { owner: CommentBatchOwner | null; blocked: boolean } {
  const threadIdsKey = [...new Set(targets.flatMap((target) => (target.kind === "local-suggestion" ? [] : [target.threadId])))].sort().join("\0");
  const targetKeys = targets.map((target) => target.key).join("\u001f");
  const subscribe = useCallback(
    (listener: () => void) => {
      let scopeListeners = coordinator.batchListeners.get(scope);
      if (!scopeListeners) {
        scopeListeners = new Set();
        coordinator.batchListeners.set(scope, scopeListeners);
      }
      scopeListeners.add(listener);
      const threadIds = threadIdsKey ? threadIdsKey.split("\0") : [];
      for (const threadId of threadIds) {
        let listeners = coordinator.listeners.get(threadId);
        if (!listeners) {
          listeners = new Set();
          coordinator.listeners.set(threadId, listeners);
        }
        listeners.add(listener);
      }
      return () => {
        scopeListeners.delete(listener);
        if (scopeListeners.size === 0) coordinator.batchListeners.delete(scope);
        for (const threadId of threadIds) {
          const listeners = coordinator.listeners.get(threadId);
          listeners?.delete(listener);
          if (listeners?.size === 0) coordinator.listeners.delete(threadId);
        }
      };
    },
    [coordinator, scope, threadIdsKey],
  );
  const getSnapshot = useCallback(() => {
    const owner = coordinator.batchOwners.get(scope);
    return `${owner?.operation ?? 0}:${isCommentBatchBlocked(coordinator, targets) ? 1 : 0}:${targetKeys}`;
  }, [coordinator, scope, targets, targetKeys]);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { owner: coordinator.batchOwners.get(scope) ?? null, blocked: isCommentBatchBlocked(coordinator, targets) };
}

/**
 * The panel visit owns in-flight work so changing tabs cannot unlock a target. Cards subscribe by thread,
 * preserving memoisation while root/reply actions inside one card remain independently addressable.
 */
function useCommentRowActionCoordinator(session: CollabSession, visit: CommentPanelVisit, threads: CommentThread[]) {
  const coordinator = useMemo(() => createCommentRowActionCoordinator(session, visit), [session, visit]);

  useLayoutEffect(() => mountCommentRowActions(coordinator), [coordinator]);
  useLayoutEffect(() => syncCommentRowActionTargets(coordinator, threads), [coordinator, threads]);

  return coordinator;
}

function useCommentRowActions(coordinator: CommentRowActionCoordinator, thread: CommentThread) {
  const threadId = thread.id;
  const subscribe = useCallback(
    (listener: () => void) => {
      let listeners = coordinator.listeners.get(threadId);
      if (!listeners) {
        listeners = new Set();
        coordinator.listeners.set(threadId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) coordinator.listeners.delete(threadId);
      };
    },
    [coordinator, threadId],
  );
  const getSnapshot = useCallback(() => coordinator.versions.get(threadId) ?? 0, [coordinator, threadId]);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const run = useCallback(
    (replyId: string | null, nextAction: CommentRowAction) => {
      const key = commentTargetKey(threadId, replyId);
      if (!coordinator.session.commentsViaApi || !coordinator.mounted || !coordinator.targets.has(key) || coordinator.owners.has(key) || coordinator.batchTargets.has(key)) return;

      const rootKey = commentTargetKey(threadId, null);
      const rootOwner = coordinator.owners.get(rootKey);
      const threadHasOwner =
        [...coordinator.owners.values()].some((owner) => owner.threadId === threadId) ||
        [...coordinator.batchOwners.values()].some((owner) => owner.targets.some((target) => target.kind !== "local-suggestion" && target.threadId === threadId));
      if ((replyId !== null && rootOwner?.action.type === "delete") || (replyId === null && nextAction.type === "delete" && threadHasOwner)) return;

      const action: Readonly<CommentRowAction> = Object.freeze({ ...nextAction });
      const owner = Object.freeze({
        session: coordinator.session,
        documentId: coordinator.documentId,
        visit: coordinator.visit,
        threadId,
        replyId,
        action,
      }) satisfies CommentRowActionOwner;
      coordinator.errors.delete(key);
      coordinator.owners.set(key, owner);
      if (!ownsCommentRowAction(coordinator, owner)) return;
      publishCommentRowAction(coordinator, threadId);

      const settle = (result: { ok: true } | { ok: false; error: unknown }) => {
        if (!ownsCommentRowAction(coordinator, owner)) return;
        if (result.ok) coordinator.errors.delete(key);
        else coordinator.errors.set(key, failedCommentActionText(result.error, owner));
        coordinator.owners.delete(key);
        publishCommentRowAction(coordinator, threadId);
      };

      let request: Promise<unknown>;
      try {
        if (action.type === "resolve") {
          const payload = Object.freeze({ action: "resolve" as const, threadId: owner.threadId, resolved: action.resolved });
          request = api.documents.comment(owner.documentId, payload);
        } else if (action.type === "delete") {
          const payload = Object.freeze({ action: "delete" as const, threadId: owner.threadId, replyId: owner.replyId ?? undefined });
          request = api.documents.comment(owner.documentId, payload);
        } else {
          const payload = Object.freeze({ action: "react" as const, threadId: owner.threadId, replyId: owner.replyId ?? undefined, emoji: action.emoji });
          request = api.documents.comment(owner.documentId, payload);
        }
      } catch (error) {
        settle({ ok: false, error });
        return;
      }
      void request.then(
        () => settle({ ok: true }),
        (error: unknown) => settle({ ok: false, error }),
      );
    },
    [coordinator, threadId],
  );

  const state = (replyId: string | null): CommentRowActionState => {
    const key = commentTargetKey(threadId, replyId);
    return { pending: coordinator.owners.get(key) ?? null, batch: coordinator.batchTargets.get(key) ?? null, error: coordinator.errors.get(key) ?? null };
  };
  const rootOwner = coordinator.owners.get(commentTargetKey(threadId, null));
  const hasBatchReply = [...coordinator.batchOwners.values()].some((owner) =>
    owner.targets.some((target) => target.kind !== "local-suggestion" && target.threadId === threadId && target.replyId !== null),
  );

  return {
    run,
    state,
    blocked: (replyId: string | null) => coordinator.batchTargets.has(commentTargetKey(threadId, replyId)),
    hasPendingReply: [...coordinator.owners.values()].some((owner) => owner.threadId === threadId && owner.replyId !== null) || hasBatchReply,
    rootDeleting: rootOwner?.action.type === "delete",
  };
}

/** Tallest the composer grows before it scrolls inside: about 16 lines, or 40 % of a short viewport. */
const COMPOSER_MAX_HEIGHT = 320;

/** Nearest ancestor that scrolls vertically (the comments list). */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll") return p;
  }
  return null;
}

/** The answer modes an agent can be asked for, in the order the composer row shows them. */
const REQUEST_MODES: { id: AgentRequestMode; label: string }[] = [
  { id: "suggest", label: "Tracked changes" },
  { id: "comment", label: "Comment only" },
  { id: "rewrite", label: "Rewrite directly" },
];

/** What a composer that can turn a mention into an agent request needs to know (new-comment and reply composers; not edit). */
export interface ComposerRequestOptions {
  /** `session.canEdit`: without it only "Comment only" can be chosen (the server refuses the other modes too). */
  canEdit: boolean;
  /** Preselected mode: the thread's latest request mode for a reply, else tracked changes. */
  defaultMode: AgentRequestMode;
}

/** A submitted body that mentions a known agent becomes a request in this mode. */
export interface ComposerRequest {
  mode: AgentRequestMode;
  agents: MentionCandidate[];
}

interface ComposerVisit {
  readonly marker: "composer-visit";
  retired: boolean;
  focusOperation: ComposerFocusOperation | null;
  blurOperation: ComposerBlurOperation | null;
}

interface ComposerFocusOperation {
  readonly visit: ComposerVisit;
  readonly element: HTMLTextAreaElement;
  readonly operation: number;
  readonly selection: readonly [start: number, end: number] | null;
  readonly syncMention: boolean;
  readonly caretAction: number;
  frame: number | null;
}

interface ComposerBlurOperation {
  readonly visit: ComposerVisit;
  readonly element: HTMLTextAreaElement;
  readonly operation: number;
  readonly closeMention: true;
  readonly caretAction: number;
  timer: number | null;
}

interface ComposerSubmissionOwner {
  readonly visit: ComposerVisit;
  readonly operation: number;
  readonly body: string;
  readonly request: ComposerRequest | null;
  readonly agentIdentities: readonly string[];
}

function cancelComposerFocusOperation(owner: ComposerFocusOperation) {
  const frame = owner.frame;
  owner.frame = null;
  if (owner.visit.focusOperation === owner) owner.visit.focusOperation = null;
  if (frame !== null) cancelAnimationFrame(frame);
}

function cancelComposerBlurOperation(owner: ComposerBlurOperation) {
  const timer = owner.timer;
  owner.timer = null;
  if (owner.visit.blurOperation === owner) owner.visit.blurOperation = null;
  if (timer !== null) window.clearTimeout(timer);
}

function cancelComposerDeferredWork(visit: ComposerVisit) {
  if (visit.focusOperation) cancelComposerFocusOperation(visit.focusOperation);
  if (visit.blurOperation) cancelComposerBlurOperation(visit.blurOperation);
}

function Composer<Result>({
  placeholder,
  autoFocus,
  onSubmit,
  onSuccess,
  onCancel,
  submitLabel = "Comment",
  initial = "",
  quote,
  editing = false,
  request,
}: {
  placeholder: string;
  autoFocus?: boolean;
  /** `request` is set when the body mentions an agent the picker knows and this composer offers the mode row. */
  onSubmit: (body: string, request: ComposerRequest | null) => Result | Promise<Result>;
  /** Runs only while this exact composer and submission still own the successful result. */
  onSuccess?: (result: Result, body: string, request: ComposerRequest | null) => void;
  onCancel?: () => void;
  submitLabel?: string;
  initial?: string;
  /** Anchored text; when set, "Suggest a change" (Ctrl+Shift+S) inserts a ```suggestion block pre-filled with it. */
  quote?: string;
  /** Replacing an existing comment's body (Enter saves, Esc cancels) rather than writing a new one. */
  editing?: boolean;
  /** Offer the "How should the agent answer?" row when an agent is mentioned; absent on the edit composer. */
  request?: ComposerRequestOptions;
}) {
  const { candidates, viewerLogin, onPickerOpen, connect } = useContext(MentionCandidatesContext);
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [trigger, setTrigger] = useState<{ start: number; query: string } | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [mode, setMode] = useState<AgentRequestMode>(request?.defaultMode ?? "suggest");
  const mentionListId = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const activeVisit = useRef<ComposerVisit | null>(null);
  const activeSubmission = useRef<ComposerSubmissionOwner | null>(null);
  const operationSequence = useRef(0);
  const deferredOperationSequence = useRef(0);
  const caretActionSequence = useRef(0);
  const lastCaretEvent = useRef<Event | null>(null);
  useLayoutEffect(() => {
    const visit: ComposerVisit = {
      marker: "composer-visit",
      retired: false,
      focusOperation: null,
      blurOperation: null,
    };
    activeVisit.current = visit;
    activeSubmission.current = null;
    return () => {
      visit.retired = true;
      cancelComposerDeferredWork(visit);
      if (activeVisit.current === visit) {
        activeVisit.current = null;
        activeSubmission.current = null;
      }
    };
  }, []);
  const ownsSubmission = (owner: ComposerSubmissionOwner) => activeVisit.current === owner.visit && activeSubmission.current === owner;
  /** Re-evaluate whether the caret is in an `@` token. */
  const syncTrigger = useCallback((el: HTMLTextAreaElement) => {
    if (activeSubmission.current) return;
    setHighlight(0);
    if (el.selectionStart !== el.selectionEnd) {
      setTrigger(null);
      return;
    }
    setTrigger(mentionTriggerAt(el.value, el.selectionStart));
  }, []);

  const scheduleFocusSelection = useCallback(
    (element: HTMLTextAreaElement, selection: readonly [start: number, end: number] | null, syncMention = false) => {
      const visit = activeVisit.current;
      if (!visit || visit.retired || ref.current !== element || activeSubmission.current) return null;
      cancelComposerDeferredWork(visit);
      const owner: ComposerFocusOperation = {
        visit,
        element,
        operation: ++deferredOperationSequence.current,
        selection,
        syncMention,
        caretAction: caretActionSequence.current,
        frame: null,
      };
      visit.focusOperation = owner;
      owner.frame = requestAnimationFrame(() => {
        if (owner.frame === null) return;
        owner.frame = null;
        if (owner.visit.focusOperation === owner) owner.visit.focusOperation = null;
        if (
          activeVisit.current !== owner.visit ||
          owner.visit.retired ||
          ref.current !== owner.element ||
          !owner.element.isConnected ||
          activeSubmission.current ||
          caretActionSequence.current !== owner.caretAction
        ) {
          return;
        }
        owner.element.focus();
        if (owner.selection) owner.element.setSelectionRange(owner.selection[0], owner.selection[1]);
        if (owner.syncMention) syncTrigger(owner.element);
      });
      return owner;
    },
    [syncTrigger],
  );

  const recordCaretAction = (element: HTMLTextAreaElement, event: Event) => {
    const visit = activeVisit.current;
    if (!visit || visit.retired || ref.current !== element) return;
    if (lastCaretEvent.current === event) return;
    lastCaretEvent.current = event;
    caretActionSequence.current += 1;
    cancelComposerDeferredWork(visit);
  };

  const scheduleBlurDismissal = (element: HTMLTextAreaElement) => {
    const visit = activeVisit.current;
    if (!visit || visit.retired || ref.current !== element || activeSubmission.current) return;
    if (visit.blurOperation) cancelComposerBlurOperation(visit.blurOperation);
    const owner: ComposerBlurOperation = {
      visit,
      element,
      operation: ++deferredOperationSequence.current,
      closeMention: true,
      caretAction: caretActionSequence.current,
      timer: null,
    };
    visit.blurOperation = owner;
    owner.timer = window.setTimeout(() => {
      if (owner.timer === null) return;
      owner.timer = null;
      if (owner.visit.blurOperation === owner) owner.visit.blurOperation = null;
      if (
        activeVisit.current !== owner.visit ||
        owner.visit.retired ||
        ref.current !== owner.element ||
        !owner.element.isConnected ||
        activeSubmission.current ||
        caretActionSequence.current !== owner.caretAction
      ) {
        return;
      }
      setTrigger(null);
    }, 120);
  };

  useLayoutEffect(() => {
    if (!autoFocus) return;
    const element = ref.current;
    if (!element) return;
    // A frame later: a closing menu (Edit…) hands focus back to its trigger first.
    // A seeded new comment ("@" from the empty state or the hint bar, #1025) starts with the caret after the seed, so
    // the `@` picker is open before the user types; an edit keeps the browser's caret placement.
    const selection = initial && !editing ? ([initial.length, initial.length] as const) : null;
    const owner = scheduleFocusSelection(element, selection, selection !== null);
    return () => {
      if (owner) cancelComposerFocusOperation(owner);
    };
    // `initial` is read once, on mount, like useState(initial) above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus, scheduleFocusSelection]);
  // The user's own tokens join the picker the first time an `@` is typed in any composer (not on panel mount);
  // a pasted `@login/agent` counts too, so the row can appear for an agent the document has not seen yet.
  const namesAgent = request !== undefined && parseAgentMentions(value).length > 0;
  useEffect(() => {
    if (trigger || namesAgent) onPickerOpen();
  }, [trigger, namesAgent, onPickerOpen]);

  // The box follows its content: from 3 lines (min-h-[64px]) up to the cap, beyond which it scrolls. Measured
  // from height:auto so it shrinks too, before paint so nothing flashes; the list's scroll position is pinned
  // because the momentary collapse would otherwise let the scroller clamp it. (`field-sizing: content` would do
  // this in CSS alone, but Firefox and Safari lack it.)
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scroller = scrollParent(el);
    const scrollTop = scroller?.scrollTop ?? 0;
    const cap = Math.min(COMPOSER_MAX_HEIGHT, window.innerHeight * 0.4);
    el.style.height = "auto";
    // scrollHeight leaves out the borders that the border-box height includes; add them so the text fits exactly.
    const borders = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + borders, cap)}px`;
    if (scroller) scroller.scrollTop = scrollTop;
  }, [value]);

  // The keyboard reference lives in the Save / send button's tooltip (and its accessible description), not under the box.
  // Each item is held together with no-break spaces so the wrapped tooltip breaks between shortcuts, never inside one.
  const mod = isMac ? "⌘" : "Ctrl";
  const shortcuts = [
    editing ? "Enter saves" : "Enter sends",
    "Shift+Enter newline",
    ...(editing ? ["Esc cancels"] : []),
    `${mod}+B bold`,
    `${mod}+I italic`,
    `${mod}+E code`,
    `${mod}+K link`,
    "@ mentions",
  ]
    .map((item) => item.replaceAll(" ", "\u00a0"))
    .join(" · ");

  /** Insert a suggestion block for the quoted text and select its contents so typing replaces them. */
  const insertSuggestion = () => {
    if (activeSubmission.current) return;
    const el = ref.current;
    const visit = activeVisit.current;
    if (!el || !visit || visit.retired || quote === undefined || parseSuggestionBlock(value)) return;
    const next = suggestionBlockFor(quote, value);
    const start = next.lastIndexOf(quote);
    // Commit the value and select the quote in this same handler. A selection deferred to the next frame loses a race
    // with the selectionchange the value change fires: onSelect counts it as a caret move and cancels the frame (#2212).
    cancelComposerDeferredWork(visit);
    flushSync(() => {
      setValue(next);
      setTrigger(null);
    });
    el.focus();
    el.setSelectionRange(start, start + quote.length);
  };

  /** Apply a formatting shortcut to the textarea selection and restore the selection afterwards. */
  const applyFormat = (kind: "bold" | "italic" | "code" | "link") => {
    if (activeSubmission.current) return;
    const el = ref.current;
    if (!el) return;
    const { selectionStart, selectionEnd } = el;
    const r =
      kind === "link"
        ? wrapLink(el.value, selectionStart, selectionEnd)
        : wrapSelection(el.value, selectionStart, selectionEnd, kind === "bold" ? "**" : kind === "italic" ? "*" : "`");
    setValue(r.value);
    setTrigger(null);
    scheduleFocusSelection(el, [r.selectionStart, r.selectionEnd]);
  };

  const matches = useMemo(() => (trigger ? filterMentionCandidates(candidates, trigger.query, MAX_SUGGESTIONS) : []), [trigger, candidates]);
  // The popover also opens with no match for a user who has no agent yet: the "Connect an agent" row is the answer to
  // an `@` that finds nothing (#1025). It never opens for an edit, which cannot become a request.
  const connectDue = connect.due && request !== undefined;
  const open = trigger !== null && (matches.length > 0 || connectDue);
  const mentionListOpen = open && matches.length > 0;
  const optionId = (index: number) => `${mentionListId}-option-${index}`;
  /** Arrow keys (wrapping), Home and End move the highlighted mention while the list is open. */
  const moveMentionHighlight = (key: string): boolean => {
    const count = matches.length;
    const current = Math.min(highlight, count - 1);
    if (count === 0 || current < 0) return false;
    const next =
      key === "ArrowDown" ? (current + 1) % count
      : key === "ArrowUp" ? (current - 1 + count) % count
      : key === "Home" ? 0
      : count - 1;
    if (next === current && (key === "Home" || key === "End")) return false;
    setHighlight(next);
    return true;
  };

  // The mode row: only while the body names an agent the picker knows, and only on composers that can post a request.
  const agents = useMemo(() => (request ? mentionedAgents(value, candidates) : []), [request, value, candidates]);
  const showRow = request !== undefined && agents.length > 0;
  const effectiveMode: AgentRequestMode = request && !request.canEdit ? "comment" : mode;
  const modeDisabled = (id: AgentRequestMode) => id !== "comment" && request !== undefined && !request.canEdit;
  /** An agent as this user sees it: their own by its plain name, anyone else's as "Drew's Copilot CLI". */
  const nameOf = (c: MentionCandidate) => (c.agent ? agentDisplayName({ name: c.name, ownerLogin: c.agent.ownerLogin, ownerName: c.agent.ownerName }, viewerLogin) : c.name);
  const rowLabel = agents.length === 1 ? `How should ${nameOf(agents[0])} answer?` : "How should the agents answer?";
  const requestModeRows = REQUEST_MODES.map((requestMode) => ({
    ...requestMode,
    checked: requestMode.id === effectiveMode,
    disabled: modeDisabled(requestMode.id),
  }));
  /** Arrow keys (wrapping), Home and End move focus between the modes, choosing each enabled one they land on. */
  const onRequestModeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!SUGGESTION_NAVIGATION_KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.nativeEvent.isComposing) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const count = buttons.length;
    if (index < 0 || count < 2) return;
    const next =
      event.key === "ArrowRight" || event.key === "ArrowDown" ? (index + 1) % count
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index - 1 + count) % count
      : event.key === "Home" ? 0
      : count - 1;
    if (next === index || busy || activeSubmission.current) return;
    event.preventDefault();
    buttons[next]?.focus({ preventScroll: true });
    const row = requestModeRows[next];
    if (row && !row.disabled) setMode(row.id);
  };
  // The request goes to the first agent mentioned (part A's `resolveAddressee`); when its owner has not opened it to
  // collaborators the composer says so and will not send, instead of letting the server answer 403 (#1296).
  const addressee = useMemo(() => {
    if (!showRow) return null;
    const first = parseAgentMentions(value)[0];
    const login = first ? `${first.login}/${first.agent}`.toLowerCase() : null;
    const hit = agents.find((c) => c.login.toLowerCase() === login);
    return hit?.agent ? (hit as MentionCandidate & { agent: MentionCandidateAgent }) : null;
  }, [showRow, value, agents]);
  const locked = addressee !== null && !addressee.agent.canAsk;

  /** A quick instruction goes right after the mention; once the body has text past it, at the caret instead. Focus stays in the box. */
  const insertInstruction = (text: string) => {
    if (activeSubmission.current) return;
    const el = ref.current;
    if (!el) return;
    const mentionEnd = lastAgentMentionEnd(value);
    let next: string;
    let pos: number;
    if (mentionEnd >= 0 && value.slice(mentionEnd).trim() === "") {
      const head = value.slice(0, mentionEnd).replace(/\s+$/, "");
      next = `${head} ${text}`;
      pos = next.length;
    } else {
      const caret = el.selectionStart ?? value.length;
      const before = value.slice(0, caret);
      const after = value.slice(caret);
      const lead = before && !/\s$/.test(before) ? " " : "";
      const trail = after && !/^\s/.test(after) ? " " : "";
      next = before + lead + text + trail + after;
      pos = (before + lead + text).length;
    }
    setValue(next);
    setTrigger(null);
    scheduleFocusSelection(el, [pos, pos]);
  };

  const pick = (c: MentionCandidate) => {
    if (activeSubmission.current) return;
    const el = ref.current;
    if (!el || !trigger) return;
    const caret = el.selectionStart;
    const insert = `@${c.login} `;
    const next = value.slice(0, trigger.start) + insert + value.slice(caret);
    setValue(next);
    setTrigger(null);
    const pos = trigger.start + insert.length;
    scheduleFocusSelection(el, [pos, pos]);
  };

  const submit = async () => {
    const body = value.trim();
    const visit = activeVisit.current;
    if (!visit || activeSubmission.current || !body || locked) return;
    const submittedRequest = showRow ? { mode: effectiveMode, agents: [...agents] } : null;
    const owner: ComposerSubmissionOwner = {
      visit,
      operation: ++operationSequence.current,
      body,
      request: submittedRequest,
      agentIdentities: submittedRequest?.agents.map((agent) => agent.login) ?? [],
    };
    cancelComposerDeferredWork(visit);
    activeSubmission.current = owner;
    setBusy(true);
    try {
      const result = await onSubmit(owner.body, owner.request);
      if (ownsSubmission(owner)) {
        setValue("");
        setTrigger(null);
        onSuccess?.(result, owner.body, owner.request);
      }
    } catch (reason) {
      if (ownsSubmission(owner)) throw reason;
    } finally {
      if (ownsSubmission(owner)) {
        activeSubmission.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <div className="@container flex flex-col gap-2" onClick={(e) => e.stopPropagation()}>
      <Popover open={open} onOpenChange={(o) => !o && !activeSubmission.current && setTrigger(null)}>
        <PopoverAnchor asChild>
          <textarea
            ref={ref}
            className="textarea min-h-[64px] resize-none text-[13px]"
            placeholder={placeholder}
            value={value}
            disabled={busy}
            aria-busy={busy || undefined}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={mentionListOpen}
            aria-controls={mentionListOpen ? mentionListId : undefined}
            aria-activedescendant={
              mentionListOpen
                ? optionId(highlight)
                : undefined
            }
            onPointerDown={(e) => recordCaretAction(e.currentTarget, e.nativeEvent)}
            onFocus={(e) => recordCaretAction(e.currentTarget, e.nativeEvent)}
            onChange={(e) => {
              if (activeSubmission.current) return;
              recordCaretAction(e.currentTarget, e.nativeEvent);
              setValue(e.target.value);
              syncTrigger(e.target);
            }}
            onSelect={(e) => {
              if (!activeSubmission.current) {
                recordCaretAction(e.currentTarget, e.nativeEvent);
                syncTrigger(e.currentTarget);
              }
            }}
            onBlur={(e) => {
              if (activeSubmission.current) return;
              recordCaretAction(e.currentTarget, e.nativeEvent);
              scheduleBlurDismissal(e.currentTarget);
            }}
            onKeyDown={(e) => {
              if (activeSubmission.current) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              if (
                mentionListOpen &&
                (e.key === "ArrowDown" ||
                  e.key === "ArrowUp" ||
                  e.key === "Home" ||
                  e.key === "End") &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.shiftKey &&
                !e.repeat &&
                !e.nativeEvent.isComposing
              ) {
                if (moveMentionHighlight(e.key)) e.preventDefault();
                return;
              }
              recordCaretAction(e.currentTarget, e.nativeEvent);
              const mod = e.metaKey || e.ctrlKey;
              if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "s" && quote !== undefined) {
                e.preventDefault();
                e.stopPropagation();
                insertSuggestion();
                return;
              }
              // Formatting shortcuts belong to the composer; never let the editor's Ctrl+K / Ctrl+B handlers see them.
              if (mod && !e.altKey && !e.shiftKey) {
                const key = e.key.toLowerCase();
                const kind = key === "b" ? "bold" : key === "i" ? "italic" : key === "e" ? "code" : key === "k" ? "link" : null;
                if (kind) {
                  e.preventDefault();
                  e.stopPropagation();
                  applyFormat(kind);
                  return;
                }
              }
              if (open) {
                if (matches.length > 0) {
                  if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
                    e.preventDefault();
                    pick(matches[highlight] ?? matches[0]);
                    return;
                  }
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setTrigger(null);
                  return;
                }
              }
              // Enter sends, Shift+Enter inserts a newline (Ctrl/⌘+Enter still sends).
              if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                e.stopPropagation();
                void submit();
                return;
              }
              // Esc cancels (an edit restores the original body); with the mention popover open it only closed that, above.
              if (e.key === "Escape" && onCancel) {
                e.preventDefault();
                e.stopPropagation();
                onCancel();
              }
            }}
            data-testid="comment-composer"
          />
        </PopoverAnchor>
        <PopoverContent
          side="bottom"
          align="start"
          className="w-64 p-1.5"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            if (e.target === ref.current) e.preventDefault();
          }}
          data-testid="mention-suggestions"
        >
          {matches.length > 0 && (
            <ul
              id={mentionListId}
              role="listbox"
              aria-label="Mention someone"
            >
              {matches.map((c, i) => {
                // Someone else's agent whose owner has not opened it to collaborators: greyed, with a lock and the reason
                // (#1296). It can still be picked — the mention is legitimate — but the composer will not send a request.
                const lockedAgent = c.agent && !c.agent.canAsk ? c.agent : null;
                const lockedRow = lockedAgent !== null;
                const reason = lockedAgent ? `Only ${agentOwnerName(lockedAgent)} can ask this agent` : undefined;
                return (
                  <li
                    key={c.login}
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === highlight}
                    aria-disabled={busy || lockedRow || undefined}
                    className={cn("menu-item py-1.5", i === highlight && "bg-surface-3", lockedRow && "text-ink-3")}
                    title={reason}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setHighlight(i)}
                    onClick={() => pick(c)}
                    data-testid="mention-option"
                    data-login={c.login}
                    data-agent={c.agent ? "" : undefined}
                    data-own={c.own ? "" : undefined}
                    data-locked={lockedRow ? "" : undefined}
                  >
                    {c.agent ? <AuthorAvatar id="agent:" name={c.name} size={20} /> : <Avatar name={c.name} src={c.image} size={20} />}
                    <span className="min-w-0 flex-1 truncate text-[13px]" title={nameOf(c)}>{nameOf(c)}</span>
                    {c.agent ? (
                      <span
                        className={cn("flex min-w-0 items-center gap-1 truncate text-xs", lockedRow ? "text-ink-3" : "text-ink-4")}
                        title={reason ?? (c.own ? "One of your API tokens; it has not been in this document yet" : `Agent of @${c.agent.ownerLogin}`)}
                      >
                        {lockedRow && <Lock size={11} aria-hidden="true" className="shrink-0" />}
                        {c.own ? "your agent · not here yet" : lockedRow ? "owner only" : "agent"}
                      </span>
                    ) : (
                      <span className="truncate text-xs text-ink-3" title={`@${c.login}`}>@{c.login}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {/* No agent to mention yet: a footer that opens the agent dialog, once per browser (#1025). Pointer
              actions keep the caret in the box (mousedown is swallowed) so the picker does not close under the click. */}
          {connectDue && (
            <div className={cn("mention-connect-row", matches.length > 0 && "mention-connect-row-under")} data-testid="mention-connect-row">
              <Bot size={14} className="shrink-0 text-ink-4" aria-hidden />
              <span className="min-w-0 flex-1 text-xs text-ink-3">
                No agent connected yet —{" "}
                {connect.onConnectAgent && (
                  <button type="button" className="font-medium text-accent hover:underline" onMouseDown={(e) => e.preventDefault()} onClick={connect.onConnectAgent} data-testid="mention-connect-agent">
                    Connect an agent
                  </button>
                )}
                {connect.onConnectAgent && " · "}
                <a href={AGENT_DOCS_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-accent hover:underline" onMouseDown={(e) => e.preventDefault()} data-testid="mention-connect-docs">
                  Agent docs
                  <ExternalLink size={11} aria-hidden />
                </a>
              </span>
              <button type="button" className="icon-btn h-5 w-5 shrink-0 text-ink-4 hover:text-ink" onMouseDown={(e) => e.preventDefault()} onClick={connect.onDismiss} aria-label="Dismiss" data-testid="mention-connect-dismiss">
                <X size={12} />
              </button>
            </div>
          )}
        </PopoverContent>
      </Popover>
      {/* Mentioning an agent turns the comment into a request: this row chooses how it answers. Controls only — no
          hint text under the box (Burke); the question is the group's accessible name. It appears and goes with the
          mention and never takes focus: typing carries on in the box. */}
      {showRow && (
        <div className="composer-agent-row" data-testid="composer-agent-row">
          <div className="composer-modes" role="radiogroup" aria-label={rowLabel} onKeyDown={onRequestModeKeyDown}>
            {requestModeRows.map((m) => {
              const radio = (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={m.checked}
                  aria-disabled={busy || m.disabled || undefined}
                  disabled={busy}
                  tabIndex={m.checked ? 0 : -1}
                  className="composer-mode"
                  // Choosing a mode with the pointer must not pull focus out of the textarea (Enter still posts).
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (!m.disabled && !activeSubmission.current) setMode(m.id);
                  }}
                  data-testid={`composer-mode-${m.id}`}
                >
                  {m.label}
                </button>
              );
              return m.disabled ? (
                <Tip key={m.id} label="Needs edit access" side="top">
                  {radio}
                </Tip>
              ) : (
                radio
              );
            })}
          </div>
          <div className="composer-chips" role="group" aria-label="Quick instructions">
            {QUICK_INSTRUCTIONS.map((q) => (
              <button key={q} type="button" className="composer-chip" onMouseDown={(e) => e.preventDefault()} onClick={() => insertInstruction(q)} disabled={busy} data-testid="composer-chip">
                {q}
              </button>
            ))}
          </div>
        </div>
      )}
      {/* The agent named first is someone else's and its owner keeps it to themself: say so here, before the server
          would (403 agent-owner-only), and hold the send. A sibling of the row, not inside it: the row is controls only. */}
      {locked && addressee && (
        <p className="flex items-start gap-1.5 text-xs text-ink-3" role="status" data-testid="agent-owner-only">
          <Lock size={12} aria-hidden="true" className="mt-px shrink-0" />
          <span>{agentOwnerOnlyMessage(addressee, viewerLogin)}</span>
        </p>
      )}
      {/* Nothing sits between the box and its buttons (Burke, #4138): the shortcuts are in the Save / send button's tooltip.
          One row, single-line labels: below ~21rem of composer width (the 340 px panel) "Suggest a change"
          is icon-only — the tooltip and aria-label carry the name — so the three buttons never wrap. */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {quote !== undefined && (
          <button
            type="button"
            className="btn btn-ghost btn-sm mr-auto min-w-8 gap-1.5 whitespace-nowrap px-2 @min-[21rem]:px-3"
            onClick={insertSuggestion}
            disabled={busy || parseSuggestionBlock(value) !== null}
            title="Suggest a change (Ctrl+Shift+S)"
            aria-label="Suggest a change"
            data-testid="comment-suggest-change"
          >
            <Wand2 size={13} /> <span className="hidden @min-[21rem]:inline">Suggest a change</span>
          </button>
        )}
        {onCancel && (
          <button
            type="button"
            className="btn btn-ghost btn-sm whitespace-nowrap"
            onClick={() => {
              if (!activeSubmission.current) onCancel();
            }}
            disabled={busy}
          >
            Cancel
          </button>
        )}
        <Tip label={shortcuts} side="top" wrap testId="composer-shortcuts">
          {/* aria-description is ARIA 1.3: Chrome, Firefox 119+, Safari 16.4+ and axe-core know it, jsx-a11y's ARIA 1.2 table does not yet. */}
          {/* eslint-disable-next-line jsx-a11y/role-supports-aria-props */}
          <button
            type="button"
            className="btn btn-primary btn-sm whitespace-nowrap"
            disabled={!value.trim() || busy || locked}
            onClick={submit}
            // Read after the button's name by screen readers, so keyboard users get the shortcuts without hovering.
            // (Not aria-label, which would replace "Save"; not title, which would add a second, native tooltip.)
            aria-description={shortcuts}
            data-testid="comment-submit"
          >
            {submitLabel}
          </button>
        </Tip>
      </div>
    </div>
  );
}

/** How long a "Done: 2 suggestions" chip keeps its detail before collapsing to a plain Done check. */
const DONE_DETAIL_MS = 60_000;

/** How long an optimistically cancelled request stays hidden before it may come back (the server refused), as the header does (#981). */
const CANCEL_GRACE_MS = 8_000;

/**
 * The request a thread carries, as a soft pill in the card header: Waiting for an agent → <agent> is working… →
 * Done: 2 suggestions (then a plain Done once the detail is a minute old). A cancelled request shows nothing.
 * Someone else's agent is named with its owner ("Drew's Copilot CLI is working…"); your own by its plain name.
 * The × cancels for the requester or the document owner; it hides at once and comes back only if the server refuses.
 */
function RequestChip({ request, canCancel, onCancel }: { request: AgentRequestMirror; canCancel: boolean; onCancel?: (requestId: string) => void }) {
  // Not MentionCandidatesContext: that value changes with every presence event, and a card must not re-render for those (#1382).
  const { viewerLogin, nameOf } = useContext(AgentNamesContext);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const pending = request.status === "open" || request.status === "claimed";
  useEffect(() => {
    if (!cancelling) return;
    if (!pending) {
      setCancelling(false);
      return;
    }
    const t = setTimeout(() => setCancelling(false), CANCEL_GRACE_MS);
    return () => clearTimeout(t);
  }, [cancelling, pending]);
  const detailUntil = request.updatedAt + DONE_DETAIL_MS;
  const showDetail = request.status === "done" && now < detailUntil;
  useEffect(() => {
    if (!showDetail) return;
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, detailUntil - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [showDetail, detailUntil]);
  if (request.status === "cancelled" || cancelling) return null;
  const label =
    request.status === "open"
      ? "Waiting for an agent"
      : request.status === "claimed"
        ? `${claimerName(request, viewerLogin, nameOf)} is working…`
        : showDetail
          ? `Done: ${describeResult(request.result)}`
          : "Done";
  return (
    <span className="request-chip" data-testid="comment-request-chip" data-status={request.status} data-request-id={request.id} onClick={(e) => e.stopPropagation()}>
      {request.status === "open" ? (
        <Hourglass size={11} aria-hidden="true" className="shrink-0" />
      ) : request.status === "claimed" ? (
        <Loader2 size={11} aria-hidden="true" className="shrink-0 animate-spin" />
      ) : (
        <Check size={11} aria-hidden="true" className="shrink-0" />
      )}
      <span className="request-chip-label">{label}</span>
      {pending && canCancel && onCancel && (
        <button
          type="button"
          className="request-chip-cancel"
          aria-label="Cancel request"
          title="Cancel request"
          onClick={() => {
            setCancelling(true);
            onCancel(request.id);
          }}
          data-testid="comment-request-cancel"
        >
          <X size={11} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

const ThreadCard = memo(function ThreadCard({
  thread,
  session,
  actionCoordinator,
  outdated,
  active,
  onReveal,
  ops,
  unread,
  onToast,
  request,
  canRequestEdits,
  onCancelRequest,
  onRequest,
}: {
  thread: CommentThread;
  session: CollabSession;
  actionCoordinator: CommentRowActionCoordinator;
  outdated: boolean;
  active: boolean;
  onReveal: (offset: number) => void;
  ops: ReturnType<typeof useCommentOps>;
  /** The current user has unread notifications about this thread. */
  unread?: boolean;
  onToast?: CommentsPanelProps["onToast"];
  /** The latest agent request made from this thread, if any (see useThreadRequests). */
  request?: AgentRequestMirror | null;
  /** `session.canEdit`: whether a reply that mentions an agent may ask for tracked changes / a rewrite. */
  canRequestEdits: boolean;
  onCancelRequest?: (requestId: string) => void;
  /** Posts an agent request for a reply that mentioned one (after the reply itself landed). */
  onRequest?: (threadId: string, body: string, mode: AgentRequestMode) => void;
}) {
  const [replying, setReplying] = useState(false);
  const [editing, setEditing] = useState<string | null>(null); // "root" or reply id
  const me = session.user.id;
  const canModerate = session.role === "owner";
  const canComment = session.canComment;
  const canEdit = session.role === "owner" || session.role === "editor";
  // Same rule as the header's Requests section (#981): the requester or the document owner may cancel.
  const canCancelRequest = !!onCancelRequest && !!request && (request.userId === me || canModerate);
  const rowActions = useCommentRowActions(actionCoordinator, thread);
  const rootAction = rowActions.state(null);
  const rootBusy = rootAction.pending !== null || rootAction.batch !== null;
  const rootDeleteBlocked = rootBusy || rowActions.hasPendingReply;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active]);
  // Opening the thread reads every notification about it (the thread itself and its replies).
  const replyIds = thread.replies.map((r) => r.id).join(",");
  useEffect(() => {
    if (active && unread) void markRefsRead(session.docId, [thread.id, ...replyIds.split(",").filter(Boolean)]);
  }, [active, unread, session.docId, thread.id, replyIds]);

  const suggestion = useMemo(() => parseSuggestionBlock(thread.body), [thread.body]);
  const suggestionState = suggestion ? thread.suggestionState ?? (outdated ? "outdated" : "pending") : null;
  const editingRoot = editing === "root" && !thread.suggestionState;
  // A comment on the whole document (#1025): "Whole document" where the quote would be, no Accept on its
  // suggestions (there is no anchored text to replace; the model refuses too), no "Suggest a change" in its replies.
  const isDocument = isDocumentRange(thread.range);
  const canAcceptHere = canEdit && !isDocument;

  const accept = async (block: SuggestionBlock, reply: CommentReply | null = null) => {
    if (rowActions.blocked(reply?.id ?? null)) return;
    const ok = await ops.acceptSuggestion(thread.id, block.text, reply?.id);
    if (!ok) {
      onToast?.("The quoted text changed — this suggestion is outdated.", "error");
      return;
    }
    onToast?.(`Accepted suggestion from ${reply?.authorName ?? thread.authorName}.`, "success", { label: "Undo", onClick: () => session.undo() });
  };

  // The card itself is the "show me the text" control; a thread whose text is gone still becomes
  // active and says why the document did not move, instead of silently doing nothing.
  const reveal = () => {
    session.setActiveComment(thread.id);
    if (thread.range) onReveal(thread.range.from);
    else onToast?.("The text this comment referred to was removed.", "info");
  };
  const onCardClick = (event: MouseEvent<HTMLDivElement>) => {
    const control = (event.target as HTMLElement).closest(CARD_CONTROLS);
    if (control && event.currentTarget.contains(control)) return;
    reveal();
  };
  const onCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    reveal();
  };
  const resolveThread = () => {
    if (rowActions.blocked(null)) return;
    if (session.commentsViaApi) rowActions.run(null, { type: "resolve", resolved: !thread.resolved });
    else void ops.resolve(thread.id, !thread.resolved);
  };
  const deleteTarget = (replyId: string | null) => {
    if (rowActions.blocked(replyId) || (replyId === null && rowActions.hasPendingReply)) return;
    if (session.commentsViaApi) rowActions.run(replyId, { type: "delete" });
    else void ops.remove(thread.id, replyId ?? undefined);
  };
  const reactTo = (replyId: string | null, reactions: Reactions, emoji: string) => {
    if (rowActions.blocked(replyId)) return;
    if (session.commentsViaApi) rowActions.run(replyId, { type: "react", emoji, reacted: !reactions[emoji]?.includes(me) });
    else void ops.react(thread.id, replyId, emoji);
  };
  const editRoot = () => setEditing("root");
  const deleteRoot = () => deleteTarget(null);

  return (
    <div
      ref={ref}
      className={cn(
        "relative rounded-xl border p-3 transition-shadow",
        thread.resolved ? "bg-surface/80" : "bg-surface",
        active ? "border-accent shadow-md shadow-accent/10" : "border-line hover:border-line-2",
      )}
      data-unread={unread || undefined}
      data-suggestion={suggestionState ?? undefined}
      role="article"
      aria-label={`Comment by ${thread.authorName}`}
      tabIndex={0}
      onClick={onCardClick}
      onKeyDown={onCardKeyDown}
      data-testid="comment-thread"
      data-thread-id={thread.id}
    >
      {unread && <span className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full bg-accent" aria-label="Unread activity" data-testid="thread-unread-dot" />}
      {isDocument ? (
        <div className="comment-quote-document" title="A comment on the whole document" data-testid="comment-quote-document">
          <FileText size={12} aria-hidden />
          Whole document
        </div>
      ) : (
        thread.quote && (
          <div className={QUOTE_CLASS} title={thread.quote} data-testid="comment-quote">
            {thread.range ? thread.quote : <span className="italic">(original text removed) </span>}
          </div>
        )
      )}
      <div className="flex items-start gap-2.5">
        <AuthorAvatar id={thread.authorId} name={thread.authorName} src={thread.authorAvatar} size={28} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="truncate text-[13px] font-semibold text-ink" title={thread.authorName}>{thread.authorName}</span>
            <span className="shrink-0 text-xs text-ink-4" data-testid="comment-timestamp">
              {relativeTime(thread.createdAt)}
            </span>
            <EditedMarker at={thread.editedAt} />
            {request && <RequestChip request={request} canCancel={canCancelRequest} onCancel={onCancelRequest} />}
          </div>
          {/* While editing, the composer takes the full card width below this row (see after the row). */}
          {!editingRoot && (
            <>
              <MentionBody body={thread.body} className="mt-0.5 text-[13px] leading-5 text-ink-2" />
              {suggestion && suggestionState && (
                <div className="suggestion-box mt-2" onClick={(e) => e.stopPropagation()} data-testid="suggestion-box" data-state={suggestionState}>
                  <div className="suggestion-box-head">
                    <Wand2 size={12} aria-hidden />
                    <span>Suggested change</span>
                    {suggestionState === "outdated" && (
                      <span className="suggestion-badge" data-testid="suggestion-outdated" title="The quoted text changed since this was suggested">
                        Outdated
                      </span>
                    )}
                    {suggestionState === "accepted" && <span className="suggestion-badge suggestion-badge-ok">Accepted</span>}
                    {suggestionState === "rejected" && <span className="suggestion-badge">Rejected</span>}
                    {suggestion.warning && <span className="ml-auto text-[11px] text-ink-4">{suggestion.warning}</span>}
                  </div>
                  <SuggestionText text={suggestion.text} />
                  <SuggestionActions
                    state={suggestionState}
                    canAccept={canAcceptHere}
                    canReject={canComment}
                    disabled={rootBusy}
                    onAccept={() => accept(suggestion)}
                    onReject={() => {
                      if (!rowActions.blocked(null)) return ops.rejectSuggestion(thread.id);
                    }}
                  />
                </div>
              )}
              <ReactionRow reactions={thread.reactions} names={thread.reactorNames} me={me} canReact={canComment} disabled={rootBusy} onToggle={(emoji) => reactTo(null, thread.reactions, emoji)} />
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
          {canComment && (
            <button
              type="button"
              className="icon-btn h-7 w-7"
              title={thread.resolved ? "Re-open" : "Resolve"}
              aria-label={thread.resolved ? "Re-open" : "Resolve"}
              disabled={rootBusy}
              aria-busy={rootBusy || undefined}
              onClick={resolveThread}
              data-testid="comment-resolve"
            >
              {thread.resolved ? <RotateCcw size={15} /> : <Check size={16} />}
            </button>
          )}
          {(thread.authorId === me || canModerate) && (
            <LazyMenu
              align="end"
              className="w-40"
              trigger={
                <button type="button" className="icon-btn h-7 w-7" aria-label="Comment actions" disabled={rootBusy} aria-busy={rootBusy || undefined}>
                  <MoreHorizontal size={16} />
                </button>
              }
            >
              {thread.authorId === me && !thread.suggestionState && (
                <MenuItem icon={<Pencil size={14} />} disabled={rootBusy} onSelect={editRoot}>
                  Edit
                </MenuItem>
              )}
              <MenuItem icon={<Trash2 size={14} />} className="text-danger" disabled={rootDeleteBlocked} onSelect={deleteRoot}>
                Delete thread
              </MenuItem>
            </LazyMenu>
          )}
        </div>
      </div>
      <CommentActionFeedback state={rootAction} />
      {editingRoot && (
        <div className="mt-1" data-testid="comment-edit">
          <Composer
            placeholder="Edit comment"
            initial={thread.body}
            autoFocus
            editing
            submitLabel="Save"
            onSubmit={(body) => ops.edit(thread.id, body)}
            onSuccess={() => setEditing(null)}
            onCancel={() => setEditing(null)}
          />
        </div>
      )}

      {thread.replies.length > 0 && (
        <div className="mt-3 flex flex-col gap-3 border-l border-line pl-3">
          {thread.replies.map((r) => {
            const block = parseSuggestionBlock(r.body);
            const state = block ? r.suggestionState ?? (outdated ? "outdated" : "pending") : null;
            const editingReply = editing === r.id && !r.suggestionState;
            const replyAction = rowActions.state(r.id);
            const replyBusy = replyAction.pending !== null || replyAction.batch !== null;
            const replyBlocked = replyBusy || rowActions.rootDeleting;
            const editReply = () => setEditing(r.id);
            const deleteReply = () => deleteTarget(r.id);
            return (
              <div key={r.id} data-testid="comment-reply" data-reply-id={r.id} data-state={state ?? undefined}>
                <div className="flex items-start gap-2.5">
                  <AuthorAvatar id={r.authorId} name={r.authorName} src={r.authorAvatar} size={24} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-[13px] font-semibold text-ink" title={r.authorName}>{r.authorName}</span>
                      <span className="shrink-0 text-xs text-ink-4" data-testid="comment-timestamp">
                        {relativeTime(r.createdAt)}
                      </span>
                      <EditedMarker at={r.editedAt} />
                    </div>
                    {!editingReply && (
                      <>
                        <MentionBody body={r.body} className="mt-0.5 text-[13px] leading-5 text-ink-2" />
                        {block && state && (
                          <div className="suggestion-box mt-1.5" onClick={(event) => event.stopPropagation()} data-testid="suggestion-box" data-state={state}>
                            <div className="suggestion-box-head">
                              <Wand2 size={12} aria-hidden />
                              <span>Suggested change</span>
                              {state === "outdated" && (
                                <span className="suggestion-badge" data-testid="suggestion-outdated" title="The quoted text changed since this was suggested">
                                  Outdated
                                </span>
                              )}
                              {state === "accepted" && <span className="suggestion-badge suggestion-badge-ok">Accepted</span>}
                              {state === "rejected" && <span className="suggestion-badge">Rejected</span>}
                              {block.warning && <span className="ml-auto text-[11px] text-ink-4">{block.warning}</span>}
                            </div>
                            <SuggestionText text={block.text} />
                            <SuggestionActions
                              state={state}
                              canAccept={canAcceptHere}
                              canReject={canComment}
                              disabled={replyBlocked}
                              onAccept={() => accept(block, r)}
                              onReject={() => {
                                if (!rowActions.blocked(r.id)) return ops.rejectSuggestion(thread.id, r.id);
                              }}
                            />
                          </div>
                        )}
                        <ReactionRow reactions={r.reactions} names={thread.reactorNames} me={me} canReact={canComment} disabled={replyBlocked} onToggle={(emoji) => reactTo(r.id, r.reactions, emoji)} />
                      </>
                    )}
                  </div>
                  {(r.authorId === me || canModerate) && (
                    <div onClick={(e) => e.stopPropagation()}>
                      <LazyMenu
                        align="end"
                        className="w-36"
                        trigger={
                          <button type="button" className="icon-btn h-6 w-6" aria-label="Reply actions" disabled={replyBlocked} aria-busy={replyBusy || undefined}>
                            <MoreHorizontal size={14} />
                          </button>
                        }
                      >
                        {r.authorId === me && !r.suggestionState && (
                          <MenuItem icon={<Pencil size={14} />} disabled={replyBlocked} onSelect={editReply}>
                            Edit
                          </MenuItem>
                        )}
                        <MenuItem icon={<Trash2 size={14} />} className="text-danger" disabled={replyBlocked} onSelect={deleteReply}>
                          Delete
                        </MenuItem>
                      </LazyMenu>
                    </div>
                  )}
                </div>
                <CommentActionFeedback state={replyAction} />
                {editingReply && (
                  <div className="mt-1" data-testid="comment-edit">
                    <Composer
                      placeholder="Edit reply"
                      initial={r.body}
                      autoFocus
                      editing
                      submitLabel="Save"
                      onSubmit={(body) => ops.edit(thread.id, body, r.id)}
                      onSuccess={() => setEditing(null)}
                      onCancel={() => setEditing(null)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {canComment && !thread.resolved && (
        <div className="mt-3" onClick={(e) => e.stopPropagation()}>
          {replying ? (
            <Composer
              placeholder="Reply…"
              autoFocus
              submitLabel="Reply"
              quote={thread.range && !isDocument ? thread.quote : undefined}
              request={onRequest ? { canEdit: canRequestEdits, defaultMode: request?.mode ?? "suggest" } : undefined}
              onSubmit={(body) => ops.reply(thread.id, body)}
              onSuccess={(_result, body, req) => {
                setReplying(false);
                if (req && onRequest) onRequest(thread.id, body, req.mode);
              }}
              onCancel={() => setReplying(false)}
            />
          ) : (
            <button type="button" className="inline-flex min-h-6 items-center gap-1.5 text-xs font-medium text-ink-3 hover:text-accent" onClick={() => setReplying(true)} data-testid="comment-reply">
              <Reply size={13} /> Reply
            </button>
          )}
        </div>
      )}
      {thread.resolved && (
        <div className="mt-2 inline-flex items-center gap-1 text-xs text-success" data-testid="comment-resolved-state">
          <CheckCheck size={13} /> Resolved {thread.resolvedAt ? relativeTime(thread.resolvedAt) : ""}
        </div>
      )}
    </div>
  );
});

function SuggestionCard({ s, session, active, onReveal, onToast }: { s: SuggestionGroup; session: CollabSession; active: boolean; onReveal: (offset: number) => void; onToast?: CommentsPanelProps["onToast"] }) {
  const canAct = session.role === "owner" || session.role === "editor";
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active]);
  const [error, setError] = useState<string | null>(null);
  const decide = (action: "accept" | "reject") => {
    try {
      if (session.reviewSuggestion(action, s.id)) {
        onToast?.(`${action === "accept" ? "Accepted" : "Rejected"} suggestion from ${s.authorName}.`, "success", { label: "Undo", onClick: () => session.undo() });
      }
    } catch (error) {
      if (!(error instanceof SuggestionConflictError)) throw error;
      setError(error.message);
    }
  };
  return (
    <div
      ref={ref}
      className={cn("rounded-xl border bg-surface p-3", active ? "border-accent shadow-md shadow-accent/10" : "border-line hover:border-line-2")}
      onClick={() => {
        session.setActiveSuggestion(s.id);
        onReveal(s.from);
      }}
      data-testid="suggestion-card"
      data-suggestion-id={s.id}
    >
      <div className="flex items-start gap-2.5">
        <AuthorAvatar id={s.authorId} name={s.authorName} src={s.authorAvatar} size={28} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-[13px] font-semibold text-ink" title={s.authorName}>{s.authorName}</span>
            <span className="shrink-0 text-xs text-ink-4" data-testid="comment-timestamp">
              {relativeTime(s.createdAt)}
            </span>
          </div>
          <div className="mt-0.5 space-y-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-ink-2">
            <span className="font-medium">{s.type === "replace" ? "Replace passage" : s.type === "insert" ? "Add" : "Delete"}:</span>
            {s.before && <del className="block rounded bg-red-50 px-1 text-red-800 dark:bg-red-950/50 dark:text-red-300" data-testid="suggestion-before">{s.before}</del>}
            {s.after && <ins className="block rounded bg-green-50 px-1 text-green-800 dark:bg-green-950/50 dark:text-green-300" data-testid="suggestion-after">{s.after}</ins>}
          </div>
        </div>
      </div>
      {(s.outdated || error) && <p className="mt-2 text-xs text-danger" role="alert">{error ?? "This suggestion overlaps a newer edit. Review the changed text before deciding it."}</p>}
      {canAct && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
          <button type="button" className="btn btn-sm btn-outline gap-1.5 text-success" disabled={s.outdated} onClick={() => decide("accept")} data-testid="suggestion-accept">
            <ThumbsUp size={14} /> Accept
          </button>
          <button type="button" className="btn btn-sm btn-outline gap-1.5 text-danger" disabled={s.outdated} onClick={() => decide("reject")} data-testid="suggestion-reject">
            <ThumbsDown size={14} /> Reject
          </button>
        </div>
      )}
    </div>
  );
}

/** Threads of a review that still exist in the document (a deleted thread simply drops out). */
function reviewThreads(review: ReviewDto, threads: CommentThread[]): CommentThread[] {
  return threads.filter((t) => review.threadIds.includes(t.id));
}

/**
 * A review is open while one of its threads is unresolved or still carries a suggestion that can be
 * applied. Once every thread is resolved and every suggestion is decided or set aside (outdated on a
 * resolved thread, #2327), or all of its threads were deleted, it is resolved and lists at the top of
 * the Resolved tab instead of Open (Burke, task #994).
 */
export function isReviewOpen(review: ReviewDto, threads: CommentThread[], text: string): boolean {
  const mine = reviewThreads(review, threads);
  if (mine.some((t) => !t.resolved)) return true;
  return commentSuggestionTargets(mine, text).some((target) => isLiveSuggestionState(target.state, target.thread.resolved));
}

function snapshotCommentSuggestionTarget(session: CollabSession, target: CommentSuggestionTarget): CommentSuggestionBatchTarget | null {
  const replyId = target.reply?.id ?? null;
  const identity = storedCommentTargetIdentity(session, target.thread.id, replyId);
  const current = session.comments.get(target.thread.id);
  const currentBody = replyId === null ? current?.body : current?.replies.find((reply) => reply.id === replyId)?.body;
  if (!identity || currentBody !== (target.reply?.body ?? target.thread.body) || parseSuggestionBlock(currentBody ?? "")?.text !== target.block.text) return null;
  return Object.freeze({
    kind: "comment-suggestion",
    key: commentTargetKey(target.thread.id, replyId),
    threadId: target.thread.id,
    replyId,
    identity,
    body: currentBody,
    proposed: target.block.text,
    initiallyOutdated: target.state === "outdated",
  });
}

function snapshotCommentResolveTarget(session: CollabSession, thread: CommentThread): CommentResolveBatchTarget | null {
  const identity = storedCommentTargetIdentity(session, thread.id, null);
  const current = session.comments.get(thread.id);
  if (!identity || !current || current.resolved) return null;
  return Object.freeze({
    kind: "comment-resolve",
    key: commentTargetKey(thread.id, null),
    threadId: thread.id,
    replyId: null,
    identity,
  });
}

function indexLocalSuggestionGroups(groups: readonly SuggestionGroup[]): ReadonlyMap<string, SuggestionGroup> {
  return new Map(groups.map((group) => [group.id, group]));
}

function snapshotLocalSuggestionTarget(
  session: CollabSession,
  suggestion: SuggestionGroup,
  currentGroups: ReadonlyMap<string, SuggestionGroup>,
): LocalSuggestionBatchTarget | null {
  const memberIds = suggestion.members.map((member) => member.id);
  const memberIdentities = memberIds.map((id) => session.suggestions.ymap.get(id));
  if (memberIdentities.some((identity) => !identity)) return null;
  const current = currentGroups.get(suggestion.id);
  if (!current || current.members.map((member) => member.id).join("\0") !== memberIds.join("\0") || current.before !== suggestion.before || current.after !== suggestion.after) return null;
  return Object.freeze({
    kind: "local-suggestion",
    key: localSuggestionTargetKey(suggestion.id),
    suggestionId: suggestion.id,
    memberIds: Object.freeze(memberIds),
    memberIdentities: Object.freeze(memberIdentities as object[]),
    before: suggestion.before,
    after: suggestion.after,
  });
}

function snapshotLocalSuggestionTargets(
  session: CollabSession,
  sources: readonly SuggestionGroup[],
  currentGroups: readonly SuggestionGroup[],
): readonly (LocalSuggestionBatchTarget | null)[] {
  const index = indexLocalSuggestionGroups(currentGroups);
  return sources.map((source) => snapshotLocalSuggestionTarget(session, source, index));
}

function commentSuggestionTargetStatus(session: CollabSession, target: CommentSuggestionBatchTarget): "ready" | "outdated" | "missing" {
  if (!sameCommentTargetIdentity(session, target)) return "missing";
  const thread = session.comments.get(target.threadId);
  const item = target.replyId === null ? thread : thread?.replies.find((reply) => reply.id === target.replyId);
  if (!thread || !item || item.body !== target.body || parseSuggestionBlock(item.body)?.text !== target.proposed) return "missing";
  if (item.suggestionState) return "outdated";
  return isSuggestionOutdated(thread, session.ytext.toString()) ? "outdated" : "ready";
}

function resolveTargetStatus(session: CollabSession, target: CommentResolveBatchTarget): "ready" | "outdated" | "missing" {
  if (!sameCommentTargetIdentity(session, target)) return "missing";
  const thread = session.comments.get(target.threadId);
  if (!thread) return "missing";
  return thread.resolved ? "outdated" : "ready";
}

function sameCommentBatchTargetDefinition(session: CollabSession, target: CommentSuggestionBatchTarget | CommentResolveBatchTarget): boolean {
  if (!sameCommentTargetIdentity(session, target)) return false;
  if (target.kind === "comment-resolve") return session.comments.get(target.threadId) !== null;
  const thread = session.comments.get(target.threadId);
  const item = target.replyId === null ? thread : thread?.replies.find((reply) => reply.id === target.replyId);
  return !!item && item.body === target.body && parseSuggestionBlock(item.body)?.text === target.proposed;
}

function commentBatchResult(owner: CommentBatchOwner, done: number, failed: number, skipped: number): { message: string; kind: "success" | "error" } {
  const accepting = owner.action === "review-accept" || owner.action === "suggestions-accept";
  const resolving = owner.action === "review-resolve";
  const noun = resolving ? "comment" : "suggestion";
  const verb = resolving ? "Resolved" : accepting ? "Accepted" : "Rejected";
  const author = owner.authorName ? ` from ${owner.authorName}` : "";
  const base = `${verb} ${done} ${noun}${done === 1 ? "" : "s"}${author}.`;
  if (failed === 0 && skipped === 0) return { message: base, kind: "success" };
  return {
    message: `${base.slice(0, -1)} (${done} done, ${failed} failed, ${skipped} outdated skipped).`,
    kind: failed > 0 ? "error" : "success",
  };
}

function sameLocalSuggestionTarget(
  left: LocalSuggestionBatchTarget | null,
  right: LocalSuggestionBatchTarget | null,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.key === right.key &&
    left.suggestionId === right.suggestionId &&
    left.before === right.before &&
    left.after === right.after &&
    left.memberIds.length === right.memberIds.length &&
    left.memberIds.every((id, index) => id === right.memberIds[index]) &&
    left.memberIdentities.length === right.memberIdentities.length &&
    left.memberIdentities.every((identity, index) => identity === right.memberIdentities[index])
  );
}

async function executeCommentBatch(
  coordinator: CommentRowActionCoordinator,
  owner: CommentBatchOwner,
  ops: Pick<ReturnType<typeof useCommentOps>, "acceptSuggestion" | "rejectSuggestion" | "resolve">,
  onToast?: CommentsPanelProps["onToast"],
  reviewSuggestion?: CollabSession["reviewSuggestion"],
) {
  let done = 0;
  let failed = 0;
  let skipped = 0;
  let index = 0;
  const accepting = owner.action === "review-accept" || owner.action === "suggestions-accept";
  const localTargets = owner.targets.filter((target): target is LocalSuggestionBatchTarget => target.kind === "local-suggestion");

  if (localTargets.length > 0) {
    if (!currentCommentBatchContext(coordinator, owner)) return;
    const currentReviewSuggestion = owner.session.reviewSuggestion;
    const currentLocalGroups = owner.session.suggestions.groups(owner.session.ytext.toString());
    const currentLocalTargets = snapshotLocalSuggestionTargets(owner.session, currentLocalGroups, currentLocalGroups);
    const exactLocalBatch =
      reviewSuggestion !== undefined &&
      currentReviewSuggestion === reviewSuggestion &&
      currentLocalGroups.length === localTargets.length &&
      currentLocalTargets.length === localTargets.length &&
      currentLocalTargets.every((target, targetIndex) =>
        sameLocalSuggestionTarget(target, localTargets[targetIndex] ?? null),
      ) &&
      currentLocalGroups.every((group) => !group.outdated);
    if (!exactLocalBatch) {
      skipped += owner.targets.length;
      index = owner.targets.length;
    } else {
      try {
        const decided = reviewSuggestion.call(owner.session, accepting ? "acceptAll" : "rejectAll");
        done += Math.min(decided, localTargets.length);
        skipped += Math.max(0, localTargets.length - decided);
      } catch (error) {
        if (!currentCommentBatchContext(coordinator, owner)) return;
        if (error instanceof SuggestionConflictError) {
          skipped += owner.targets.length;
          index = owner.targets.length;
        } else {
          failed += localTargets.length;
        }
      }
      if (!currentCommentBatchContext(coordinator, owner)) return;
      index = Math.max(index, localTargets.length);
    }
  }

  for (; index < owner.targets.length; index++) {
    const target = owner.targets[index];
    if (!currentCommentBatchContext(coordinator, owner)) return;
    if (target.kind === "local-suggestion") continue;
    const status = target.kind === "comment-resolve" ? resolveTargetStatus(owner.session, target) : commentSuggestionTargetStatus(owner.session, target);
    if (status === "missing") {
      skipped += owner.targets.length - index;
      break;
    }
    if (status === "outdated" && (target.kind === "comment-resolve" || accepting)) {
      skipped++;
      continue;
    }

    try {
      const ok =
        target.kind === "comment-resolve"
          ? (await ops.resolve(target.threadId, true), true)
          : accepting
            ? await ops.acceptSuggestion(target.threadId, target.proposed, target.replyId ?? undefined)
            : await ops.rejectSuggestion(target.threadId, target.replyId ?? undefined);
      if (!currentCommentBatchContext(coordinator, owner)) return;
      if (!sameCommentBatchTargetDefinition(owner.session, target)) {
        skipped += owner.targets.length - index;
        break;
      }
      if (ok) done++;
      else if (target.kind === "comment-suggestion" && accepting && commentSuggestionTargetStatus(owner.session, target) === "outdated") skipped++;
      else failed++;
    } catch {
      if (!currentCommentBatchContext(coordinator, owner)) return;
      if (!sameCommentBatchTargetDefinition(owner.session, target)) {
        skipped += owner.targets.length - index;
        break;
      }
      failed++;
    }
  }

  if (!currentCommentBatchContext(coordinator, owner)) return;
  releaseCommentBatch(coordinator, owner);
  const result = commentBatchResult(owner, done, failed, skipped);
  onToast?.(result.message, result.kind);
}

const REVIEW_CARD_CLASS = "review-card";
const REVIEW_HEADER_CLASS = "flex items-start gap-2.5";
const REVIEW_TOGGLE_CLASS = "icon-btn h-7 w-7 shrink-0";
const REVIEW_SUGGESTION_ACTIONS_CLASS = "@container mt-2 grid grid-cols-2 gap-2";
const REVIEW_RESOLVE_ACTIONS_CLASS = "mt-2 flex";
const REVIEW_ACCEPT_CLASS = "btn btn-sm btn-primary min-w-0 gap-1.5 whitespace-nowrap px-2";
const REVIEW_REJECT_CLASS = "btn btn-sm btn-outline min-w-0 gap-1.5 whitespace-nowrap px-2";
const REVIEW_RESOLVE_CLASS = "btn btn-sm btn-outline gap-1.5 whitespace-nowrap";
// Resolve all beside Reject all, when nothing of the review can be applied: the step that changes no suggestion leads.
const REVIEW_RESOLVE_LEAD_CLASS = "btn btn-sm btn-primary min-w-0 gap-1.5 whitespace-nowrap px-2";
const REVIEW_NOTE_CLASS = "mt-1 text-xs leading-[18px] text-ink-2";
const REVIEW_OPEN_SUGGESTIONS_CLASS = "inline-flex items-center gap-1 whitespace-nowrap font-medium text-accent hover:underline";
const REVIEW_REJECT_TITLE = "Reject all suggestions";
const REVIEW_THREADS_CLASS = "mt-2 flex flex-col gap-1 border-t border-line pt-2";
const REVIEW_THREAD_LINK_CLASS = "flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-surface-2";
const SUGGESTION_BATCH_ACTIONS_CLASS = "flex items-center justify-end gap-2 text-xs";
const SUGGESTION_BATCH_ACCEPT_CLASS = "btn btn-sm btn-ghost text-success";
const SUGGESTION_BATCH_REJECT_CLASS = "btn btn-sm btn-ghost text-danger";

interface ReviewCardDecisions {
  readonly actionRegion: "suggestions" | "resolve" | null;
  readonly resolveWithReject: boolean;
  readonly partial: boolean;
  readonly waiting: number;
  readonly setAside: number;
  readonly note: string | null;
  readonly offersOpenSuggestions: boolean;
  readonly countsSuffix: string;
}

/**
 * What a review card says and offers, from the states of its suggestions (#2327):
 *  - something can be applied and the viewer may edit: Accept all + Reject all;
 *  - nothing can be applied and a thread is open: Resolve all (anyone who may comment), with Reject all
 *    beside it while undecided suggestions remain and the viewer may edit. Resolve all decides nothing;
 *  - the sentence says why some or all undecided suggestions cannot be applied, and points to the
 *    Suggestions tab when a pending tracked suggestion is the cause.
 */
function reviewCardDecisions({
  canEdit,
  canComment,
  suggestions,
  unresolved,
  waiting,
}: {
  canEdit: boolean;
  canComment: boolean;
  suggestions: readonly { state: CommentSuggestionState; threadResolved: boolean }[];
  unresolved: number;
  waiting: number;
}): ReviewCardDecisions {
  const pending = suggestions.filter((target) => isLiveSuggestionState(target.state, target.threadResolved));
  const applicable = pending.filter((target) => target.state === "pending").length;
  const setAside = suggestions.filter((target) => target.state === "outdated" && target.threadResolved).length;
  const actionRegion = canEdit && applicable > 0 ? "suggestions" : canComment && applicable === 0 && unresolved > 0 ? "resolve" : null;
  const note = reviewSuggestionNote({ undecided: pending.length, applicable, waiting });
  return Object.freeze({
    actionRegion,
    resolveWithReject: actionRegion === "resolve" && canEdit && pending.length > 0,
    partial: applicable !== pending.length,
    waiting,
    setAside,
    note,
    offersOpenSuggestions: note !== null && waiting > 0,
    countsSuffix: suggestions.length === 0 || pending.length > 0 ? "" : setAside > 0 ? ` · ${setAside} outdated, not decided` : " · all decided",
  });
}

/** Buttons a batch on this card would act on: the region's own targets, so a busy row blocks exactly what it conflicts with. */
function reviewCardRenderedTargets(
  decisions: Pick<ReviewCardDecisions, "actionRegion" | "resolveWithReject">,
  pending: number,
  suggestionTargets: readonly CommentSuggestionBatchTarget[],
  resolveTargets: readonly CommentResolveBatchTarget[],
): readonly CommentBatchTarget[] {
  if (decisions.actionRegion === "suggestions") return suggestionTargets;
  if (decisions.actionRegion === "resolve") return decisions.resolveWithReject ? [...resolveTargets, ...suggestionTargets] : resolveTargets;
  return pending > 0 ? suggestionTargets : resolveTargets;
}

function reviewNoteId(reviewId: string): string {
  return `review-note-${reviewId}`;
}

const ReviewCard = memo(function ReviewCard({ review, threads, session, text, pendingInsertions, ops, coordinator, onToast, onOpenSuggestions }: { review: ReviewDto; threads: CommentThread[]; session: CollabSession; text: string; pendingInsertions: readonly PendingInsertionRange[]; ops: ReturnType<typeof useCommentOps>; coordinator: CommentRowActionCoordinator; onToast?: CommentsPanelProps["onToast"]; onOpenSuggestions: () => void }) {
  const [open, setOpen] = useState(false);
  const canEdit = session.role === "owner" || session.role === "editor";
  const canComment = session.canComment;
  const mine = reviewThreads(review, threads);
  const withSuggestion = commentSuggestionTargets(mine, text);
  const pending = withSuggestion.filter((target) => isLiveSuggestionState(target.state, target.thread.resolved));
  const applicable = pending.filter((target) => target.state === "pending");
  const unresolved = mine.filter((t) => !t.resolved);
  const renderedSuggestionTargets = pending.map((target) => snapshotCommentSuggestionTarget(session, target)).filter((target): target is CommentSuggestionBatchTarget => target !== null);
  const renderedResolveTargets = unresolved.map((thread) => snapshotCommentResolveTarget(session, thread)).filter((target): target is CommentResolveBatchTarget => target !== null);
  const decisions = reviewCardDecisions({
    canEdit,
    canComment,
    suggestions: withSuggestion.map((target) => ({ state: target.state, threadResolved: target.thread.resolved })),
    unresolved: unresolved.length,
    waiting: pending.filter((target) => target.state === "outdated" && suggestionOutdatedCause(target.thread, text, pendingInsertions) === "pending-suggestion").length,
  });
  const scope = reviewBatchScope(review.id);
  const renderedTargets = reviewCardRenderedTargets(decisions, pending.length, renderedSuggestionTargets, renderedResolveTargets);
  const batchState = useCommentBatchState(coordinator, scope, renderedTargets);
  const busy = batchState.owner !== null;
  const { partial, note, resolveWithReject, actionRegion } = decisions;
  const noteId = reviewNoteId(review.id);
  const describedBy = note === null ? undefined : noteId;
  const acceptTitle = partial ? `Accept all suggestions (${applicable.length} of ${pending.length}; outdated ones are skipped)` : "Accept all suggestions";
  const runBatch = (kind: "accept" | "reject" | "resolve") => {
    const owner = claimCommentBatch(coordinator, {
      scope,
      review,
      authorName: review.authorName,
      action: kind === "accept" ? "review-accept" : kind === "reject" ? "review-reject" : "review-resolve",
      targets: kind === "resolve" ? renderedResolveTargets : renderedSuggestionTargets,
    });
    if (owner) void executeCommentBatch(coordinator, owner, ops, onToast);
  };
  const rejectAll = (
    <button
      type="button"
      className={REVIEW_REJECT_CLASS}
      disabled={busy || batchState.blocked || renderedSuggestionTargets.length !== pending.length}
      aria-busy={batchState.owner?.action === "review-reject" || undefined}
      aria-describedby={describedBy}
      onClick={() => runBatch("reject")}
      title={REVIEW_REJECT_TITLE}
      aria-label={REVIEW_REJECT_TITLE}
      data-testid="review-reject-all"
    >
      {batchState.owner?.action === "review-reject" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <X size={13} aria-hidden />}
      {batchState.owner?.action === "review-reject" ? "Rejecting…" : "Reject all"}
    </button>
  );

  return (
    <div className={REVIEW_CARD_CLASS} data-testid="review-card" data-review-id={review.id} data-verdict={review.verdict}>
      <div className={REVIEW_HEADER_CLASS} data-testid="review-header">
        <AuthorAvatar id={review.collabAuthorId} name={review.authorName} size={28} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className={cn("text-[13px] font-semibold", verdictTone(review.verdict))} data-testid="review-verdict">
              {reviewVerdictLabel(review.authorName, review.verdict)}
            </span>
            <span className="text-xs text-ink-4" data-testid="comment-timestamp">
              {relativeTime(new Date(review.createdAt).getTime())}
            </span>
          </div>
          <div className="text-xs text-ink-3" data-testid="review-counts">
            {reviewSummaryLabel(mine.length, withSuggestion.length)}
            {decisions.countsSuffix && <span>{decisions.countsSuffix}</span>}
          </div>
          {/* Why some or all of the undecided suggestions cannot be applied, in words; the buttons below point at it (#2327). */}
          {note !== null && (
            <div className={REVIEW_NOTE_CLASS} data-testid="review-note">
              <span id={noteId}>{note}</span>
              {decisions.offersOpenSuggestions && " "}
              {decisions.offersOpenSuggestions && (
                <button type="button" className={REVIEW_OPEN_SUGGESTIONS_CLASS} onClick={onOpenSuggestions} data-testid="review-open-suggestions">
                  Open Suggestions <ArrowRight size={12} aria-hidden />
                </button>
              )}
            </div>
          )}
          {review.summary && <MentionBody body={review.summary} className="mt-1 text-[13px] leading-5 text-ink-2" />}
        </div>
        <button type="button" className={REVIEW_TOGGLE_CLASS} onClick={() => setOpen(!open)} aria-expanded={open} aria-label={open ? "Collapse review" : "Expand review"} data-testid="review-toggle">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </button>
      </div>
      {/* Two equal columns, single-line labels at every panel width (280–720 px). The "(n of m)" count only
          shows once the row is wide enough for it; the tooltip always carries the full wording. */}
      {actionRegion === "suggestions" && (
        <div className={REVIEW_SUGGESTION_ACTIONS_CLASS} data-testid="review-actions">
          <button
            type="button"
            className={REVIEW_ACCEPT_CLASS}
            disabled={busy || batchState.blocked || renderedSuggestionTargets.length !== pending.length || applicable.length === 0}
            aria-busy={batchState.owner?.action === "review-accept" || undefined}
            aria-describedby={describedBy}
            onClick={() => runBatch("accept")}
            title={acceptTitle}
            aria-label={acceptTitle}
            data-testid="review-accept-all"
          >
            {batchState.owner?.action === "review-accept" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <CheckCheck size={13} aria-hidden />}
            {batchState.owner?.action === "review-accept" ? "Accepting…" : "Accept all"}
            {partial && <span className="hidden text-[11px] opacity-80 @min-[18rem]:inline">({applicable.length} of {pending.length})</span>}
          </button>
          {rejectAll}
        </div>
      )}
      {/* Nothing can be applied but comments are still open: one click clears the review from Open. Resolve all decides
          no suggestion; while undecided (outdated) ones remain, Reject all sits beside it (#2327). */}
      {actionRegion === "resolve" && (
        <div className={resolveWithReject ? REVIEW_SUGGESTION_ACTIONS_CLASS : REVIEW_RESOLVE_ACTIONS_CLASS} data-testid="review-actions">
          <button
            type="button"
            className={resolveWithReject ? REVIEW_RESOLVE_LEAD_CLASS : REVIEW_RESOLVE_CLASS}
            disabled={busy || batchState.blocked || renderedResolveTargets.length !== unresolved.length}
            aria-busy={batchState.owner?.action === "review-resolve" || undefined}
            aria-describedby={describedBy}
            onClick={() => runBatch("resolve")}
            title={`Resolve the ${unresolved.length === 1 ? "open comment" : `${unresolved.length} open comments`} of this review`}
            data-testid="review-resolve-all"
          >
            {batchState.owner?.action === "review-resolve" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Check size={13} aria-hidden />}
            {batchState.owner?.action === "review-resolve" ? "Resolving…" : "Resolve all"}
          </button>
          {resolveWithReject && rejectAll}
        </div>
      )}
      {open && (
        <ul className={REVIEW_THREADS_CLASS} data-testid="review-threads">
          {mine.map((t) => {
            const targets = withSuggestion.filter((target) => target.thread.id === t.id);
            const pendingTargets = targets.filter((target) => target.state === "pending" || target.state === "outdated");
            const state = targets.length === 1 ? targets[0].state : pendingTargets.length > 0 ? `${pendingTargets.length} pending` : targets.length > 0 ? "all decided" : null;
            return (
              <li key={t.id} data-testid="review-thread-row">
                <button type="button" className={REVIEW_THREAD_LINK_CLASS} onClick={() => session.setActiveComment(t.id)} data-testid="review-thread-link" data-thread-id={t.id}>
                  {t.resolved ? <CheckCheck size={12} className="shrink-0 text-success" aria-label="Resolved" /> : <MessageSquare size={12} className="shrink-0 text-ink-4" />}
                  <span className="min-w-0 flex-1 truncate text-ink-2" title={t.quote}>
                    {t.quote || "(comment)"}
                  </span>
                  {state && <span className="suggestion-badge shrink-0">{state}</span>}
                </button>
              </li>
            );
          })}
          {mine.length === 0 && <li className="px-1.5 text-xs italic text-ink-4">The comments of this review were deleted.</li>}
        </ul>
      )}
    </div>
  );
});

interface ReviewLoadState {
  documentId: string;
  reviews: ReviewDto[];
  loaded: boolean;
  loading: boolean;
  error: boolean;
}

interface ReviewLoadCoordinator {
  mounted: boolean;
  initialized: boolean;
  documentId: string;
  threadCount: number;
  version: number;
  request: { documentId: string; version: number } | null;
}

function initialReviewLoadState(documentId: string): ReviewLoadState {
  return { documentId, reviews: [], loaded: false, loading: true, error: false };
}

/** Review cards for the document; thread-count changes coalesce behind one stale-safe request. */
function useReviews(session: CollabSession): ReviewLoadState & { retry: () => void } {
  const threadCount = useSessionValue(session, (s) => s.comments.ymap.size);
  const [state, setState] = useState<ReviewLoadState>(() => initialReviewLoadState(session.docId));
  const coordinator = useRef<ReviewLoadCoordinator>({
    mounted: true,
    initialized: false,
    documentId: session.docId,
    threadCount,
    version: 0,
    request: null,
  });

  const load = useCallback(function loadReviews() {
    const current = coordinator.current;
    if (!current.mounted || current.request) return;

    const request = { documentId: current.documentId, version: current.version };
    current.request = request;
    setState((previous) =>
      previous.documentId === request.documentId
        ? { ...previous, loading: true }
        : initialReviewLoadState(request.documentId),
    );

    const settle = (reviews: ReviewDto[] | null) => {
      const latest = coordinator.current;
      if (latest.request !== request) return;
      latest.request = null;
      if (!latest.mounted) return;
      if (request.documentId !== latest.documentId || request.version !== latest.version) {
        loadReviews();
        return;
      }
      setState((previous) => {
        if (previous.documentId !== request.documentId) return previous;
        if (reviews === null) return { ...previous, loading: false, error: true };
        return { ...previous, reviews, loaded: true, loading: false, error: false };
      });
    };

    void api.documents.reviews(request.documentId).then(
      (response) => settle(response.reviews),
      () => settle(null),
    );
  }, []);

  useEffect(() => {
    const current = coordinator.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
      current.version += 1;
    };
  }, []);

  useLayoutEffect(() => {
    const current = coordinator.current;
    current.mounted = true;
    if (!current.initialized || current.documentId !== session.docId) {
      current.initialized = true;
      current.documentId = session.docId;
      current.threadCount = threadCount;
      current.version += 1;
      setState(initialReviewLoadState(session.docId));
      load();
    }
  }, [load, session.docId, threadCount]);

  useEffect(() => {
    const current = coordinator.current;
    if (!current.mounted || current.documentId !== session.docId || current.threadCount === threadCount) return;
    current.threadCount = threadCount;
    current.version += 1;
    load();
  }, [load, session.docId, threadCount]);

  const retry = useCallback(() => {
    const current = coordinator.current;
    if (!current.mounted || current.documentId !== session.docId || current.request) return;
    current.version += 1;
    load();
  }, [load, session.docId]);

  const visibleState = state.documentId === session.docId ? state : initialReviewLoadState(session.docId);
  return { ...visibleState, retry };
}

/** Accept all / Reject all for every pending suggestion on the Suggestions tab, decided as one owned batch. */
function SuggestionBatchActions({
  session,
  localSources,
  commentSources,
  targets,
  coordinator,
  batchOwner,
  blocked,
  ops,
  onToast,
}: {
  session: CollabSession;
  localSources: readonly SuggestionGroup[];
  commentSources: readonly CommentSuggestionTarget[];
  targets: readonly CommentBatchTarget[];
  coordinator: CommentRowActionCoordinator;
  batchOwner: CommentBatchOwner | null;
  blocked: boolean;
  ops: ReturnType<typeof useCommentOps>;
  onToast: CommentsPanelProps["onToast"];
}) {
  const accepting = batchOwner?.action === "suggestions-accept";
  const rejecting = batchOwner?.action === "suggestions-reject";
  // Every pending suggestion must have a current target, and an outdated local one can be neither accepted nor rejected in bulk.
  const rejectDisabled =
    batchOwner !== null ||
    blocked ||
    targets.length !== localSources.length + commentSources.length ||
    localSources.some((target) => target.outdated);
  const acceptDisabled =
    rejectDisabled || (localSources.length === 0 && commentSources.every((target) => target.state === "outdated"));
  const run = (accept: boolean) => {
    // A role change can land before the panel re-renders; only owners and editors may decide suggestions.
    if (session.role !== "owner" && session.role !== "editor") return;
    if (accept ? acceptDisabled : rejectDisabled) return;
    const owner = claimCommentBatch(coordinator, {
      scope: SUGGESTIONS_SCOPE,
      review: null,
      authorName: null,
      action: accept ? "suggestions-accept" : "suggestions-reject",
      targets,
    });
    if (owner) void executeCommentBatch(coordinator, owner, ops, onToast, session.reviewSuggestion);
  };
  return (
    <div className={SUGGESTION_BATCH_ACTIONS_CLASS} data-testid="suggestion-batch-actions">
      <button
        type="button"
        className={SUGGESTION_BATCH_ACCEPT_CLASS}
        disabled={acceptDisabled}
        aria-busy={accepting || undefined}
        onClick={() => run(true)}
        data-testid="accept-all"
      >
        {accepting ? "Accepting…" : "Accept all"}
      </button>
      <button
        type="button"
        className={SUGGESTION_BATCH_REJECT_CLASS}
        disabled={rejectDisabled}
        aria-busy={rejecting || undefined}
        onClick={() => run(false)}
        data-testid="reject-all"
      >
        {rejecting ? "Rejecting…" : "Reject all"}
      </button>
    </div>
  );
}

const COMMENTS_PANEL_CLASS = "flex w-[340px] shrink-0 flex-col border-l border-line bg-surface-2";
const COMMENTS_HEADER_CLASS = "flex h-12 items-center justify-between border-b border-line pl-4 pr-2";
const COMMENTS_CLOSE_CLASS = "icon-btn h-8 w-8";
const COMMENTS_NAV_ROW_CLASS = "flex items-center gap-1 border-b border-line px-3 py-2";
const COMMENTS_TABLIST_CLASS = "flex min-w-0 flex-1 gap-1";
const COMMENTS_TAB_BASE_CLASS = "rounded-md px-2.5 py-1 text-xs font-medium";
const COMMENTS_TAB_SELECTED_CLASS = "bg-surface text-ink shadow-sm ring-1 ring-line";
const COMMENTS_TAB_IDLE_CLASS = "text-ink-3 hover:text-ink";
const COMMENTS_TABPANEL_CLASS = "scrollbar-thin flex flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto p-3";
const COMMENTS_EMPTY_SUGGESTIONS_CLASS = "mb-3 flex flex-wrap items-center justify-center gap-1 text-ink-3";
const COMMENTS_EMPTY_SUGGESTIONS_BUTTON_CLASS = "inline-flex items-center gap-1 font-medium text-accent hover:underline";
const COMMENT_TABS: readonly { id: Tab; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "resolved", label: "Resolved" },
  { id: "suggestions", label: "Suggestions" },
];

export function CommentsPanel({
  session,
  onClose,
  onReveal,
  onPendingDone,
  onCancelRequest,
  onConnectAgent,
  focusTab,
  documentComposer,
  focusOnMount = false,
  quietMount = false,
  onToast,
}: CommentsPanelProps) {
  const [visit] = useState<CommentPanelVisit>(() => ({ marker: "comment-panel-visit" }));
  const [quietDraft] = useState(() => (quietMount ? { pendingId: session.pendingCommentId } : null));
  // Threads are selected on their own so a change elsewhere (active thread, reveal, pending composer)
  // keeps the same thread objects and the memoised cards skip their render.
  const threads = useSessionValue(session, (s) => s.comments.list(), jsonEqual);
  const actionCoordinator = useCommentRowActionCoordinator(session, visit, threads);
  const text = useSessionValue(session, (s) => s.ytext.toString());
  const { suggestions, activeCommentId, activeSuggestionId, revealSeq, pending, pendingId, mode, canEdit } = useSessionValue(
    session,
    (s) => ({
      suggestions: s.suggestions.groups(text),
      activeCommentId: s.activeCommentId,
      activeSuggestionId: s.activeSuggestionId,
      revealSeq: s.revealSeq,
      pending: s.pendingComment,
      pendingId: s.pendingCommentId,
      mode: s.mode,
      canEdit: s.canEdit,
    }),
    jsonEqual,
  );
  const ops = useCommentOps(session);
  // A replacement session gets its own lazy-load gate: an old picker opening must not eagerly fetch the new viewer.
  const tokenViewerLogin = session.user.login?.toLowerCase() ?? null;
  const tokenViewerName = session.user.name;
  const [tokenRequestIdentity, setTokenRequestIdentity] = useState<{ session: CollabSession; viewerLogin: string; viewerName: string } | null>(null);
  const withOwnTokens =
    tokenViewerLogin !== null &&
    tokenRequestIdentity?.session === session &&
    tokenRequestIdentity.viewerLogin === tokenViewerLogin &&
    tokenRequestIdentity.viewerName === tokenViewerName;
  const requestOwnTokens = useCallback(() => {
    if (tokenViewerLogin === null) return;
    setTokenRequestIdentity((current) =>
      current?.session === session && current.viewerLogin === tokenViewerLogin && current.viewerName === tokenViewerName
        ? current
        : { session, viewerLogin: tokenViewerLogin, viewerName: tokenViewerName },
    );
  }, [session, tokenViewerLogin, tokenViewerName]);
  const { candidates, tokenCount } = useMentionCandidates(session, withOwnTokens);
  // "Connect an agent" under the picker for a user whose token list came back empty, until dismissed (#1025).
  const [connectDismissed, setConnectDismissed] = useState(readConnectDismissed);
  const dismissConnect = useCallback(() => {
    setConnectDismissed(true);
    try {
      window.localStorage.setItem(AGENT_CONNECT_DISMISSED_KEY, "1");
    } catch {
      // Storage unavailable: the row still goes away for this panel.
    }
  }, []);
  const mentionValue = useMemo<MentionCandidatesValue>(
    () => ({
      candidates,
      viewerLogin: session.user.login ?? null,
      onPickerOpen: requestOwnTokens,
      connect: { due: tokenCount === 0 && !connectDismissed, onConnectAgent, onDismiss: dismissConnect },
    }),
    [candidates, session.user.login, requestOwnTokens, tokenCount, connectDismissed, onConnectAgent, dismissConnect],
  );
  // The agent entries only, and the same reference while they read the same: the cards' request chips read this
  // and stay out of every other candidate change (#1382).
  const agents = useMemo(() => candidates.filter((c) => c.agent), [candidates]);
  const agentCandidates = useStableValue(agents, (a, b) => a === b || jsonEqual(agentNameTuples(a), agentNameTuples(b)));
  const agentNamesValue = useMemo<AgentNamesValue>(
    () => ({ viewerLogin: session.user.login ?? null, nameOf: (login) => displayNameOf(agentCandidates, login) }),
    [agentCandidates, session.user.login],
  );
  const requests = useThreadRequests(session);
  /**
   * A comment that mentions an agent is also a request. The comment goes through the shared doc as usual and the
   * request follows over REST, after the server has that thread: `createRequest` checks `threadId` against the live
   * doc and answers 404 otherwise, so this waits for the sync ack and retries briefly. The request is addressed to
   * the first agent the body mentions (a reply may name a different agent than the thread's root comment). A failed
   * request never loses the comment; the toast says why, or to mention the agent again.
   */
  const postAgentRequest = useCallback(
    async (threadId: string, body: string, mode: AgentRequestMode, selection: { from: number; to: number; quote: string } | null) => {
      await waitForSynced(session);
      const [addressee] = parseAgentMentions(body);
      const payload = {
        mode,
        instruction: requestInstruction(body),
        selection: selection ? { ...selection, quote: selection.quote.slice(0, REQUEST_QUOTE_MAX) } : null,
        threadId,
        agent: addressee ? `${addressee.login}/${addressee.agent}` : null,
      };
      const delays = [0, 250, 500, 1000];
      for (let i = 0; i < delays.length; i++) {
        if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
        try {
          await api.documents.createRequest(session.docId, payload);
          return;
        } catch (err) {
          const status = (err as { status?: unknown }).status;
          if (status === 404 && i < delays.length - 1) continue;
          console.debug("[comments] agent request not posted", err);
          // 400 (unknown agent) and 403 (the owner has not opened the agent to others) carry a message worth showing as is.
          const message = (status === 400 || status === 403) && err instanceof Error && err.message ? err.message : null;
          onToast?.(message ? `The comment is posted, but the request was refused: ${message}` : "The comment is posted, but the request did not reach the agent — mention them again.", "error");
          return;
        }
      }
    },
    [session, onToast],
  );
  const requestFromThread = useCallback(
    (threadId: string, body: string, mode: AgentRequestMode) => {
      const thread = session.comments.list().find((t) => t.id === threadId);
      // A document thread asks about the whole document: selection: null, like the pending composer below.
      const selection = thread?.range && !isDocumentRange(thread.range) ? { from: thread.range.from, to: thread.range.to, quote: thread.quote } : null;
      void postAgentRequest(threadId, body, mode, selection);
    },
    [session, postAgentRequest],
  );
  const { reviews, loaded: reviewsLoaded, loading: reviewsLoading, error: reviewsError, retry: retryReviews } = useReviews(session);
  useLayoutEffect(() => syncCommentBatchReviews(actionCoordinator, reviews), [actionCoordinator, reviews]);
  const unreadRefs = useUnreadRefs(session.docId);
  const hasUnread = (t: CommentThread) => unreadRefs.has(t.id) || t.replies.some((r) => unreadRefs.has(r.id));
  const open = threads.filter((t) => !t.resolved);
  const resolved = threads.filter((t) => t.resolved);
  // Decided reviews leave Open: a card sits in Open while a thread of its is unresolved or a suggestion is pending.
  const openReviews = reviews.filter((r) => isReviewOpen(r, threads, text));
  const resolvedReviews = reviews.filter((r) => !isReviewOpen(r, threads, text));
  // Undecided comment suggestions that still ask for a decision; an outdated one on a resolved thread was set aside with it (#2327).
  const commentSuggestions = useMemo(
    () => commentSuggestionTargets(threads, text).filter((target) => isLiveSuggestionState(target.state, target.thread.resolved)),
    [threads, text],
  );
  // Text that pending tracked insertions put into the document: a review card uses it to tell "a pending suggestion
  // changes the quoted text" (comes back when that one is rejected) from "the text has changed" (#2327).
  const pendingInsertions = useMemo(() => pendingInsertionRanges(suggestions.flatMap((group) => group.members)), [suggestions]);
  const commentSuggestionThreads = threads.filter((thread) => commentSuggestions.some((target) => target.thread.id === thread.id));
  const suggestionCount = suggestions.length + commentSuggestions.length;
  // Preserve the tab for current work; otherwise land on Suggestions when suggesting or when it is the only populated tab (#117).
  const [tab, setTab] = useState<Tab>(() => {
    if (focusTab) return focusTab.tab;
    if (pending) return "open";
    if (activeSuggestionId) return "suggestions";
    if (activeCommentId) {
      const activeThread = threads.find((thread) => thread.id === activeCommentId);
      if (activeThread) return activeThread.resolved ? "resolved" : "open";
    }
    return mode === "suggesting" || (open.length === 0 && suggestionCount > 0) ? "suggestions" : "open";
  });
  const openSuggestionsTab = useCallback(() => setTab("suggestions"), []);
  const renderedLocalSuggestionTargetSnapshots = snapshotLocalSuggestionTargets(session, suggestions, suggestions);
  const renderedLocalSuggestionTargets = renderedLocalSuggestionTargetSnapshots.filter((target): target is LocalSuggestionBatchTarget => target !== null);
  const renderedCommentSuggestionTargets = commentSuggestions.map((target) => snapshotCommentSuggestionTarget(session, target)).filter((target): target is CommentSuggestionBatchTarget => target !== null);
  const renderedSuggestionBatchTargets = [...renderedLocalSuggestionTargets, ...renderedCommentSuggestionTargets];
  // The global controls only exist on this tab. Elsewhere, do not subscribe the panel to every row owner:
  // the affected review and thread cards update without rerendering unrelated cards.
  const suggestionBatchState = useCommentBatchState(actionCoordinator, SUGGESTIONS_SCOPE, tab === "suggestions" ? renderedSuggestionBatchTargets : []);
  const canAct = session.role === "owner" || session.role === "editor";

  // The first suggestion that appears while the panel is open switches to the Suggestions tab, once per mount,
  // so a user who switched back is not fought. Skipped while a comment is being composed on the Open tab.
  const autoSwitched = useRef(false);
  const prevSuggestionCount = useRef(suggestionCount);
  useEffect(() => {
    const arrived = prevSuggestionCount.current === 0 && suggestionCount > 0;
    prevSuggestionCount.current = suggestionCount;
    if (!arrived || autoSwitched.current || pending) return;
    if (mode !== "suggesting" && open.length > 0) return;
    autoSwitched.current = true;
    setTab("suggestions");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestionCount]);

  useEffect(() => {
    if (activeSuggestionId) setTab("suggestions");
    else if (activeCommentId) {
      const t = threads.find((x) => x.id === activeCommentId);
      if (t) setTab(t.resolved ? "resolved" : "open");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCommentId, activeSuggestionId, revealSeq]);

  useEffect(() => {
    if (pendingId !== null) setTab("open");
  }, [pendingId]);

  useEffect(() => {
    if (focusTab) setTab(focusTab.tab);
  }, [focusTab]);

  // A comment on the whole document (#1025): the pending composer at {0,0}, seeded with `@` when the caller wants
  // the agent picker up at once. The seed is keyed so the composer remounts and reads it; it is cleared when the
  // composer goes (posted or cancelled) so a later plain "comment" starts empty.
  const [seed, setSeed] = useState<{ initial: string; nonce: number } | null>(null);
  const startDocumentComment = useCallback(
    (opts: { mention: boolean; nonce: number }) => {
      if (!session.canCreateComment) return;
      setSeed({ initial: opts.mention ? "@" : "", nonce: opts.nonce });
      session.setPendingComment({ from: 0, to: 0 });
      setTab("open");
    },
    [session],
  );
  useEffect(() => {
    if (documentComposer) startDocumentComment(documentComposer);
  }, [documentComposer, startDocumentComment]);
  // Cleared when a pending composer goes, not on mount: the panel may open with `documentComposer` already set (the
  // hint bar), and the seed and the pending range land in the same commit.
  const hadPending = useRef(false);
  useEffect(() => {
    if (pendingId !== null) hadPending.current = true;
    else if (hadPending.current) {
      hadPending.current = false;
      setSeed(null);
    }
  }, [pendingId]);
  // The panel's own entry points: the header button and the empty state (the shell's nonce space is not reused).
  const localNonce = useRef(0);
  const commentOnDocument = useCallback((mention: boolean) => startDocumentComment({ mention, nonce: -++localNonce.current }), [startDocumentComment]);

  const tabCounts: Record<Tab, number> = { open: open.length, resolved: resolved.length, suggestions: suggestionCount };
  const tablistRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusOnMount) return;
    const timer = window.setTimeout(() => {
      tablistRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
    return () => window.clearTimeout(timer);
  }, [focusOnMount]);
  const onTablistKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tabButtons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
    const focused = tabButtons.indexOf(event.target as HTMLElement);
    const current = focused >= 0 ? focused : COMMENT_TABS.findIndex((t) => t.id === tab);
    const next = rovingIndex(event.key, current, COMMENT_TABS.length, { orientation: "horizontal", wrap: true });
    if (next < 0) return;
    event.preventDefault();
    setTab(COMMENT_TABS[next]!.id);
    tabButtons[next]?.focus();
  };

  return (
    <MentionCandidatesContext.Provider value={mentionValue}>
    <AgentNamesContext.Provider value={agentNamesValue}>
    <aside className={COMMENTS_PANEL_CLASS} data-testid="comments-panel">
      <div className={COMMENTS_HEADER_CLASS}>
        <span className="pane-label">Comments</span>
        <button type="button" className={COMMENTS_CLOSE_CLASS} onClick={() => onClose()} aria-label="Close comments">
          <X size={16} />
        </button>
      </div>
      <div className={COMMENTS_NAV_ROW_CLASS}>
        <div
          ref={tablistRef}
          className={COMMENTS_TABLIST_CLASS}
          role="tablist"
          aria-label="Comment lists"
          aria-orientation="horizontal"
          onKeyDown={onTablistKeyDown}
        >
          {COMMENT_TABS.map((t) => {
            const selected = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`comments-tab-${t.id}`}
                aria-selected={selected}
                aria-controls="comments-tabpanel"
                tabIndex={selected ? 0 : -1}
                className={cn(COMMENTS_TAB_BASE_CLASS, selected ? COMMENTS_TAB_SELECTED_CLASS : COMMENTS_TAB_IDLE_CLASS)}
                onClick={() => setTab(t.id)}
                data-testid={`comments-tab-${t.id}`}
              >
                {t.label}
                {tabCounts[t.id] > 0 && <span className="ml-1 text-ink-4">{tabCounts[t.id]}</span>}
              </button>
            );
          })}
        </div>
        {/* Outside the tablist (which holds only tabs): a comment on the whole document, no selection needed (#1025). */}
        {session.canCreateComment && (
          <button type="button" className="icon-btn h-7 w-7 shrink-0" title="Comment on the document" aria-label="Comment on the document" onClick={() => commentOnDocument(false)} data-testid="comment-document">
            <MessageSquarePlus size={15} />
          </button>
        )}
      </div>
      <div className={COMMENTS_TABPANEL_CLASS} role="tabpanel" id="comments-tabpanel" aria-labelledby={`comments-tab-${tab}`}>
        {tab !== "suggestions" && reviewsError && (
          <div className="flex items-center gap-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-danger dark:bg-red-950/40" role="alert" aria-atomic="true" data-testid="reviews-error">
            <span className="min-w-0 flex-1">{reviewsLoaded ? "Review details may be out of date." : "Couldn’t load review details."}</span>
            <button type="button" className="btn btn-sm btn-outline shrink-0 gap-1.5" onClick={retryReviews} disabled={reviewsLoading} aria-busy={reviewsLoading || undefined}>
              {reviewsLoading && <Loader2 size={13} className="animate-spin" aria-hidden />}
              {reviewsLoading ? "Retrying…" : "Retry"}
            </button>
          </div>
        )}
        {tab !== "suggestions" && !reviewsError && reviewsLoading && (
          <div className="flex items-center gap-2 rounded-lg bg-surface px-3 py-2 text-xs text-ink-3 ring-1 ring-line" role="status" data-testid="reviews-loading">
            <Loader2 size={13} className="animate-spin" aria-hidden />
            {reviewsLoaded ? "Refreshing review details…" : "Loading review details…"}
          </div>
        )}
        {tab === "open" && openReviews.length > 0 && (
          <div className="flex flex-col gap-2" data-testid="review-cards">
            {openReviews.map((r) => (
              <ReviewCard key={r.id} review={r} threads={threads} session={session} text={text} pendingInsertions={pendingInsertions} ops={ops} coordinator={actionCoordinator} onToast={onToast} onOpenSuggestions={openSuggestionsTab} />
            ))}
          </div>
        )}
        {pending && tab === "open" && (
          <div className="rounded-xl border border-accent bg-surface p-3 shadow-md shadow-accent/10" data-testid="pending-comment">
            {isDocumentRange(pending) ? (
              <div className="comment-quote-document" data-testid="comment-quote-document">
                <FileText size={12} aria-hidden />
                Whole document
              </div>
            ) : (
              <div className={QUOTE_CLASS} data-testid="comment-quote">
                {session.ytext.toString().slice(pending.from, pending.to) || "Selected text"}
              </div>
            )}
            <Composer
              key={seed ? `seed-${seed.nonce}` : "pending"}
              placeholder="Add a comment… (⌘/Ctrl+Enter to post)"
              autoFocus={!quietDraft || quietDraft.pendingId !== pendingId}
              initial={seed?.initial ?? ""}
              quote={pending.to > pending.from ? session.ytext.toString().slice(pending.from, pending.to) : undefined}
              request={{ canEdit, defaultMode: "suggest" }}
              onSubmit={(body) => {
                // The range as it is now, not as it was at the last render: a key may have landed since (#2258).
                const range = session.pendingComment ?? pending;
                const quote = session.ytext.toString().slice(range.from, range.to);
                return ops.add(range.from, range.to, body, session.pendingCommentAnchor).then((id) => ({ id, quote, range }));
              }}
              onSuccess={({ id, quote, range }, body, req) => {
                session.setPendingComment(null);
                if (typeof id === "string") session.setActiveComment(id);
                onPendingDone?.();
                // A document comment asks about the whole document: the request carries selection: null (#1025).
                const selection = isDocumentRange(range) ? null : { from: range.from, to: range.to, quote };
                if (req && typeof id === "string") void postAgentRequest(id, body, req.mode, selection);
              }}
              onCancel={() => {
                session.setPendingComment(null);
                onPendingDone?.();
              }}
            />
          </div>
        )}
        {tab === "open" &&
          (open.length === 0 && !pending && reviewsLoaded ? (
            <EmptyState icon={<MessageSquare size={28} />} title="No open comments">
              {suggestionCount > 0 && (
                <span className={COMMENTS_EMPTY_SUGGESTIONS_CLASS} data-testid="comments-empty-suggestions">
                  <button
                    type="button"
                    className={COMMENTS_EMPTY_SUGGESTIONS_BUTTON_CLASS}
                    onClick={() => setTab("suggestions")}
                    data-testid="comments-empty-suggestions-button"
                  >
                    <Sparkles size={13} /> {suggestionCount === 1 ? "1 suggestion" : `${suggestionCount} suggestions`} waiting <ArrowRight size={13} />
                  </button>
                </span>
              )}
              Select some text and press <kbd className="kbd">⌘/Ctrl</kbd>+<kbd className="kbd">Alt</kbd>+<kbd className="kbd">M</kbd> or use the Comment button.
              {session.canCreateComment && (
                <span className="mt-3 flex flex-wrap items-center justify-center gap-1.5 text-ink-3" data-testid="comments-empty-agent-line">
                  Agents can review this document too —
                  <button type="button" className="inline-flex items-center gap-1 font-medium text-accent hover:underline" onClick={() => commentOnDocument(true)} data-testid="comments-empty-agent">
                    <Bot size={13} /> Comment and mention an agent
                  </button>
                </span>
              )}
            </EmptyState>
          ) : (
            open.map((t) => (
              <ThreadCard
                key={t.id}
                thread={t}
                session={session}
                actionCoordinator={actionCoordinator}
                outdated={isSuggestionOutdated(t, text)}
                active={t.id === activeCommentId}
                unread={hasUnread(t)}
                onReveal={onReveal}
                ops={ops}
                onToast={onToast}
                request={requests[t.id] ?? null}
                canRequestEdits={canEdit}
                onCancelRequest={onCancelRequest}
                onRequest={requestFromThread}
              />
            ))
          ))}
        {tab === "resolved" && resolvedReviews.length > 0 && (
          <div className="flex flex-col gap-2" data-testid="review-cards">
            {resolvedReviews.map((r) => (
              <ReviewCard key={r.id} review={r} threads={threads} session={session} text={text} pendingInsertions={pendingInsertions} ops={ops} coordinator={actionCoordinator} onToast={onToast} onOpenSuggestions={openSuggestionsTab} />
            ))}
          </div>
        )}
        {tab === "resolved" &&
          (resolved.length === 0 && resolvedReviews.length === 0 && reviewsLoaded ? (
            <EmptyState title="Nothing resolved yet" />
          ) : (
            resolved.map((t) => (
              <ThreadCard
                key={t.id}
                thread={t}
                session={session}
                actionCoordinator={actionCoordinator}
                outdated={isSuggestionOutdated(t, text)}
                active={t.id === activeCommentId}
                unread={hasUnread(t)}
                onReveal={onReveal}
                ops={ops}
                onToast={onToast}
                request={requests[t.id] ?? null}
                canRequestEdits={canEdit}
                onCancelRequest={onCancelRequest}
                onRequest={requestFromThread}
              />
            ))
          ))}
        {tab === "suggestions" &&
          (suggestionCount === 0 ? (
            <EmptyState icon={<Sparkles size={28} />} title="No pending suggestions">
              Switch to <strong>Suggesting</strong> mode to propose edits that others can accept or reject.
            </EmptyState>
          ) : (
            <>
              {canAct && (
                <SuggestionBatchActions
                  session={session}
                  localSources={suggestions}
                  commentSources={commentSuggestions}
                  targets={renderedSuggestionBatchTargets}
                  coordinator={actionCoordinator}
                  batchOwner={suggestionBatchState.owner}
                  blocked={suggestionBatchState.blocked}
                  ops={ops}
                  onToast={onToast}
                />
              )}
              {suggestions.map((s) => (
                <SuggestionCard key={s.id} s={s} session={session} active={s.id === activeSuggestionId} onReveal={onReveal} onToast={onToast} />
              ))}
              {commentSuggestionThreads.map((thread) => (
                <ThreadCard
                  key={`suggestion-${thread.id}`}
                  thread={thread}
                  session={session}
                  actionCoordinator={actionCoordinator}
                  outdated={isSuggestionOutdated(thread, text)}
                  active={thread.id === activeCommentId}
                  unread={hasUnread(thread)}
                  onReveal={onReveal}
                  ops={ops}
                  onToast={onToast}
                  request={requests[thread.id] ?? null}
                  canRequestEdits={canEdit}
                  onCancelRequest={onCancelRequest}
                  onRequest={requestFromThread}
                />
              ))}
            </>
          ))}
      </div>
    </aside>
    </AgentNamesContext.Provider>
    </MentionCandidatesContext.Provider>
  );
}
