import { parsePageLink, type PageLink } from "./pageLinks";
import { z } from "zod";
import { HTML_ANCHOR_LIMITS, HtmlAnchorSchema, PAGE_ASK_LIMITS, pageDirective, pageErrorClass, pageRenderIssueKeyRank, pageResourceKey, type HtmlAnchor, type PageRenderIssueKind } from "@deeppairing/shared";
import { LOCATOR_TEXT_MAX, MAX_CHANGE_MARKS } from "./pageVersionDiff";

/**
 * #680 slice 2 — the PARENT side of the page frame's postMessage protocol.
 *
 * The frame is an opaque-origin sandbox, so `event.origin` is "null" for every
 * such frame and proves nothing. Identity is `event.source`: a message counts
 * only when it came from THIS page's iframe contentWindow. Even then its payload
 * is untrusted (after Run, agent script shares the frame with the annotator and
 * could post a spoofed anchor), so every anchor is re-parsed against the shared
 * Zod schema, which caps every field. A spoofed-but-valid anchor can at most
 * point the composer at a different spot the human can see before submitting:
 * an anchor only OPENS the composer, it never creates a comment.
 *
 * Imports Zod (via the shared schema), so only the lazily loaded PageArtifact
 * chunk may import this module — never the entry chunk (the D6 split).
 */

type FrameMessage = Pick<MessageEvent, "source" | "data">;

/** The payload alone: the document id every message carries is left out, so
 *  the strict schemas below describe only what each message says. */
function fromFrame(event: FrameMessage, frame: Window | null | undefined): Record<string, unknown> | null {
  const d = fromFrameWithDoc(event, frame);
  if (!d) return null;
  const { doc: _doc, ...payload } = d;
  return payload;
}

function fromFrameWithDoc(event: FrameMessage, frame: Window | null | undefined): Record<string, unknown> | null {
  if (!frame || event.source !== frame) return null;
  const d = event.data as unknown;
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  return d as Record<string, unknown>;
}

/** True when the message names the document the companion built for this frame.
 *  `event.source` alone is not enough: the same window can show another
 *  document (an older srcdoc, or a site the frame was navigated to), and only
 *  ours was given this id. */
export function isFromDoc(event: FrameMessage, frame: Window | null | undefined, doc: string | null): boolean {
  const d = fromFrameWithDoc(event, frame);
  return !!d && doc !== null && d.doc === doc;
}

/** A valid `{dp:"anchor", anchor}` from this frame → the parsed anchor; else null. */
export function acceptAnchorMessage(event: FrameMessage, frame: Window | null | undefined): HtmlAnchor | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "anchor") return null;
  const parsed = HtmlAnchorSchema.safeParse(d.anchor);
  return parsed.success ? parsed.data : null;
}

/** The most pins a status report may describe (the annotator caps at 500). */
const MAX_PINS = 500;

/** #714 gap 5 — the tag the parent puts on a pin list (`{dp:"pins", anchors,
 *  key}`) and the frame echoes on reports computed from it. */
export const PinsKeySchema = z.string().regex(/^[0-9a-z:]{1,64}$/);

/** A valid `{dp:"pins-status", found:boolean[], key?}` from this frame → the
 *  report (key only when it is well-formed); else null. */
export function acceptPinsStatusReport(
  event: FrameMessage,
  frame: Window | null | undefined,
): { found: boolean[]; key?: string } | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "pins-status") return null;
  const found = d.found;
  if (!Array.isArray(found) || found.length > MAX_PINS || !found.every((f) => typeof f === "boolean")) return null;
  const key = PinsKeySchema.safeParse(d.key);
  return key.success ? { found: found as boolean[], key: key.data } : { found: found as boolean[] };
}

/** #858 stage 2 — the frame's `{dp:"pin-positions", tops, heights, vh}`:
 *  each pin's box in the frame's own viewport (CSS px; null = not drawn),
 *  for the margin rail. Display-only: bounded numbers, nothing rendered as
 *  text. Accepted after Run too (a forged report can only misplace a marker
 *  beside the frame), like the live pin status. */
export interface PinPositions {
  tops: (number | null)[];
  heights: (number | null)[];
  vh: number;
  key?: string;
}
const POS_LIMIT = 10_000_000;
const okPos = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= POS_LIMIT);
export function acceptPinPositions(event: FrameMessage, frame: Window | null | undefined): PinPositions | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "pin-positions") return null;
  const { tops, heights, vh } = d;
  if (!Array.isArray(tops) || !Array.isArray(heights) || tops.length !== heights.length || tops.length > MAX_PINS) return null;
  if (!tops.every(okPos) || !heights.every(okPos)) return null;
  if (typeof vh !== "number" || !Number.isFinite(vh) || vh < 0 || vh > POS_LIMIT) return null;
  const key = PinsKeySchema.safeParse(d.key);
  const out: PinPositions = { tops: tops as (number | null)[], heights: heights as (number | null)[], vh };
  if (key.success) out.key = key.data;
  return out;
}

/** A valid `{dp:"pins-status", found:boolean[]}` from this frame → `found`; else null. */
export function acceptPinsStatus(event: FrameMessage, frame: Window | null | undefined): boolean[] | null {
  return acceptPinsStatusReport(event, frame)?.found ?? null;
}

/** `{dp:"ready"}` from this frame: the annotator is listening, send pins. */
export function isReadyMessage(event: FrameMessage, frame: Window | null | undefined): boolean {
  const d = fromFrame(event, frame);
  return !!d && d.dp === "ready";
}

/** #714 gap 12 — the per-document id PrototypeFrame mints for each srcdoc
 *  and injects into that document's annotator, which puts it on its ready
 *  and diagnostics messages. srcDoc updates can reuse the iframe's
 *  WindowProxy, so the source check alone can't tell an old document's
 *  queued messages from the new document's: the expected id can. */
export const FrameDocSchema = z.string().regex(/^[0-9a-f]{16,64}$/);

/** #714 — `{dp:"toggle-pointing"}` from this frame: the reviewer pressed the
 *  pointing shortcut while focus was inside the page. It can only flip the
 *  pointing mode (the parent also requires the frame to own focus). */
export function isTogglePointingMessage(event: FrameMessage, frame: Window | null | undefined): boolean {
  const d = fromFrame(event, frame);
  return !!d && d.dp === "toggle-pointing";
}

/** `{dp:"open-link", href}` from this frame: the reviewer clicked a link that
 *  leads outside the page. Absolute http(s) only; the caller decides whether
 *  it opens at once (never after Run: agent script could forge this). */
export function acceptOpenLink(event: FrameMessage, frame: Window | null | undefined): PageLink | null {
  const d = fromFrame(event, frame);
  return d && d.dp === "open-link" ? parsePageLink(d.href) : null;
}

/** #714 gap 2 — one version-change mark, as the companion sends it DOWN to the
 *  frame. Built only from the parsed (never executed) page text; capped the
 *  same way the annotator re-checks it. */
export const PageChangeMarkSchema = z
  .object({
    kind: z.enum(["added", "changed", "moved", "hinted"]),
    tag: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/),
    text: z.string().min(1).max(LOCATOR_TEXT_MAX),
    occurrence: z.number().int().min(0).max(1_000_000),
  })
  .strict();
export type PageChangeMark = z.infer<typeof PageChangeMarkSchema>;

export const PageChangesMessageSchema = z
  .object({
    dp: z.literal("changes"),
    marks: z.array(PageChangeMarkSchema).max(MAX_CHANGE_MARKS),
    show: z.boolean(),
  })
  .strict();
export type PageChangesMessage = z.infer<typeof PageChangesMessageSchema>;

/** The `{dp:"changes"}` message for the frame: every mark validated against
 *  the schema (a mark that fails is dropped, never sent half-checked). */
export function buildChangesMessage(marks: readonly unknown[], show: boolean): PageChangesMessage {
  const ok: PageChangeMark[] = [];
  for (const m of marks.slice(0, MAX_CHANGE_MARKS)) {
    const parsed = PageChangeMarkSchema.safeParse(m);
    if (parsed.success) ok.push(parsed.data);
  }
  return PageChangesMessageSchema.parse({ dp: "changes", marks: ok, show });
}

/** A valid `{dp:"changes-status", found:boolean[]}` from this frame → `found`; else null. */
export function acceptChangesStatus(event: FrameMessage, frame: Window | null | undefined): boolean[] | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "changes-status") return null;
  const found = d.found;
  if (!Array.isArray(found) || found.length > MAX_CHANGE_MARKS || !found.every((f) => typeof f === "boolean")) return null;
  return found as boolean[];
}

/** #714 gap 4 — outline bounds; the annotator caps the same way. */
export const OUTLINE_MAX_HEADINGS = 200;
export const OUTLINE_TEXT_MAX = 120;

const LocatorSchema = z.string().min(1).max(HTML_ANCHOR_LIMITS.locator);
/** A section index (-1 = before the first heading or not found on the page). */
const SectionIndexSchema = z.number().int().min(-1).max(OUTLINE_MAX_HEADINGS - 1);

export const PageOutlineHeadingSchema = z
  .object({
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    text: z.string().min(1).max(OUTLINE_TEXT_MAX),
    locator: LocatorSchema,
  })
  .strict();
export type PageOutlineHeading = z.infer<typeof PageOutlineHeadingSchema>;

export const PageOutlineMessageSchema = z
  .object({
    dp: z.literal("outline"),
    headings: z.array(PageOutlineHeadingSchema).max(OUTLINE_MAX_HEADINGS),
    /** Per pin (same order as the pins the parent sent): its section. */
    pins: z.array(SectionIndexSchema).max(500),
    /** Per change mark (same order as the marks the parent sent): its section. */
    changes: z.array(SectionIndexSchema).max(MAX_CHANGE_MARKS),
  })
  .strict()
  .superRefine((m, ctx) => {
    for (const [key, list] of [["pins", m.pins], ["changes", m.changes]] as const) {
      if (list.some((i) => i >= m.headings.length)) ctx.addIssue({ code: "custom", path: [key], message: "section index out of range" });
    }
  });
export type PageOutlineMessage = z.infer<typeof PageOutlineMessageSchema>;

/** A valid `{dp:"outline"}` from this frame → the parsed outline; else null.
 *  Display-only: after Run agent script could forge one. */
export function acceptOutlineMessage(event: FrameMessage, frame: Window | null | undefined): PageOutlineMessage | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "outline") return null;
  const parsed = PageOutlineMessageSchema.safeParse(d);
  return parsed.success ? parsed.data : null;
}

/** A valid `{dp:"outline-active", index}` from this frame → index (-1 = above
 *  the first heading); else null. */
export function acceptOutlineActive(event: FrameMessage, frame: Window | null | undefined): number | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "outline-active") return null;
  const parsed = SectionIndexSchema.safeParse(d.index);
  return parsed.success ? parsed.data : null;
}

/** #714 gap 5 — an ask the page marks (data-dp-decision / data-dp-question). */
export const PageAskSchema = z
  .object({
    kind: z.enum(["decision", "question"]),
    text: z.string().max(PAGE_ASK_LIMITS.text),
    locator: LocatorSchema,
    id: z.string().min(1).max(PAGE_ASK_LIMITS.id).optional(),
  })
  .strict();
export type PageAsk = z.infer<typeof PageAskSchema>;

export const PageAsksMessageSchema = z
  .object({
    dp: z.literal("asks"),
    asks: z.array(PageAskSchema).max(PAGE_ASK_LIMITS.max),
    /** Per pin (same order as the pins the parent sent): the innermost ask
     *  its element sits in, -1 for none. */
    pinAsks: z.array(z.number().int().min(-1).max(PAGE_ASK_LIMITS.max - 1)).max(500),
    /** The pin list's key, echoed from the `pins` message `pinAsks` describes. */
    key: PinsKeySchema.optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.pinAsks.some((i) => i >= m.asks.length)) ctx.addIssue({ code: "custom", path: ["pinAsks"], message: "ask index out of range" });
  });
export type PageAsksMessage = z.infer<typeof PageAsksMessageSchema>;

/** A valid `{dp:"asks", asks, pinAsks}` from this frame → the report; else
 *  null. Display-only: an ask never creates a comment by itself. */
export function acceptAsksMessage(event: FrameMessage, frame: Window | null | undefined): PageAsksMessage | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "asks") return null;
  const parsed = PageAsksMessageSchema.safeParse(d);
  return parsed.success ? parsed.data : null;
}

/** The element anchor a "Reply" to an ask opens the composer at: the same
 *  shape a click on the ask posts (locator + its text prefix as the quote),
 *  re-validated so a spoofed ask can't produce an invalid anchor. */
export function askAnchor(ask: PageAsk): HtmlAnchor | null {
  const parsed = HtmlAnchorSchema.safeParse({ kind: "element", locator: ask.locator, quote: ask.text });
  return parsed.success ? parsed.data : null;
}

// --- #714 gap 7: the review queue's pins ---------------------------------------

/** How a pin is drawn: open (amber) or addressed (greyed). An orphaned comment
 *  has no pin: its spot isn't on the page. */
export const PinStateSchema = z.enum(["open", "addressed"]);
export type PinStateValue = z.infer<typeof PinStateSchema>;
/** Comment ids are opaque server strings; the frame only echoes one back. */
const PinIdSchema = z.string().min(1).max(128);

/** The `{dp:"pins"}` message for the frame. Anchors go down as stored (the
 *  annotator re-checks every field); states and ids are validated here. Never
 *  any comment TEXT: the hover preview is rendered by the parent. */
export function buildPinsMessage(
  anchors: readonly HtmlAnchor[],
  states: readonly PinStateValue[],
  ids: readonly string[],
  key?: string,
): { dp: "pins"; anchors: HtmlAnchor[]; states: PinStateValue[]; ids: string[]; key?: string } {
  const n = Math.min(anchors.length, MAX_PINS);
  const outStates: PinStateValue[] = [];
  const outIds: string[] = [];
  for (let i = 0; i < n; i++) {
    outStates.push(PinStateSchema.safeParse(states[i]).success ? (states[i] as PinStateValue) : "open");
    const id = ids[i];
    // An id that fails the bound becomes "" — the annotator then gives that
    // pin no hit target (nothing to report back).
    outIds.push(typeof id === "string" && PinIdSchema.safeParse(id).success ? id : "");
  }
  // #714 gap 5 — the list's key, only when well-formed (the frame re-checks it).
  const okKey = key !== undefined && PinsKeySchema.safeParse(key).success ? { key } : {};
  return { dp: "pins", anchors: anchors.slice(0, n), states: outStates, ids: outIds, ...okKey };
}

/** A valid `{dp:"pin-click", id}` from this frame → the id; else null. The
 *  parent only ever scrolls to / highlights that comment's row: a pin click
 *  never posts or changes anything. */
export function acceptPinClick(event: FrameMessage, frame: Window | null | undefined): string | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "pin-click") return null;
  const parsed = PinIdSchema.safeParse(d.id);
  return parsed.success ? parsed.data : null;
}

/** A frame-viewport point (CSS px), bounded so a forged report can't push a
 *  preview anywhere absurd; the parent clamps to the frame box as well. */
const FramePointSchema = z.object({ x: z.number().finite().min(-10_000).max(100_000), y: z.number().finite().min(-10_000).max(100_000) }).strict();
export type FramePoint = z.infer<typeof FramePointSchema>;

/** `{dp:"pin-hover", id, x, y}` (pointer over a pin) or `{dp:"pin-hover",
 *  id:null}` (left it) from this frame; else undefined. */
export function acceptPinHover(
  event: FrameMessage,
  frame: Window | null | undefined,
): { id: string; at: FramePoint } | { id: null } | undefined {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "pin-hover") return undefined;
  if (d.id === null) return { id: null };
  const id = PinIdSchema.safeParse(d.id);
  const at = FramePointSchema.safeParse({ x: d.x, y: d.y });
  return id.success && at.success ? { id: id.data, at: at.data } : undefined;
}

// --- #714 gap 12: render diagnostics ---------------------------------------------

/** Bounds the annotator applies (DIAG in pageAnnotator.ts); re-checked here. */
export const PAGE_DIAGNOSTICS_LIMITS = { samples: 3, text: 120, keys: 8, max: 9999 } as const;

const DiagCountSchema = z.number().int().min(0).max(PAGE_DIAGNOSTICS_LIMITS.max);
const DiagSampleSchema = z.string().min(1).max(PAGE_DIAGNOSTICS_LIMITS.text);
/** An error CLASS name: the only part of an error that may reach the agent.
 *  Bounded, then mapped onto the shared allowlist (anything else is "Error"). */
const ErrorClassSchema = z.string().min(1).max(64).transform((v) => pageErrorClass(v));
const DiagMessagesSchema = z
  .object({
    count: DiagCountSchema,
    samples: z.array(DiagSampleSchema).max(PAGE_DIAGNOSTICS_LIMITS.samples),
    classes: z.array(z.object({ key: ErrorClassSchema, count: DiagCountSchema.min(1) }).strict()).max(PAGE_DIAGNOSTICS_LIMITS.keys),
  })
  .strict();
/** A resource is named only by an allowlisted tag + attribute pair ("img
 *  src"); anything else, even from a forged report, becomes "other resource". */
const ResourceKeySchema = z.string().min(1).max(64).transform((v) => pageResourceKey(v));
/** A CSP block is named only by a CSP3 directive ("img-src"); else "other". */
const DirectiveKeySchema = z.string().min(1).max(64).transform((v) => pageDirective(v));

export const PageDiagnosticsMessageSchema = z
  .object({
    dp: z.literal("diagnostics"),
    doc: FrameDocSchema,
    scriptErrors: DiagMessagesSchema,
    rejections: DiagMessagesSchema,
    resources: z.array(z.object({ key: ResourceKeySchema, count: DiagCountSchema.min(1) }).strict()).max(PAGE_DIAGNOSTICS_LIMITS.keys),
    blocked: z.array(z.object({ key: DirectiveKeySchema, count: DiagCountSchema.min(1) }).strict()).max(PAGE_DIAGNOSTICS_LIMITS.keys),
  })
  .strict();
export type PageDiagnosticsMessage = z.infer<typeof PageDiagnosticsMessageSchema>;
export type PageDiagnostics = Omit<PageDiagnosticsMessage, "dp" | "doc">;

/** A valid `{dp:"diagnostics"}` from this frame → the report; else null.
 *  DISPLAY-ONLY, and the one frame report still accepted after Run (that is
 *  when script errors happen): it can only ever render a passive banner (as
 *  text) and a bounded note to the agent about its own page, built from the
 *  closed page-issues grammar (never the samples). It never opens
 *  the composer, changes a filter, focuses anything, or posts a comment. */
export function acceptDiagnosticsMessage(event: FrameMessage, frame: Window | null | undefined): PageDiagnostics | null {
  return acceptDiagnosticsReport(event, frame)?.diagnostics ?? null;
}

/** acceptDiagnosticsMessage plus the frame document the report came from:
 *  the parent accepts it only while that document is the current one. */
export function acceptDiagnosticsReport(
  event: FrameMessage,
  frame: Window | null | undefined,
): { doc: string; diagnostics: PageDiagnostics } | null {
  const d = fromFrameWithDoc(event, frame);
  if (!d || d.dp !== "diagnostics") return null;
  const parsed = PageDiagnosticsMessageSchema.safeParse(d);
  if (!parsed.success) return null;
  const { dp: _dp, doc, ...rest } = parsed.data;
  return { doc, diagnostics: canonicalDiagnostics(rest) };
}

function canonicalDiagnostics(rest: PageDiagnostics): PageDiagnostics {
  // Keys mapped onto an allowlist can collide ("other resource"): merge them.
  // Then canonical order (allowlist position, catch-all last), as the
  // annotator and the shared grammar use, so the same keys read the same.
  return {
    scriptErrors: { ...rest.scriptErrors, classes: mergeKeys(rest.scriptErrors.classes, "script") },
    rejections: { ...rest.rejections, classes: mergeKeys(rest.rejections.classes, "rejection") },
    resources: mergeKeys(rest.resources, "resource"),
    blocked: mergeKeys(rest.blocked, "blocked"),
  };
}

function mergeKeys(list: ReadonlyArray<{ key: string; count: number }>, kind: PageRenderIssueKind): Array<{ key: string; count: number }> {
  const out: Array<{ key: string; count: number }> = [];
  for (const x of list) {
    const same = out.find((o) => o.key === x.key);
    if (same) same.count = Math.min(same.count + x.count, PAGE_DIAGNOSTICS_LIMITS.max);
    else out.push({ key: x.key, count: x.count });
  }
  return out.sort((a, b) => pageRenderIssueKeyRank(kind, a.key) - pageRenderIssueKeyRank(kind, b.key));
}

// --- #714 gap 9: keyboard commenting ---------------------------------------------

/** Bounds the annotator applies (BLOCKS_MAX, KBD_TEXT, KBD_PINS); re-checked here. */
export const PAGE_KBD_LIMITS = { blocks: 2000, text: 120, pins: 20 } as const;
/** The kinds the annotator names a block by (core.blockKind). */
export const PAGE_BLOCK_KINDS = [
  "decision", "question", "diagram node", "heading", "paragraph", "list item", "quote", "code",
  "image", "caption", "cell", "link", "control", "block",
] as const;

export const PageKbdCursorSchema = z
  .object({
    dp: z.literal("kbd-cursor"),
    /** -1 = the page has no commentable block. */
    index: z.number().int().min(-1).max(PAGE_KBD_LIMITS.blocks - 1),
    total: z.number().int().min(0).max(PAGE_KBD_LIMITS.blocks),
    kind: z.enum(PAGE_BLOCK_KINDS),
    text: z.string().max(PAGE_KBD_LIMITS.text),
    /** The pins (indexes into the list the parent sent) on this block. */
    pins: z.array(z.number().int().min(0).max(MAX_PINS - 1)).max(PAGE_KBD_LIMITS.pins),
  })
  .strict()
  .refine((m) => m.index < m.total, { message: "index out of range" });
export type PageKbdCursor = Omit<z.infer<typeof PageKbdCursorSchema>, "dp">;

/** A valid `{dp:"kbd-cursor"}` from this frame → the report; else null.
 *  Display-only (announced in a live region); after Run agent script could
 *  forge one, so the caller ignores it then. */
export function acceptKbdCursor(event: FrameMessage, frame: Window | null | undefined): PageKbdCursor | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "kbd-cursor") return null;
  const parsed = PageKbdCursorSchema.safeParse(d);
  if (!parsed.success) return null;
  const { dp: _dp, ...rest } = parsed.data;
  return rest;
}

/** `{dp:"kbd-off"}` from this frame: the reviewer left keyboard comment mode
 *  from inside the page (Escape, or Tab past either end). It can only turn
 *  the mode OFF — the safe direction — so it is honoured after Run too. */
export function isKbdOffMessage(event: FrameMessage, frame: Window | null | undefined): boolean {
  const d = fromFrame(event, frame);
  return !!d && d.dp === "kbd-off" && Object.keys(d).length === 1;
}

/** The single-key shortcuts the annotator forwards (before Run only). */
export const PageFrameKeySchema = z.object({ dp: z.literal("key"), key: z.enum(["toggle-kbd", "toggle-hover", "help", "next", "prev", "escape"]) }).strict();
export type PageFrameKey = z.infer<typeof PageFrameKeySchema>["key"];

/** A valid `{dp:"key", key}` from this frame → the key; else null. The parent
 *  honours it only before Run and only while the frame owns focus. */
export function acceptFrameKey(event: FrameMessage, frame: Window | null | undefined): PageFrameKey | null {
  const d = fromFrame(event, frame);
  if (!d || d.dp !== "key") return null;
  const parsed = PageFrameKeySchema.safeParse(d);
  return parsed.success ? parsed.data.key : null;
}

/** The `{dp:"mode"}` message: pointing, whether the page's scripts run,
 *  keyboard comment mode (only meaningful while pointing), whether the
 *  page renders dark (the annotator's cursor colours) and #856 comment mode
 *  (`hover`: the outline follows the pointer; off = reading, the default;
 *  only meaningful while pointing). */
export function buildModeMessage(m: { annotate: boolean; scripts: boolean; kbd: boolean; dark: boolean; hover?: boolean }): {
  dp: "mode"; annotate: boolean; scripts: boolean; kbd: boolean; dark: boolean; hover: boolean;
} {
  return { dp: "mode", annotate: m.annotate, scripts: m.scripts, kbd: m.kbd && m.annotate, dark: m.dark, hover: m.hover === true && m.annotate };
}
