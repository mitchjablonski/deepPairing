/**
 * U5 — PreflightValidator. The blocking-rule engine extracted from
 * server.ts so it's testable without spinning up the full MCP harness.
 *
 * Architecture review #3: server.ts had grown to 2000+ lines mixing
 * concept matching, glob matching, team-preference enforcement, and
 * rejected-approach pre-flight all interleaved with 13 MCP tool
 * handlers. Adding a new blocking rule meant inserting it carefully
 * into the god-function and edge cases (multi-level concept matches,
 * scope+concept interaction) were under-tested because spinning up
 * the harness was expensive.
 *
 * This module is pure logic — no broadcast, no MCP-shape concerns,
 * no store coupling beyond reading rejected-approaches and team-prefs
 * passed in by the caller. server.ts now imports `runPreflight` and
 * handles the broadcast + tool-error response itself; this file owns
 * the matching rules.
 */
import type {
  TeamPreference,
  PreflightConsideredConcept,
  PreflightNearMiss,
} from "@deeppairing/shared";
import type { RejectedApproach } from "../store/store-interface.js";

// ---------------------------------------------------------------------
// Phase-1 (B) — normalization + light stemming.
//
// This module is imported by BOTH the MCP-side preflight AND the hot
// PreToolUse hook (cli/preflight-hook-core.ts → runPreflight), and the hook
// runs via plain `node` from .deeppairing/hooks/ and MUST stay free of
// `@deeppairing/shared` at runtime. So everything here is dependency-free
// pure logic — no import of normalizeConceptKey/zod from shared.
// ---------------------------------------------------------------------

/**
 * D7-equivalent concept-key normalizer, INLINED here (not imported from
 * `@deeppairing/shared`) to keep the hook's runtime import graph free of the
 * shared package. Same contract as shared/normalize.ts: trim → lowercase →
 * collapse internal whitespace. Used for concept↔concept exact-key equality.
 */
export function normalizeConceptKey(name: string): string {
  return String(name).trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Grammatical function words that never help (and shouldn't gate) a concept
 * match. Kept deliberately tiny — the "every meaningful token must appear"
 * semantics already make common words harmless; this only guards the case of
 * a concept whose ONLY tokens are function words. Checked pre-stem.
 */
// #680 slice 4 — mirrored in @deeppairing/shared (stopwords.ts) for the page
// "Rule this out" content-token rule; stopwords-mirror.test.ts pins the copies.
export const SHORT_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "but", "not", "use", "with", "from", "into", "onto",
  "that", "this", "than", "then", "via", "per", "our", "your", "its",
]);

/**
 * (B) Minimal, conservative, dependency-free suffix stemmer. Collapses obvious
 * inflectional morphology so "host" / "hosts" / "hosting" / "hosted" all map to
 * the stem "host". Deliberately UNDER-stems rather than over-stems: an
 * over-aggressive stemmer that collapses two unrelated words to the same stem
 * would manufacture a false-positive HARD BLOCK, whereas an under-stem just
 * misses and the residual is routed to the advisory near-miss channel.
 *
 * Guarantees relied on by the FP-guard tests:
 *   - "rail" (≤4 chars) is returned untouched, so it never equals "guardrail"
 *     (no suffix rule fires on "guardrail" → it stays "guardrail"). The
 *     rail∈guardrail false positive that was specifically patched stays dead.
 *   - Short acronyms (sql/orm/jwt/api/css, ≤3 chars) pass through verbatim, so
 *     they remain decisive tokens instead of being canonicalized away.
 *
 * #866 slice 1 — five more inflection rules, each measured against a labeled
 * corpus (inflection recall 6/12 → 11/12 with no new false block):
 *   - `-ies` → `-y` (queries → query, directories → directory);
 *   - a 4-char plural loses its `-s` (jwts → jwt, orms → orm), but not
 *     `-ss`/`-us`/`-is` (bus, this) — the ≤3-char passthrough still protects
 *     acronyms, and "rail" (no suffix) still never equals "guardrail";
 *   - a doubled final consonant left by `-ing`/`-ed` is undoubled (skipping →
 *     skip, mapped → map), ONLY after one of those strips and never for
 *     ll/ss/zz — so "adding" stays "add" (the strip leaves "add", 3 chars, which
 *     is below the undouble floor);
 *   - a trailing `-e` is dropped from 5+-char stems so the verb and its `-ing`
 *     form meet (handle/handling → handl, store/storing → stor).
 */
export function stemToken(raw: string): string {
  let t = raw.toLowerCase();
  // Short words & acronyms: leave alone (precision guard).
  if (t.length <= 3) return t;
  let verbal = false;
  if (t.endsWith("ies") && t.length >= 5) t = t.slice(0, -3) + "y"; // queries → query
  else if (t.endsWith("ing") && t.length >= 6) { t = t.slice(0, -3); verbal = true; } // hosting → host
  else if (t.endsWith("ed") && t.length >= 5) { t = t.slice(0, -2); verbal = true; } // hosted → host
  // Plural / 3rd-person "s", but NOT "ss" (class), "us" (status), "is" (axis).
  else if (t.endsWith("s") && !/(?:ss|us|is)$/.test(t)) t = t.slice(0, -1); // hosts → host, jwts → jwt
  // skipping → skipp → skip; never ll/ss/zz (calling → call, passed → pass).
  if (verbal && t.length >= 4 && /([b-df-hj-np-tv-z])\1$/.test(t) && !/(?:ll|ss|zz)$/.test(t)) t = t.slice(0, -1);
  // handle / handling → handl; cache / caching → cach.
  if (t.endsWith("e") && t.length >= 5) t = t.slice(0, -1);
  return t;
}

// ---------------------------------------------------------------------
// Paraphrase bridge — a CURATED concept-alias canonicalization layer.
//
// THE GAP IT CLOSES: the concept matcher requires EVERY stored-concept token
// to be present (as a stemmed token) in the proposal. Stemming collapses
// morphology ("host" ↔ "hosting") but NOT synonymy — a true paraphrase that
// shares zero surface tokens ("delete the directory" vs "remove the folder")
// slips the gate silently, breaking the "even paraphrased" guarantee.
//
// THE FIX (NOT embeddings, NOT a Jaccard/ratio threshold — both of those trade
// precision for recall, and a FALSE BLOCK on an approach the human never
// rejected is worse than a miss): a small, hand-audited table of dev-term
// synonym GROUPS. Every member of a group canonicalizes to one shared
// representative. Applied per-token INSIDE meaningfulTokens AFTER stemming, so
// BOTH the stored concept and the proposal pass through the same choke point —
// every downstream consumer (conceptMatchesProposal, findConceptToConceptMatch,
// tokenSetKey, the ledger digest) inherits the bridge for free, and the strict
// `.every()` quantifier is UNTOUCHED (we relax the vocabulary, never the
// quantifier). The map is 1:1 per token, so token COUNT is preserved and the
// single-token hard-block floor (containmentBlockAllowed, ≥2 tokens) is
// unaffected.
//
// FALSE-POSITIVE DISCIPLINE (the primary risk): every entry is a deliberate,
// human-audited conflation. When in doubt, LEAVE IT OUT — a miss routes to the
// advisory near-miss channel and is recoverable; a false hard-block erodes
// trust in the gate. So:
//   - authentication and authorization are kept in SEPARATE groups (the classic
//     near-miss); bare "auth" is DELIBERATELY OMITTED (it colloquially means
//     either, so conflating it would bridge authn↔authz through the back door).
//   - THE BAR FOR A GROUP: every member must be a true drop-in synonym for
//     EVERY other member. A billing/pricing group was considered and DROPPED —
//     "serverless" is a compute architecture (not a pricing model) and "billing"
//     is too generic, so its members were NOT mutually substitutable, and a
//     concept like "metered billing" would have collapsed to a single canonical
//     and falsely hard-blocked an unrelated "serverless deployment" proposal.
//     The moat's flagship pay-per-request example never bridged via aliases
//     anyway (it rides verbatim/morphology reuse), so dropping it lost nothing.
//   - "rail" / "guardrail" are in NO group, so the patched rail∈guardrail false
//     positive stays dead here too.
//
// Members are listed as the STEMMED forms they reduce to (stemToken runs first),
// including the distinct stems a family produces — e.g. "caching"/"cached" both
// stem to "cach", "removed"/"removing" to "remov" — so the bridge survives
// morphology on either side.
// ---------------------------------------------------------------------
const CONCEPT_ALIAS_GROUPS: readonly (readonly string[])[] = [
  // delete ≡ remove (stems: delete/delet, remove/remov)
  ["delete", "delet", "remove", "remov"],
  // directory ≡ folder (stems: directory/directorie, folder). "dir" left out
  // (too noisy as a bare token).
  ["directory", "directorie", "folder"],
  // cache ≡ memoize — caching IS memoization (stems: cache/cach, memoize/memoiz,
  // memoization).
  ["cache", "cach", "memoize", "memoiz", "memoization"],
  // env ≡ environment.
  ["env", "environment"],
  // AUTHENTICATION side — kept STRICTLY distinct from authorization below. Bare
  // "auth" intentionally excluded (ambiguous).
  ["authn", "authentication", "authenticate", "authenticat", "login", "signin"],
  // AUTHORIZATION side — never shares a representative with authentication.
  ["authz", "authorization", "authorize", "authoriz"],
  // (A billing/pricing group was deliberately NOT added — see the FALSE-POSITIVE
  // DISCIPLINE note above: its candidate members were not mutually substitutable.)
  //
  // #866 slice 1 — GENERIC ABBREVIATIONS. Each is a written-out word and its
  // standard short form, so the members are the same word, not merely related
  // ones (the same bar as above). Written without reference to any test corpus;
  // deliberately short. "db" is 2 characters, so it is also on SHORT_TOKENS
  // (below), which lets it past the tokenizer's 3-character floor.
  ["database", "db"],
  ["configuration", "config", "cfg"],
  ["graphql", "gql"],
  ["linter", "lint"],
  ["repository", "repo"],
  ["kubernetes", "k8s"],
  ["package", "pkg"],
];

/**
 * #866 slice 1 — 2-character tokens that are kept despite the tokenizer's
 * ≥3-character floor. Only abbreviations with an alias group above belong
 * here; every other 2-char token stays noise.
 */
const SHORT_TOKENS: ReadonlySet<string> = new Set(["db"]);

/**
 * #866 slice 1 — multi-word spellings of a single dev term, rewritten to that
 * term before splitting (a per-token alias can't see across a space). Same bar
 * as the abbreviation groups: the phrase IS the term. Applied to stances and
 * proposals alike inside meaningfulTokens.
 */
const PHRASE_ABBREVIATIONS: readonly (readonly [RegExp, string])[] = [
  [/\bobject[- ]relational (?:mapper|mapping)s?\b/g, "orm"],
  [/\blocal[- ]storage\b/g, "localstorage"],
];

/**
 * Frozen token→representative map, built symmetrically from the groups above:
 * every member of a group maps to that group's first member (its representative),
 * so any two synonyms in the same group canonicalize to the same string. Each
 * member is registered both as written and as stemToken reduces it, so a group
 * can list plain words and still meet the stemmed tokens the tokenizer emits.
 */
const CONCEPT_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    CONCEPT_ALIAS_GROUPS.flatMap((group) => {
      const rep = group[0]!;
      return group.flatMap((member) => [[member, rep], [stemToken(member), rep]] as const);
    }),
  ),
);

/**
 * Canonicalize a single (already-stemmed) token to its synonym-group
 * representative, or return it unchanged when it belongs to no group. 1:1 —
 * never drops or splits a token, so the caller's token count is preserved.
 */
export function aliasCanonical(token: string): string {
  return CONCEPT_ALIASES[token] ?? token;
}

/**
 * Tokenize a string into meaningful, STEMMED tokens. Splits on any
 * non-alphanumeric run (so "console.log" → ["console","log"], "pay-per-request"
 * → ["pay","per","request"], and "argon2id" stays one token). Drops
 * function-word stopwords and ≤2-char noise, keeps 3-char decisive acronyms
 * (sql/orm/jwt), then stems each survivor.
 *
 * (B) — threshold lowered from the legacy ≥4 to ≥3 so short acronyms count;
 * combined with the stopword guard this raises recall on acronym-driven
 * concepts without re-opening the short-fragment false positives (the surface
 * matcher's word-boundary guard is unchanged).
 *
 * Paraphrase bridge: after stemming, each token is canonicalized through the
 * curated CONCEPT_ALIASES table (aliasCanonical) so synonyms collapse to one
 * representative. This is the single choke point every concept consumer shares,
 * so the alias bridge applies uniformly and symmetrically to stored concepts
 * and proposals alike. Per-token and 1:1, so token count (and thus the
 * single-token hard-block floor) is preserved.
 */
export function meaningfulTokens(s: string): string[] {
  let lower = s.toLowerCase();
  for (const [re, abbr] of PHRASE_ABBREVIATIONS) lower = lower.replace(re, abbr);
  return lower
    .split(/[^a-z0-9]+/)
    .filter((t) => (t.length >= 3 || SHORT_TOKENS.has(t)) && !SHORT_STOPWORDS.has(t))
    .map(stemToken)
    .map(aliasCanonical);
}

// ---------------------------------------------------------------------
// #866 slice 1 — LOCALITY + tokenize-once.
//
// The concept lane used to accept a stance's words ANYWHERE in a proposal
// string, at any distance and in any order. For a present_* option title that
// is fine; for a whole-file Write (the PreToolUse hook passes the entire file
// as one string) it meant any 100 KB test file that said "skip" on one line and
// "failing" two hundred lines later tripped the stance "skip the failing test".
// Measured on 300 real repo files: 28 such (stance, file) fires; requiring the
// words to co-occur inside ONE line or sentence removed all 28 and lost no
// recall on the labeled corpus.
//
// A segment is a line, or a sentence ended by `.`, `;`, `!` or `?` followed by
// whitespace or the end of the text. "console.log" and "moment.js" stay whole
// (no whitespace after the dot).
//
// The proposal is tokenized ONCE per call (PreparedProposal) and reused across
// every stance — the matcher used to re-tokenize the whole proposal per stance,
// about 1.3 s for a large Write at the 200-stance cap.
// ---------------------------------------------------------------------

/** One line or sentence of a proposal string, tokenized. */
export interface ProposalSegment {
  text: string;
  tokens: ReadonlySet<string>;
}

/** A proposal string, tokenized once (lazily) for every stance in one call. */
export class PreparedProposal {
  readonly raw: string;
  readonly lower: string;
  private _tokens?: ReadonlySet<string>;
  private _segments?: readonly ProposalSegment[];
  constructor(raw: string) {
    this.raw = raw;
    this.lower = raw.trim().toLowerCase();
  }
  /** Every meaningful token of the whole string. */
  get tokens(): ReadonlySet<string> {
    return (this._tokens ??= new Set(meaningfulTokens(this.raw)));
  }
  /** The string's lines and sentences, each tokenized. */
  get segments(): readonly ProposalSegment[] {
    return (this._segments ??= splitSegments(this.raw).map((text) => ({ text, tokens: new Set(meaningfulTokens(text)) })));
  }
}

/** Split text into lines and sentences (see the LOCALITY note above). */
export function splitSegments(text: string): string[] {
  return text.split(/\r?\n|[.;!?](?=\s|$)/).filter((s) => s.trim());
}

/** Distinct stance tokens, memoized per call (stances repeat across proposals). */
class TokenCache {
  private readonly map = new Map<string, readonly string[]>();
  distinct(s: string): readonly string[] {
    let v = this.map.get(s);
    if (!v) {
      v = [...new Set(meaningfulTokens(s))];
      this.map.set(s, v);
    }
    return v;
  }
}

/**
 * The first segment of `proposal` that holds EVERY token of `concept`, or null.
 * The locality-scoped form of conceptMatchesProposal, used by the session and
 * team concept lanes.
 */
function conceptSegmentMatch(conceptTokens: readonly string[], proposal: PreparedProposal): ProposalSegment | null {
  if (conceptTokens.length === 0) return null;
  // Cheap whole-string prefilter: a segment can't hold a token the string lacks.
  const all = proposal.tokens;
  if (!conceptTokens.every((t) => all.has(t))) return null;
  return proposal.segments.find((seg) => conceptTokens.every((t) => seg.tokens.has(t))) ?? null;
}

/**
 * True when every token of `concept` co-occurs inside one line or sentence of
 * `proposal`. Exported for tests and callers that hold a single string.
 */
export function conceptMatchesProposalLocally(concept: string, proposal: string): boolean {
  return conceptSegmentMatch([...new Set(meaningfulTokens(concept))], new PreparedProposal(proposal)) !== null;
}

/**
 * Y1' — fraction of meaningful concept tokens that appear in the proposal.
 * Returns 0..1. Used for near-miss detection: a stance is "almost flagged"
 * when the partial coverage is high enough to be relevant but below the
 * full-match threshold the blocking matchers use.
 *
 * (B) — now compares STEMMED token sets (was substring `.includes`), so a
 * near-miss survives morphology the same way a full match does.
 */
function tokenCoverage(concept: string, proposal: string | PreparedProposal): number {
  const tokens = meaningfulTokens(concept);
  if (tokens.length === 0) return 0;
  const pset = typeof proposal === "string" ? new Set(meaningfulTokens(proposal)) : proposal.tokens;
  const hits = tokens.filter((t) => pset.has(t)).length;
  return hits / tokens.length;
}

/** Threshold above which a partial match is surfaced as "near miss". */
const NEAR_MISS_THRESHOLD = 0.5;
/** #621 — how much of a stance raw edit text must cover for the reverse phrase
 *  check to count it. See findRejectedApproachMatch. */
const REVERSE_EDIT_MIN_COVERAGE = 0.5;
/** Cap on `consideredConcepts` so the JSON stays small. */
const CONSIDERED_CAP = 20;

// ---------------------------------------------------------------------
// Matchers (pure utilities; exported for unit tests)
// ---------------------------------------------------------------------

/**
 * Concept-token check used by both rejected-approach matching and team-pref
 * matching. Returns true when every meaningful token from `concept` (stemmed)
 * is PRESENT AS A WHOLE STEMMED TOKEN in `proposal`.
 *
 * (B) — this is the unified normalized token-EQUALITY basis that both the
 * session lane and the team lane now share. Pre-Phase-1 the team lane used raw
 * `.includes()` (caught morphology but re-opened rail∈guardrail) and the
 * session lane used a word-bounded regex (no false positive but missed
 * morphology). Stemmed set-membership gets BOTH right: "host" matches
 * "hosting" (same stem) yet "rail" does NOT match "guardrail" (distinct stems,
 * and equality — not substring — is the test).
 */
export function conceptMatchesProposal(concept: string, proposal: string): boolean {
  const tokens = meaningfulTokens(concept);
  if (tokens.length === 0) return false;
  const pset = new Set(meaningfulTokens(proposal));
  return tokens.every((t) => pset.has(t));
}

/**
 * SINGLE-TOKEN LOCAL HARD-BLOCK FLOOR.
 *
 * The 4→3 meaningful-token threshold (kept, because it lets multi-token
 * concepts that include a decisive acronym — "orm reporting layer" — match)
 * has a sharp edge on its own: a stored concept that reduces to ONE meaningful
 * token ("get"/"set"/"add"/"key"/"orm") would token-contain into ANY prose that
 * merely uses that word, hard-blocking unrelated proposals. Pre-PR the ≥4
 * filter dropped those tokens entirely, so they matched nothing.
 *
 * Fix: a stored concept may hard-block via PROSE token-containment only when it
 * carries ≥2 DISTINCT canonical tokens. A single-token concept can still
 * hard-block, but ONLY via exact concept-key equality against a NAMED proposal
 * concept (concept↔concept) — the same floor the cross-project advisory path
 * uses in isCrossProjectAdvisoryHit. Multi-token behavior is unchanged;
 * rail∉guardrail stays dead (equality, not substring).
 *
 * DISTINCT-CANONICAL (not array length): the alias layer can canonicalize two
 * different words of a stored concept to the SAME representative (e.g. a concept
 * whose two words both fall in one synonym group). By SET semantics that concept
 * effectively has one decisive token, so `.every()` would let it containment-
 * block any prose merely using one group member — reopening the single-token
 * false-block from the back door. Counting DISTINCT canonicals closes that for
 * every current and future group. The only thing it costs is the containment
 * block of a near-tautological within-group 2-word phrase ("cache memoize"),
 * which SHOULD NOT hard-block prose — so the cost is correct.
 */
export function containmentBlockAllowed(storedConcept: string): boolean {
  return new Set(meaningfulTokens(storedConcept)).size >= 2;
}

/**
 * (A) Concept↔concept matcher — the biggest free precision win. When the
 * agent's proposal carries its OWN named concept(s) (present_options'
 * `option.concept.name`, present_code_change's `concept`), compare those SHORT
 * strings directly against each stored SHORT concept, instead of matching the
 * stored concept's tokens against the raw proposal PROSE (concept-vs-prose,
 * lower precision — the whole reasoning blob is a big haystack).
 *
 * Two tiers, both high-precision because BOTH sides are short:
 *   1. Exact normalized-key equality (normalizeConceptKey) — a clear match.
 *   2. Full stemmed token-set containment (every stored-concept token present
 *      as a whole stemmed token in the proposal concept) — short-vs-short, so
 *      this is far tighter than concept-vs-prose and safe to hard-block.
 *
 * Partial overlap is NOT returned here (the caller routes it to the advisory
 * near-miss channel via tokenCoverage), honoring the behavior invariant:
 * only a CLEAR normalized-concept match becomes a new hard block.
 */
export function findConceptToConceptMatch(
  proposalConcepts: string[],
  storedConcepts: string[],
): { proposalConcept: string; storedConcept: string } | null {
  for (const stored of storedConcepts) {
    if (!stored?.trim()) continue;
    const storedKey = normalizeConceptKey(stored);
    for (const pc of proposalConcepts) {
      if (!pc?.trim()) continue;
      // Exact concept-key equality — always allowed, even for a single-token
      // concept (a named proposal concept that IS the stored concept).
      if (normalizeConceptKey(pc) === storedKey) return { proposalConcept: pc, storedConcept: stored };
      // Token-containment — floored to ≥2 meaningful tokens (single-token
      // concepts can't hard-block by containment; see containmentBlockAllowed).
      if (containmentBlockAllowed(stored) && conceptMatchesProposal(stored, pc)) {
        return { proposalConcept: pc, storedConcept: stored };
      }
    }
  }
  return null;
}

/**
 * (C, advisory-first) High-SIGNAL gate for a cross-project ADVISORY nudge.
 * Cross-project matches never hard-block, so the bar for even NUDGING is set
 * higher than the local hard-block bar to avoid spraying low-signal noise:
 *
 *   - EXACT normalizeConceptKey equality against one of the proposal's NAMED
 *     concepts (short-vs-short, unambiguous), OR
 *   - full stemmed token containment where the stored concept has ≥2 meaningful
 *     tokens (so single-token concepts like "api"/"orm"/"hooks" can't fire a
 *     nudge on any prose that merely mentions the word).
 *
 * The LOCAL hard-block path now shares the SAME single-token floor (see
 * containmentBlockAllowed) — a single-token concept, local or cross-project,
 * only fires via exact concept-key equality, never bare prose containment.
 */
export function isCrossProjectAdvisoryHit(
  storedConcept: string,
  proposalStrings: string[],
  proposalConcepts: string[],
): boolean {
  if (!storedConcept?.trim()) return false;
  const key = normalizeConceptKey(storedConcept);
  // Exact key equality against a NAMED proposal concept — always high-signal.
  if (proposalConcepts.some((pc) => pc?.trim() && normalizeConceptKey(pc) === key)) return true;
  // Full stemmed token containment, but only for multi-token concepts.
  if (containmentBlockAllowed(storedConcept)) {
    const texts = [...proposalStrings, ...proposalConcepts];
    if (texts.some((t) => conceptMatchesProposal(storedConcept, t))) return true;
  }
  return false;
}

/**
 * Minimal glob matcher for team-preference scope paths. Supports:
 *   - `**` matches any sequence (including path separators)
 *   - `*`  matches any run of non-separator chars
 * Everything else is literal. Good enough for scoping rules like
 * `packages/auth/**`, `src/*.ts`. We avoid adding minimatch as a
 * dependency just for this.
 */
export function matchesGlob(pathStr: string, glob: string, opts: GlobOptions = {}): boolean {
  const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++; // consume second *
    } else if (glob[i] === "*") {
      re += "[^/]*";
    } else {
      re += escape(glob[i]!); // `!` safe: i < glob.length loop bound
    }
  }
  const regex = new RegExp(`^${re}$`);
  if (regex.test(pathStr)) return true;
  // #621 — a leading `**/` also matches at the project root, but only for that
  // glob shape: `**/api/**` takes a top-level `api/x.ts`; `*/x.ts` and `*/**`
  // still need a directory.
  return !!opts.projectRelativePaths && glob.startsWith("**/") && !pathStr.startsWith("/") && regex.test(`/${pathStr}`);
}

export interface GlobOptions {
  /**
   * #621 — the paths are project-relative, as the PreToolUse hook now passes
   * them (teamScopePaths). An absolute path used to give a leading `**` + `/`
   * glob the separator it needs for a top-level file; this keeps that one case.
   * present_* calls leave it off, so their matching is unchanged.
   */
  projectRelativePaths?: boolean;
}

/** A scoped team rule applies when some proposal path matches one of its globs. */
function scopeHit(pref: TeamPreference, proposalPaths: string[], opts: GlobOptions): boolean {
  return proposalPaths.some((p) => pref.scope!.paths!.some((g) => matchesGlob(p, g, opts)));
}

/**
 * Team-preference violation check. Two paths:
 *   - kind: "avoid"   → matches just like a rejected approach (concept tokens
 *     present in proposal). Returns the matched preference.
 *   - kind: "require" → only enforced when the concept is phrased as
 *     "<thing> for <domain>" (e.g. "argon2id for password hashing"). A
 *     proposal mentioning the domain ("password hashing") but lacking the
 *     required thing ("argon2id") is a violation. Concepts without a "for"
 *     clause stay advisory (firstCallHint surfaces them).
 *
 * Why advisory require: detecting "you should have done X but didn't" without
 * a domain ontology is too noisy. The "X for Y" convention is opt-in; teams
 * that want enforcement write their preferences that way.
 */
export function findTeamPreferenceViolation(
  proposalStrings: string[],
  prefs: TeamPreference[],
  proposalPaths: string[] = [],
  globOpts: GlobOptions = {},
): { proposal: string; pref: TeamPreference; via: "avoid" | "require" } | null {
  // #866 — tokenize each proposal once for every pref (lazily).
  const prepared = proposalStrings.map((s) => new PreparedProposal(s));
  const cache = new TokenCache();
  for (const pref of prefs) {
    if (pref.kind === "prefer") continue; // 'prefer' is taste, never blocks

    // Scope check: if the pref is scoped AND the proposal carries path info,
    // require at least one proposal path to match the scope. If the proposal
    // has NO paths, skip this pref — we can't verify scope, so we bias toward
    // NOT blocking (avoid false positives on unrelated work).
    if (pref.scope?.paths?.length) {
      if (proposalPaths.length === 0) continue;
      if (!scopeHit(pref, proposalPaths, globOpts)) continue;
    }

    if (pref.kind === "avoid") {
      // Floored to ≥2 meaningful tokens (containmentBlockAllowed): a single-token
      // team-avoid ("orm"/"any") can't hard-block ordinary prose; it still blocks
      // via exact concept↔concept key (runPreflight Lane-2 fallback).
      const tokens = cache.distinct(pref.concept);
      if (tokens.length < 2) continue;
      // #866 — locality: the words must co-occur in one line or sentence.
      for (const p of prepared) {
        if (!p.lower) continue;
        if (conceptSegmentMatch(tokens, p)) {
          return { proposal: p.raw, pref, via: "avoid" };
        }
      }
    }

    if (pref.kind === "require") {
      const forIdx = pref.concept.toLowerCase().indexOf(" for ");
      if (forIdx === -1) continue; // no "X for Y" → can't infer domain → advisory only
      const required = pref.concept.slice(0, forIdx).trim();
      const domain = pref.concept.slice(forIdx + 5).trim();
      if (!required || !domain) continue;
      const domainTokens = cache.distinct(domain);
      const requiredTokens = cache.distinct(required);
      for (const p of prepared) {
        if (!p.lower) continue;
        const proposal = p.raw;
        const mentionsDomain = domainTokens.length > 0 && domainTokens.every((t) => p.tokens.has(t));
        if (!mentionsDomain) continue;
        const hasRequired = requiredTokens.length > 0 && requiredTokens.every((t) => p.tokens.has(t));
        if (!hasRequired) {
          return { proposal, pref, via: "require" };
        }
      }
    }
  }
  return null;
}

/**
 * Match a proposal against a list of previously-rejected approaches.
 *
 * Two layers:
 *   1) Surface: case-insensitive substring against the rejection description
 *      (and its colon-delimited fragments, so "Deploy: Railway" catches bare
 *      "Railway" proposals).
 *   2) Concept: when a rejected approach carries a `concept`, match if the
 *      concept's keywords appear anywhere in the proposal. This catches
 *      paraphrased re-proposals — e.g. "Deploy to Fly.io" still blocks
 *      after rejecting Railway with concept "pay-per-request hosting".
 */
/**
 * True when `needle` appears in `haystack` as a whole word / phrase, NOT as a
 * substring fragment. Both args are assumed already lower-cased.
 *
 * This is the fix for the surface false-positive: the old matcher used raw
 * `String.includes`, so a short rejected stance like "PR" matched inside
 * "a**ppr**oach" / "ex**pr**ess", and "rail" inside "guard**rail**" — blocking
 * unrelated proposals. A needle under 3 chars never matches; longer needles
 * must be flanked by a non-alphanumeric char or a string edge, so "railway"
 * still matches "deploy to railway" but not "guardrail".
 */
function containsAsPhrase(haystack: string, needle: string): boolean {
  const n = needle.trim();
  if (n.length < 3) return false;
  const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${esc}(?:[^a-z0-9]|$)`).test(haystack);
}

/**
 * #680 slice 4 — the page rule-out lane's phrase test: like containsAsPhrase,
 * but with UNICODE word boundaries (a rule-out phrase may be non-Latin text,
 * and an ASCII boundary class treats every non-Latin letter as a boundary, so
 * "очередь" would match inside "переочередь"). Used ONLY for page_rule_out rows;
 * ordinary stance matching keeps containsAsPhrase unchanged. Lookbehind and
 * \p{…} with the `u` flag are supported on every Node this package runs on
 * (>=20), including inside the PreToolUse hook.
 */
function containsAsPhraseUnicode(haystack: string, needle: string): boolean {
  const n = needle.trim();
  if (n.length < 3) return false;
  const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "u").test(haystack);
}

export function findRejectedApproachMatch(
  proposalStrings: string[],
  rejected: RejectedApproach[],
  opts: { rawEditText?: boolean; rawEditTextFrom?: number; negationGuard?: boolean } = {},
): RejectedApproachMatch | null {
  const clean = (s: string) => s.trim().toLowerCase();
  // #866 — every proposal string is tokenized at most once for all stances.
  const prepared = proposalStrings.map((s) => new PreparedProposal(s));
  const cache = new TokenCache();
  // #866 negation guard — the first match found only in a negated context.
  // Scanning goes on: any later match that ISN'T negated wins (hard block).
  let firstNegated: RejectedApproachMatch | null = null;
  for (const rej of rejected) {
    const rejNormalized = clean(rej.description);
    if (!rejNormalized) continue;
    const stanceText = `${rej.description} ${rej.concept ?? ""}`;
    /** The match to return now, or null when it was negated (and recorded). */
    const take = (m: RejectedApproachMatch, contexts: readonly MatchContext[]): RejectedApproachMatch | null => {
      if (!opts.negationGuard) return m;
      const cue = negatedContextCue(contexts, stanceText);
      if (!cue) return m;
      firstNegated ??= { ...m, negated: { cue } };
      return null;
    };
    // #680 slice 4 — a page "Rule this out" stance reaches ONLY a page's own
    // text, and only FORWARD: it blocks when the ruled-out phrase appears in a
    // page body block. Page bodies are the strings from `rawEditTextFrom` on,
    // which only a page proposal sets (present_page, a page revise, a file-watch
    // save). No reverse lane (an option titled "Purge queue" or a page titled
    // "Stale sessions" is not the phrase), no specific-noun lane, no concept
    // lane, and nothing else (other artifact types, the PreToolUse hook's raw
    // edits) — the phrase is page text, not a named approach.
    if (rej.origin === "page_rule_out") {
      if (opts.rawEditTextFrom === undefined) continue;
      for (let idx = opts.rawEditTextFrom; idx < proposalStrings.length; idx++) {
        const proposal = proposalStrings[idx]!;
        if (containsAsPhraseUnicode(clean(proposal), rejNormalized)) return { proposal, rejected: rej, via: "surface" };
      }
      continue;
    }
    // The portion AFTER the first colon is the specific rejection noun
    // ("Deploy: Railway" → "railway"); the prefix is the category and
    // recurs across unrelated rejections, so we don't match on it.
    const specificNoun = rejNormalized.includes(":")
      ? rejNormalized.split(":").slice(1).join(":").trim()
      : rejNormalized;
    const conceptTokens = rej.concept ? cache.distinct(rej.concept) : [];
    for (let idx = 0; idx < prepared.length; idx++) {
      const pp = prepared[idx]!;
      const proposal = pp.raw;
      const p = pp.lower;
      if (!p) continue;
      // #680 — `rawEditTextFrom`: strings from this index on are raw text (a
      // page's body blocks); the ones before it (title, summary) are named
      // proposal text and keep the normal reverse lane.
      const rawEditText = opts.rawEditText || (opts.rawEditTextFrom !== undefined && idx >= opts.rawEditTextFrom);
      // Whole rejection description present as a phrase in the PROPOSAL
      // (word-bounded, so a short stance can't match a fragment of a word).
      if (containsAsPhrase(p, rejNormalized)) {
        const m = take({ proposal, rejected: rej, via: "surface" }, opts.negationGuard ? phraseContexts(pp, rejNormalized) : []);
        if (m) return m;
      }
      // REVERSE direction — the proposal appears INSIDE the rejection. P3: this
      // used the WHOLE description as the haystack, which made the lane
      // sensitive to how much BACKGROUND a key happened to carry rather than to
      // what was actually rejected. Two false-block classes fell out of that,
      // and they are the same bug from both ends:
      //   - a LONG key ("<background paragraph>: Redis" — the pre-P3 decision
      //     format) blocked ANY short proposal appearing anywhere in that
      //     paragraph, including the option the human CHOSE;
      //   - a SHORT key ("Cache backend: Redis") blocks a later option TITLED
      //     with the generic fork words in the category prefix ("Cache
      //     backend", "Error handling").
      // The category prefix is not the stance. Match the reverse direction
      // against the SPECIFIC NOUN only — identical to the whole description
      // when there is no colon, so colon-less keys (artifact titles, the
      // human-named reject concept, team prefs) are untouched. "redis" still
      // blocks under a "redis for caching" key; a prefix word no longer blocks
      // anything on its own.
      //
      // #621 — a present_* string NAMES an approach, so a short title inside a
      // stance ("Redis" in "Use Redis for the session cache") is a real
      // re-proposal. Raw edit text names nothing: `new_string: "client"` inside
      // "Add retry to the payment client" is just a word the stance happens to
      // use. So raw text must also cover enough of the stance to stand for it.
      // "redis" still asks under "redis cache"; a lone word from a long stance
      // doesn't. The concept lane below remains the catch for a paraphrase.
      //
      // #866 — only a proposal no longer than the noun can sit inside it. The
      // length check also keeps a whole-file Write from being compiled into a
      // regex: a large enough file threw "Regular expression too large", which
      // the per-entry guard then read as every stance being malformed, so the
      // edit went through with no stance checked at all.
      if (
        p.length <= specificNoun.length &&
        containsAsPhrase(specificNoun, p) &&
        (!rawEditText || tokenCoverage(specificNoun, pp) >= REVERSE_EDIT_MIN_COVERAGE)
      ) {
        // The whole proposal sits inside the stance: it is its own context.
        const m = take({ proposal, rejected: rej, via: "surface" }, [{ text: p, start: 0, end: p.length }]);
        if (m) return m;
      }
      // Specific noun of the rejection (post-colon), as a whole word.
      if (containsAsPhrase(p, specificNoun)) {
        const m = take({ proposal, rejected: rej, via: "surface" }, opts.negationGuard ? phraseContexts(pp, specificNoun) : []);
        if (m) return m;
      }
      // (B) Concept match: every meaningful STEMMED concept token present as a
      // whole stemmed token in the proposal. Unified with the team lane on the
      // same token-equality basis so this lane now catches morphology
      // ("hosting" ← concept "host") that the old word-bounded per-token regex
      // missed, WITHOUT re-opening rail∈guardrail (equality, not substring).
      // Floored to ≥2 meaningful tokens so a single-token rejected concept
      // ("get"/"orm") can't hard-block ordinary prose (containmentBlockAllowed);
      // single-token concepts still block via exact concept↔concept key.
      // #866 — and the tokens must co-occur in ONE line or sentence of the
      // proposal (see the LOCALITY note above), not anywhere in a whole file.
      if (conceptTokens.length >= 2) {
        const seg = conceptSegmentMatch(conceptTokens, pp);
        if (seg) {
          const located = opts.negationGuard
            ? pp.segments.filter((g) => conceptTokens.every((t) => g.tokens.has(t))).map((g) => conceptContext(g.text, conceptTokens))
            : [];
          // An unprovable span anywhere → no contexts → the match stays hard.
          const contexts = located.every((c): c is MatchContext => c !== null) ? located : [];
          const m = take({ proposal, rejected: rej, via: "concept", segment: seg.text }, contexts);
          if (m) return m;
        }
      }
    }
  }
  return firstNegated;
}

// ---------------------------------------------------------------------
// #866 slice 2 — HUMAN-CONFIRMED ALIASES.
//
// A stance's own words miss most rewordings (the slice-1 corpus: 42% recall,
// paraphrases 0%). An alias is another name for the same rejected approach
// that a HUMAN confirmed ("store raw passwords" for "plaintext password
// storage"). It widens what the gate catches, so it is human authority: it is
// written only from the companion or the interactive terminal, never through
// MCP (an agent may only suggest one, which does nothing until confirmed).
//
// An alias hit never blocks. It ASKS: the PreToolUse hook asks (even under
// strict-stop), and a present_* proposal is admitted with an `alias`
// near-miss that names the stance and skips every inline quick-approve. The
// match rules are the stance's own: the alias as a whole-word phrase, or every
// one of its words (two or more) in one line or sentence. The negation guard
// applies too: an alias matched only in a removing or replacing context
// ("replace the raw password column with argon2id hashes") is not asked about.
// There is no reverse lane and no colon split: an alias is matched only as
// written.
// ---------------------------------------------------------------------

/** #866 slice 2 — at most this many confirmed aliases per stance are read. */
export const MAX_STANCE_ALIASES = 12;
export const STANCE_ALIAS_MIN = 3;
export const STANCE_ALIAS_MAX = 60;

/** Collapse whitespace and trim. */
function tidyAlias(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * The usable aliases on a stored list: strings only, tidied, within the
 * length bounds, deduplicated case-insensitively, capped. Anything else in the
 * stored value is ignored (never thrown on), so one bad entry can't disable
 * the stance. Used by the matcher, the store and both write doors.
 */
export function cleanStanceAliases(raw: unknown, cap: number = MAX_STANCE_ALIASES): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const a = tidyAlias(v);
    if (a.length < STANCE_ALIAS_MIN || a.length > STANCE_ALIAS_MAX) continue;
    const key = a.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
    if (out.length >= cap) break;
  }
  return out;
}

/** What findStanceAliasMatch found: a session-stance match through `alias`. */
export interface StanceAliasMatch extends RejectedApproachMatch {
  alias: string;
}

/** Trailing-dot or known prose abbreviations (e.g., i.e., a.k.a.) stay plain tokens; short dotted ids (x.y, a.b.c) stay dotted. */
const PROSE_ABBREVIATION_RE = /^(?:[a-z]\.){2,}$|^(?:e\.g|i\.e|a\.k\.a)$/;
const DOTFILE_TOKEN_RE = /^\.[a-z0-9_]+(?:\.[a-z0-9_-]+)*$/;
const DOTTED_IDENTIFIER_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/;

/** Split an alias into dot-bearing code tokens (`.env`, `String.prototype`, `config/.env`, `jest.mock('./storage')`) and plain remainder. */
function splitDottedAlias(lowerAlias: string): { dotted: string[]; plain: string } {
  if (!lowerAlias.includes(".")) return { dotted: [], plain: lowerAlias };
  const dotted: string[] = [];
  const seen = new Set<string>();
  const plainParts: string[] = [];
  for (const rawWord of lowerAlias.split(/\s+/)) {
    const outerStripped = rawWord.replace(/^[^a-z0-9.]+|[^a-z0-9.]+$/g, "");
    const cleaned = rawWord.replace(/^[^a-z0-9.]+|[^a-z0-9]+$/g, "");
    const literal = rawWord.replace(/^[,;:"'`]+|[,;:.:"'`]+$/g, "");
    let token: string | null = null;
    if (!PROSE_ABBREVIATION_RE.test(outerStripped)) {
      if (DOTFILE_TOKEN_RE.test(cleaned) || DOTTED_IDENTIFIER_RE.test(cleaned)) {
        token = cleaned;
      } else if (literal.includes(".") && /[a-z0-9]/.test(literal)) {
        // Conservative literal fallback so punctuated code (`config/.env`, `jest.mock('./storage')`) never splits into plain synonyms.
        token = literal;
      }
    }
    if (token) {
      if (!seen.has(token)) {
        seen.add(token);
        dotted.push(token);
      }
    } else if (rawWord) {
      plainParts.push(rawWord);
    }
  }
  return { dotted, plain: plainParts.join(" ") };
}

/** Stateless whole-token boundary matcher for a lowercase dotted token (e.g. `.env`, `jest.mock`, `config/.env`). */
function dottedTokenRegex(token: string): RegExp {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lead = /^[a-z0-9_]/.test(token) ? "(?<![a-z0-9_.])" : "(?<![a-z0-9_])";
  // Dotfiles (`.env`, `config/.env`) keep prefix matches like `.env.local` while ordinary identifiers reject `.v2.0.1` appends.
  const endsWithDotfile = /(?:^|\/)\.[a-z0-9_]+(?:\.[a-z0-9_-]+)*$/.test(token);
  const trail = endsWithDotfile
    ? "(?![a-z0-9_])"
    : /[a-z0-9_]$/.test(token)
      ? "(?![a-z0-9_])(?!\\.[a-z0-9_])"
      : "";
  return new RegExp(`${lead}${esc}${trail}`);
}

function conceptContextWithDotted(
  text: string,
  plainTokens: readonly string[],
  dottedRegexes: readonly RegExp[],
): MatchContext | null {
  let start = Infinity;
  let end = -Infinity;
  if (plainTokens.length > 0) {
    const base = conceptContext(text, plainTokens);
    if (!base) return null;
    start = base.start;
    end = base.end;
  }
  const lower = text.toLowerCase();
  for (const re of dottedRegexes) {
    const m = re.exec(lower);
    if (!m) return null;
    if (m.index < start) start = m.index;
    const mEnd = m.index + m[0].length;
    if (mEnd > end) end = mEnd;
  }
  return Number.isFinite(start) ? { text, start, end } : null;
}

/**
 * #866 slice 2 — the first stance whose confirmed alias the proposal names
 * (see HUMAN-CONFIRMED ALIASES). A match found only in negated contexts is
 * returned with `negated` set when no un-negated one exists; with
 * `negationGuard` off, the first match wins.
 */
export function findStanceAliasMatch(
  proposalStrings: string[],
  rejected: RejectedApproach[],
  opts: { negationGuard?: boolean } = {},
): StanceAliasMatch | null {
  const prepared = proposalStrings.map((s) => new PreparedProposal(s));
  const cache = new TokenCache();
  let firstNegated: StanceAliasMatch | null = null;
  for (const rej of rejected) {
    // A page rule-out is a literal page phrase; it has no aliases.
    if (rej.origin === "page_rule_out") continue;
    const aliases = cleanStanceAliases(rej.aliases);
    if (aliases.length === 0) continue;
    for (const alias of aliases) {
      // The canonical stance's own cues, and the MATCHED alias's, are the
      // approach, not a reversal. Never another alias's: one alias must not
      // change how a different one reads ("remove offline validation" would
      // otherwise make "Remove live endpoint checks" read as a re-proposal).
      const stanceText = `${rej.description} ${rej.concept ?? ""} ${alias}`;
      const take = (m: StanceAliasMatch, contexts: readonly MatchContext[]): StanceAliasMatch | null => {
        if (!opts.negationGuard) return m;
        const cue = negatedContextCue(contexts, stanceText);
        if (!cue) return m;
        firstNegated ??= { ...m, negated: { cue } };
        return null;
      };
      const lower = alias.toLowerCase();
      const { dotted, plain } = splitDottedAlias(lower);
      const tokens = dotted.length > 0
        ? (plain ? cache.distinct(plain) : [])
        : cache.distinct(alias);
      const dottedRegexes = dotted.map(dottedTokenRegex);
      const allowConcept =
        dotted.length + tokens.length >= 2 ||
        (dotted.length > 0 && cache.distinct(alias).length >= 2);
      for (const pp of prepared) {
        if (!pp.lower) continue;
        if (containsAsPhrase(pp.lower, lower)) {
          const m = take({ proposal: pp.raw, rejected: rej, via: "surface", alias }, opts.negationGuard ? phraseContexts(pp, lower) : []);
          if (m) return m;
        }
        if (allowConcept) {
          const seg = dotted.length === 0
            ? conceptSegmentMatch(tokens, pp)
            : (tokens.every((t) => pp.tokens.has(t)) && dottedRegexes.every((re) => re.test(pp.lower))
              ? pp.segments.find((g) => tokens.every((t) => g.tokens.has(t)) && dottedRegexes.every((re) => re.test(g.text.toLowerCase()))) ?? null
              : null);
          if (seg) {
            const located = opts.negationGuard
              ? pp.segments
                .filter((g) => tokens.every((t) => g.tokens.has(t)) && dottedRegexes.every((re) => re.test(g.text.toLowerCase())))
                .map((g) => dotted.length === 0 ? conceptContext(g.text, tokens) : conceptContextWithDotted(g.text, tokens, dottedRegexes))
              : [];
            const contexts = located.every((c): c is MatchContext => c !== null) ? located : [];
            const m = take({ proposal: pp.raw, rejected: rej, via: "concept", segment: seg.text, alias }, contexts);
            if (m) return m;
          }
        }
      }
    }
  }
  return firstNegated;
}

// ---------------------------------------------------------------------
// #866 slice 1 — NEGATION GUARD.
//
// Every hard false block in the labeled corpus (7/24 must-pass attempts) was a
// proposal that names the stance in order to move AWAY from it: "Remove the
// Redis session cache", "Keep REST; do not switch to GraphQL", "Replace
// moment.js date handling with date-fns". The words match; the intent is the
// reverse. When EVERY context a match was found in (the line or sentence, or
// the whole proposal for a short one) carries a negating or reversing cue
// BEFORE the matched words and in the same clause (see negatedContextCue), the
// match is returned with `negated` set, and runPreflight turns it from a hard
// block into a caution: the PreToolUse hook ASKS (even under strict-stop) with
// a reason naming the stance; a present_* proposal is admitted with a visible
// "matched your stance in a removing/replacing context" note in its preflight
// trace. Never a silent allow.
//
// The cost is a softer catch, never a miss: "replace X with <the rejected
// thing>" also carries a cue, so it asks instead of refusing. A cue that is
// part of the stance itself ("no retry on payments" rejected), or a curated
// synonym of a stance word ("remove" under "delete"), is ignored, so
// re-proposing that stance still hard-blocks. A match whose context can't be
// localized (a phrase spanning lines of a long proposal) stays a hard block.
// ---------------------------------------------------------------------

const NEGATION_CUE =
  /(?<![a-z0-9-])(?:no\s+longer|no|not|never|without|none|don't|dont|doesn't|doesnt|won't|wont|shouldn't|shouldnt|do\s+not|does\s+not|instead\s+of|rather\s+than|stop(?:s|ped|ping)?|prevent(?:s|ed|ing)?|get(?:ting)?\s+rid\s+of|rip(?:s|ping)?\s+out|(?:move|moves|moved|moving|migrate|migrates|migrated|migrating)\s+(?:off|away\s+from)|out\s+of|remov(?:e|es|ed|ing|al)|delet(?:e|es|ed|ing)|drop(?:s|ped|ping)?|replac(?:e|es|ed|ing)|revert(?:s|ed|ing)?|undo(?:es|ing)?|avoid(?:s|ed|ing)?|deprecat(?:e|es|ed|ing))(?![a-z0-9-])/g;

/** Lower case with ’ → ' — the same length as the input, so indices line up. */
function cueText(text: string): string {
  return text.toLowerCase().replace(/’/g, "'");
}

interface CueHit { cue: string; start: number; end: number }

/** Every negation cue in `text`, with its position (cue normalized: lower case,
 *  single spaces, ' for a curly apostrophe). */
function negationCueHits(text: string): CueHit[] {
  return [...cueText(text).matchAll(NEGATION_CUE)].map((m) => ({ cue: m[0].replace(/\s+/g, " "), start: m.index!, end: m.index! + m[0].length }));
}

/** Every negation cue in `text`, normalized. */
export function negationCues(text: string): string[] {
  return negationCueHits(text).map((h) => h.cue);
}

/** A clause break between a cue and the match: , : ; – — or the word "but". */
const CLAUSE_BREAK = /[,:;–—]|(?<![a-z0-9])but(?![a-z0-9])/;

/** Longest a whole proposal may be and still serve as its own context. */
const NEGATION_WHOLE_PROPOSAL_MAX = 400;

/** Where a match sits: the line or sentence (or short proposal) and the span
 *  [start, end) of the matched words inside it. */
interface MatchContext { text: string; start: number; end: number }

/**
 * The cue that negates EVERY context, or null.
 *
 * A cue counts only when it comes BEFORE the end of the matched words and in
 * the same clause: inside the span ("Make config immutable instead of global
 * mutable state"), or ahead of it with no clause break in between ("Remove
 * the Redis session cache", "Stop polling the database"). A cue that trails
 * the match ("Swallowing errors in empty catch blocks to avoid noisy logs") or
 * sits in an earlier clause ("Drop the old cache, then use Redis for the
 * session cache") describes something else, so the match stays a hard block.
 *
 * Cues that are part of the stance's own text, or a curated synonym of one of
 * its words, don't count (the stance may itself be phrased negatively).
 * No contexts → null: an unlocalized match stays a hard block.
 */
function negatedContextCue(contexts: readonly MatchContext[], stanceText: string): string | null {
  if (contexts.length === 0) return null;
  const ownCues = new Set(negationCues(stanceText));
  const ownTokens = new Set(meaningfulTokens(stanceText));
  // A cue word that IS a stance word, or its curated synonym ("remove" under a
  // stance that says "delete"), is the approach itself, not a reversal of it.
  const isOwn = (cue: string) => {
    if (ownCues.has(cue)) return true;
    const toks = meaningfulTokens(cue);
    return toks.length > 0 && toks.every((t) => ownTokens.has(t));
  };
  let first: string | null = null;
  for (const ctx of contexts) {
    const lower = cueText(ctx.text);
    const hit = negationCueHits(ctx.text).find((h) =>
      !isOwn(h.cue) &&
      h.start < ctx.end &&
      (h.end > ctx.start || !CLAUSE_BREAK.test(lower.slice(h.end, ctx.start))));
    if (!hit) return null;
    first ??= hit.cue;
  }
  return first;
}

/** The lines or sentences of `pp` that hold `phrase` (lower case) as whole
 *  words, each with the phrase's span. A phrase that only fits across segments
 *  falls back to the whole proposal when it is short; otherwise no context. */
function phraseContexts(pp: PreparedProposal, phrase: string): MatchContext[] {
  const esc = phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^a-z0-9])(${esc})(?=[^a-z0-9]|$)`, "g");
  const spansIn = (text: string): MatchContext[] =>
    [...text.toLowerCase().matchAll(re)].map((m) => {
      const start = m.index! + m[1]!.length;
      return { text, start, end: start + m[2]!.length };
    });
  const hits = pp.segments.flatMap((g) => spansIn(g.text));
  if (hits.length > 0) return hits;
  return pp.lower.length <= NEGATION_WHOLE_PROPOSAL_MAX ? spansIn(pp.lower) : [];
}

/** The span of a concept-lane match inside one segment: from the first to the
 *  last position where a stance token occurs. Null when the positional scan
 *  can't place every token (a multi-word spelling such as "object-relational
 *  mapper" is rewritten to "orm" before tokenizing): the span can't be proven,
 *  so the caller keeps the hard match rather than let a cue anywhere on the
 *  line soften it. */
function conceptContext(text: string, conceptTokens: readonly string[]): MatchContext | null {
  const want = new Set(conceptTokens);
  const first = new Map<string, { start: number; end: number }>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const w = m[0];
    if (!(w.length >= 3 || SHORT_TOKENS.has(w)) || SHORT_STOPWORDS.has(w)) continue;
    const t = aliasCanonical(stemToken(w));
    if (want.has(t) && !first.has(t)) first.set(t, { start: m.index!, end: m.index! + w.length });
  }
  if (first.size < want.size) return null;
  const spans = [...first.values()];
  return { text, start: Math.min(...spans.map((x) => x.start)), end: Math.max(...spans.map((x) => x.end)) };
}

/** What findRejectedApproachMatch found. */
export interface RejectedApproachMatch {
  proposal: string;
  rejected: RejectedApproach;
  via: "surface" | "concept";
  /** #866 — for a concept-lane match, the line or sentence that held every
   *  stance token. */
  segment?: string;
  /** #866 — set (with `negationGuard`) when every context of the match carries
   *  a negating or reversing cue: a caution, not a hard block. */
  negated?: { cue: string };
}

// ---------------------------------------------------------------------
// Orchestrator — what server.ts calls
// ---------------------------------------------------------------------

export interface PreflightInput {
  toolName: string;
  proposalStrings: string[];
  proposalPaths?: string[];
  /**
   * (A) The proposal's OWN named concept(s) — e.g. present_options'
   * `option.concept.name` or present_code_change's `concept`. When present,
   * the validator runs a high-precision concept↔concept comparison (short vs
   * short) in addition to the legacy concept-vs-prose path. Optional and
   * defaults to [] so callers that don't name a concept (the hot hook against a
   * raw edit) are unaffected.
   */
  proposalConcepts?: string[];
  rejectedApproaches: RejectedApproach[];
  teamPreferences: TeamPreference[];
  /**
   * (C, advisory-first) Cross-project 'avoid' stances from the global
   * philosophy ledger. These are ADVISORY ONLY — a match surfaces as a
   * `source:"global"` near-miss ("you avoided this in <project> — still want it
   * here?") and NEVER hard-blocks. Local session/team rejections are the only
   * hard-block authority. Caller (tool-helpers) dedups this against the
   * project's own rejections AND approvals/overrides before passing it in.
   */
  globalAdvisoryConcepts?: Array<{ concept: string; project?: string; reason?: string }>;
  /**
   * #621 — `proposalStrings` are a raw Edit/Write's text (the PreToolUse hook),
   * not an artifact's named proposal. Tightens only the reverse phrase check;
   * see findRejectedApproachMatch. Absent on every present_* call.
   */
  rawEditText?: boolean;
  /** #680 — like `rawEditText`, but only for `proposalStrings[i]` with
   *  i >= this index (a page's body blocks after its title and summary). */
  rawEditTextFrom?: number;
  /** #621 — `proposalPaths` are project-relative (the hook). See GlobOptions. */
  projectRelativePaths?: boolean;
  /** #809 — true when invoked via standalone CLI so refusal copy uses CLI verbs instead of MCP tool names. */
  standalone?: boolean;
}

export interface PreflightBlock {
  source: "session" | "team";
  /** LLM-facing tool error message, ready to drop into a text content block. */
  message: string;
  /** Companion-UI broadcast payload: shape matches the legacy `preflight_blocked` event. */
  broadcastEvent: {
    type: "preflight_blocked";
    toolName: string;
    source: "session" | "team";
    match: Record<string, unknown>;
  };
}

/**
 * Y1' — trace payload the validator computes alongside its block decision.
 * The caller persists it to disk + broadcasts it; the UI renders the
 * "Cross-checked your N prior stances" breadcrumb from these fields.
 *
 * Note: `at` and `artifactId` belong to the caller (the validator doesn't
 * know which artifact it ran for; it gets called BEFORE createArtifact).
 * The orchestrator returns the partial trace here; the caller stamps
 * those two fields when persisting.
 */
export interface PreflightTracePartial {
  decision: "admitted" | "blocked";
  consideredCount: number;
  consideredConcepts: PreflightConsideredConcept[];
  nearMisses: PreflightNearMiss[];
  block?: {
    source: "session" | "team";
    concept?: string;
    reason?: string;
    via?: "surface" | "concept" | "avoid" | "require";
  };
}

export type PreflightResult =
  | { blocked: false; trace: PreflightTracePartial; caution?: PreflightCaution }
  | { blocked: true; block: PreflightBlock; trace: PreflightTracePartial };

/**
 * #866 — a session stance matched, but only in a negated or reversing context
 * (see NEGATION GUARD), or (slice 2) only through a human-confirmed alias (see
 * HUMAN-CONFIRMED ALIASES). Not a block: the PreToolUse hook turns it into an ask
 * (even under strict-stop); a present_* proposal is admitted, and the trace
 * carries a `negated` (or `alias`) near-miss naming the stance.
 */
export interface PreflightCaution {
  source: "session";
  /** The human-facing ask text for the hook. Names the stance and the cue,
   *  and says what Allow and Deny mean — use it only when it IS the ask. */
  message: string;
  /** The same facts with no Allow/Deny wording, for when another gate governs
   *  the call (a strict stop has no Allow control). Appended after that
   *  gate's own reason. */
  note: string;
  match: {
    proposal: string;
    description: string;
    reason?: string;
    concept?: string;
    via: "surface" | "concept";
    /** The negating cue, for a negated stance match. */
    cue?: string;
    /** #866 slice 2 — the confirmed alias, for an alias match. */
    alias?: string;
  };
}

/**
 * Run both lanes of the pre-flight check (session-rejected first, then
 * team prefs) and return a structured result. Caller is responsible for
 * the broadcast and the MCP-shape error response — those are
 * presentation concerns this module deliberately does not own.
 *
 * Order matters: session-rejected wins because it's the user's most
 * recent stance and is what their brain expects to be enforced.
 */
const STANDALONE_TOOL_LABELS: Record<string, string> = {
  present_page: "present page",
  revise_artifact: "revise-page",
  present_options: "present options",
  page_watch: "watched-file save",
};

function preflightDisplayTool(toolName: string, standalone: boolean): string {
  return standalone ? (STANDALONE_TOOL_LABELS[toolName] ?? toolName) : toolName;
}

export function runPreflight(input: PreflightInput): PreflightResult {
  const { toolName, proposalStrings, proposalPaths = [], proposalConcepts = [], rejectedApproaches, teamPreferences, globalAdvisoryConcepts = [], rawEditText = false, rawEditTextFrom, projectRelativePaths = false, standalone = false } = input;
  const displayTool = preflightDisplayTool(toolName, standalone);
  const globOpts: GlobOptions = { projectRelativePaths };

  // (A) Near-miss + concept↔concept both benefit from also weighing the
  // agent's NAMED concept(s), not just the prose. The named concept is short
  // and precise, so a partial token overlap here is a strong "adjacent stance"
  // signal. Union it into the texts the coverage pass scans.
  const coverageTexts = proposalConcepts.length ? [...proposalStrings, ...proposalConcepts] : proposalStrings;
  // #866 — tokenized once for every stance below (was once per stance).
  const coveragePrepared = coverageTexts.map((t) => new PreparedProposal(t));

  // Y1' — build the trace's "considered" list FIRST. Includes every
  // session-rejected approach + every team pref whose scope (if any) the
  // proposal touches. This is the count the breadcrumb headlines —
  // "Cross-checked your N prior stances" — and the detail the user sees
  // on expand. Cap so the JSON stays small.
  const considered: PreflightConsideredConcept[] = [];
  for (const rej of rejectedApproaches) {
    if (considered.length >= CONSIDERED_CAP) break;
    considered.push({
      source: "session",
      concept: rej.concept ?? rej.description,
      reason: rej.reason,
    });
  }
  for (const pref of teamPreferences) {
    if (considered.length >= CONSIDERED_CAP) break;
    if (pref.kind === "prefer") continue; // never blocks; drop from "considered" too
    // Scope filter: skip prefs whose scope doesn't touch any proposal path.
    if (pref.scope?.paths?.length) {
      if (!scopeHit(pref, proposalPaths, globOpts)) continue;
    }
    considered.push({
      source: "team",
      concept: pref.concept,
      reason: pref.rationale,
    });
  }

  // Y1' — near-misses: stances whose tokens partially appear in the
  // proposal. Computed once, included in trace whether we block or not.
  // The blocking matchers below take precedence (a full match isn't a
  // near miss; it's a block).
  const nearMisses: PreflightNearMiss[] = [];
  for (const rej of rejectedApproaches) {
    // #680 slice 4 — a page rule-out is a literal phrase scoped to page text;
    // a partial token overlap is not a near miss of it.
    if (rej.origin === "page_rule_out") continue;
    const conceptText = rej.concept ?? rej.description;
    const cov = Math.max(
      ...coveragePrepared.map((p) => tokenCoverage(conceptText, p)),
      0,
    );
    if (cov >= NEAR_MISS_THRESHOLD && cov < 1) {
      nearMisses.push({
        source: "session",
        concept: conceptText,
        reason: rej.reason,
        why: `Partial token overlap (${Math.round(cov * 100)}%) with a past rejection.`,
      });
    }
  }
  for (const pref of teamPreferences) {
    if (pref.kind === "prefer") continue;
    if (pref.scope?.paths?.length) {
      if (!scopeHit(pref, proposalPaths, globOpts)) continue;
    }
    const cov = Math.max(
      ...coveragePrepared.map((p) => tokenCoverage(pref.concept, p)),
      0,
    );
    if (cov >= NEAR_MISS_THRESHOLD && cov < 1) {
      nearMisses.push({
        source: "team",
        concept: pref.concept,
        reason: pref.rationale,
        why: `Partial token overlap (${Math.round(cov * 100)}%) with a team policy.`,
      });
    }
  }

  // (C, advisory-first) Cross-project 'avoid' stances → ADVISORY near-misses
  // only. Never blocks. Uses the high-signal isCrossProjectAdvisoryHit gate
  // (exact named-concept key OR ≥2-token full containment) so single-token
  // concepts don't spray low-signal nudges. Deduped by the caller against local
  // rejections + approvals, so a concept this project has hard-blocked or
  // approved won't also nudge here.
  for (const g of globalAdvisoryConcepts) {
    if (!g.concept?.trim()) continue;
    if (isCrossProjectAdvisoryHit(g.concept, proposalStrings, proposalConcepts)) {
      nearMisses.push({
        source: "global",
        concept: g.concept,
        reason: g.reason,
        project: g.project,
        why: g.project
          ? `You avoided this in "${g.project}" — still want it here? (cross-project, advisory)`
          : `You avoided this in another project — still want it here? (cross-project, advisory)`,
      });
    }
  }

  // Lane 1 — session-scoped rejected approaches.
  let caution: PreflightCaution | undefined;
  if (rejectedApproaches.length > 0) {
    let match = findRejectedApproachMatch(proposalStrings, rejectedApproaches, { rawEditText, rawEditTextFrom, negationGuard: true });
    // (A) concept↔concept fallback: if the prose path didn't catch it but the
    // agent NAMED a concept, compare that short string against each stored
    // rejected concept (exact normalized key OR full stemmed token
    // containment). Higher precision than concept-vs-prose, so blocking here is
    // consistent with the behavior invariant (clear normalized-concept match).
    // #866 — also when the prose match was only negated: a NAMED concept that
    // is the stance is a re-proposal however the prose around it reads.
    if ((!match || match.negated) && proposalConcepts.length > 0) {
      for (const rej of rejectedApproaches) {
        if (!rej.concept) continue;
        const cc = findConceptToConceptMatch(proposalConcepts, [rej.concept]);
        if (cc) {
          match = { proposal: cc.proposalConcept, rejected: rej, via: "concept" };
          break;
        }
      }
    }
    // #866 slice 2 — no hard stance match: a confirmed alias ASKS. A negated
    // stance match already asks, and keeps its own wording. An alias matched
    // only in a removing or replacing context asks nothing (it is the reverse
    // of the approach, and an alias is weaker evidence than the stance's own
    // words); the trace still records it, with no `negated` flag, so it skips
    // no quick-approve.
    if (!match || match.negated) {
      const aliasMatch = match ? null : findStanceAliasMatch(proposalStrings, rejectedApproaches, { negationGuard: true });
      if (aliasMatch && !aliasMatch.negated) {
        caution = buildAliasCaution(aliasMatch);
        nearMisses.push({
          source: "session",
          concept: aliasMatch.rejected.concept ?? aliasMatch.rejected.description,
          reason: aliasMatch.rejected.reason,
          alias: aliasMatch.alias,
          why: `Matched "${aliasMatch.alias}", a name you confirmed for this stance, so it was admitted with this note instead of refused.`,
        });
      } else if (aliasMatch?.negated) {
        nearMisses.push({
          source: "session",
          concept: aliasMatch.rejected.concept ?? aliasMatch.rejected.description,
          reason: aliasMatch.rejected.reason,
          why: `Mentions "${aliasMatch.alias}", a name you confirmed for this stance, but in a removing or replacing context ("${aliasMatch.negated.cue}"), so it was not asked about.`,
        });
      }
    }
    if (match?.negated) {
      caution = buildCaution(match, match.negated.cue);
      nearMisses.push({
        source: "session",
        concept: match.rejected.concept ?? match.rejected.description,
        reason: match.rejected.reason,
        negated: true,
        why: `Matched this stance, but in a removing or replacing context ("${match.negated.cue}"), so it was admitted for your review instead of refused.`,
      });
    } else if (match) {
      const reasonLine = match.rejected.reason
        ? `\nPrior rejection reason: "${match.rejected.reason}"`
        : "";
      const conceptLine =
        match.via === "concept" && match.rejected.concept
          ? `\nMatched on underlying concept: "${match.rejected.concept}". ` +
            `A paraphrased proposal still counts — the user has rejected this kind of approach.`
          : "";
      // #680 slice 4 — a page rule-out is scoped to page text, so its refusal
      // says so (and doesn't steer the agent away from the phrase elsewhere).
      const message = match.rejected.origin === "page_rule_out"
        ? `REJECTED_APPROACH_BLOCKED: ${displayTool} refused — this page's text still contains "${match.rejected.description}", ` +
          `which the user ruled out on a page (in the block "${match.proposal}").${reasonLine}\n\n` +
          (standalone
            ? `Take that text out of the page and present it again. This stance applies only to pages (present page, revise-page, ` +
              `or a watched-file save); other commands are not affected. A page rule-out can't be allowed once: if it no longer applies, ` +
              `ask the human to retire it in the companion's Ledger, then present the page again. `
            : `Take that text out of the page and present it again. This stance applies only to pages (present_page, a page revise, ` +
              `a watched-file save); other tools are not affected. A page rule-out can't be allowed once: if it no longer applies, ` +
              `ask the human to retire it in the companion's Ledger, then present the page again. `) +
          `The artifact was NOT created.`
        :
        `REJECTED_APPROACH_BLOCKED: ${displayTool} refused — your proposal contains "${match.proposal}" ` +
        `which the user previously rejected ("${match.rejected.description}").${reasonLine}${conceptLine}\n\n` +
        `Do NOT retry with this approach. Propose an alternative. If this is a false positive or ` +
        `conditions have changed, ask the human to allow this proposal once or retire the stance from the companion UI's gate log ` +
        (standalone ? `before retrying. ` : `before retrying. Mentioning the rejected concept in present_findings is checked by this same gate. `) +
        `The artifact was NOT created.`;
      return {
        blocked: true,
        block: {
          source: "session",
          message,
          broadcastEvent: {
            type: "preflight_blocked",
            toolName,
            source: "session",
            match: {
              proposal: match.proposal,
              description: match.rejected.description,
              reason: match.rejected.reason,
              concept: match.rejected.concept,
              via: match.via,
              // #470 — with description + concept, the exact stance row an
              // allowance binds to.
              rejectedAt: match.rejected.rejectedAt,
              // #680 slice 4 — a page rule-out block is never allow-once
              // eligible (the daemon marks it so; see prepareBlockEvent).
              ...(match.rejected.origin === "page_rule_out" ? { origin: "page_rule_out" as const } : {}),
            },
          },
        },
        trace: {
          decision: "blocked",
          consideredCount: considered.length,
          consideredConcepts: considered,
          nearMisses,
          block: {
            source: "session",
            concept: match.rejected.concept ?? match.rejected.description,
            reason: match.rejected.reason,
            via: match.via,
          },
        },
      };
    }
  }

  // Lane 2 — team-preference violations. Distinct authority from session
  // memory: a team pref is committed to a file in the repo, so the block
  // message attributes to "team policy" not "the user".
  if (teamPreferences.length > 0) {
    let teamMatch = findTeamPreferenceViolation(proposalStrings, teamPreferences, proposalPaths, globOpts);
    // (A) concept↔concept fallback for team 'avoid' prefs (require stays
    // domain-gated in findTeamPreferenceViolation). Same scope discipline: a
    // scoped pref only fires when the proposal's paths intersect the scope, and
    // an unscoped-vs-no-path proposal is skipped to bias away from false blocks.
    if (!teamMatch && proposalConcepts.length > 0) {
      for (const pref of teamPreferences) {
        if (pref.kind !== "avoid") continue;
        if (pref.scope?.paths?.length) {
          if (proposalPaths.length === 0) continue;
          if (!scopeHit(pref, proposalPaths, globOpts)) continue;
        }
        const cc = findConceptToConceptMatch(proposalConcepts, [pref.concept]);
        if (cc) {
          teamMatch = { proposal: cc.proposalConcept, pref, via: "avoid" };
          break;
        }
      }
    }
    if (teamMatch) {
      const { pref, proposal, via } = teamMatch;
      const attribution = pref.addedBy ? ` (added by ${pref.addedBy})` : "";
      const scope = pref.scope?.paths?.length
        ? `\nScope: ${pref.scope.paths.join(", ")}`
        : "";
      const headline = via === "avoid"
        ? `your proposal touches "${proposal}" which conflicts with the team's "avoid: ${pref.concept}" policy`
        : `your proposal addresses "${proposal}" but is missing the team-required "${pref.concept}"`;
      const message =
        `REJECTED_APPROACH_BLOCKED: ${displayTool} refused — ${headline}.\n` +
        `Team rationale: "${pref.rationale}"${attribution}.${scope}\n\n` +
        (via === "avoid"
          ? standalone
            ? `Do NOT propose this. Revise to use an alternative approach, or ask the human before changing the team policy. The artifact was NOT created.`
            : `Do NOT propose this. Revise to use an alternative approach, or call present_findings to make a case for changing the team policy. The artifact was NOT created.`
          : standalone
            ? `Revise your proposal to use the required approach, or ask the human why this case warrants an exception. The artifact was NOT created.`
            : `Revise your proposal to use the required approach, or call present_findings to surface why this case warrants an exception. The artifact was NOT created.`);

      return {
        blocked: true,
        block: {
          source: "team",
          message,
          broadcastEvent: {
            type: "preflight_blocked",
            toolName,
            source: "team",
            match: {
              proposal,
              description: pref.concept,
              reason: pref.rationale,
              concept: pref.concept,
              via,
              kind: pref.kind,
              addedBy: pref.addedBy,
              scope: pref.scope?.paths,
            },
          },
        },
        trace: {
          decision: "blocked",
          consideredCount: considered.length,
          consideredConcepts: considered,
          nearMisses,
          block: {
            source: "team",
            concept: pref.concept,
            reason: pref.rationale,
            via,
          },
        },
      };
    }
  }

  return {
    blocked: false,
    trace: {
      decision: "admitted",
      consideredCount: considered.length,
      consideredConcepts: considered,
      nearMisses,
    },
    ...(caution ? { caution } : {}),
  };
}

/** #866 slice 2 — the caution for a confirmed-alias match. */
function buildAliasCaution(match: StanceAliasMatch): PreflightCaution {
  const rej = match.rejected;
  const reasonLine = rej.reason ? `\nPrior rejection reason: "${rej.reason}"` : "";
  const where = match.segment ? ` (in "${match.segment.trim().slice(0, 160)}")` : "";
  const message =
    `REJECTED_APPROACH_ASK: this change matches "${match.alias}"${where}, which you confirmed as another name for your stance ` +
    `"${rej.description}". An alias asks rather than refuses, so it is paused for your review.${reasonLine}\n\n` +
    `Allow it if it isn't that approach; deny it if it brings that approach back.`;
  const note =
    `Also, this change matches "${match.alias}", which you confirmed as another name for your stance "${rej.description}"; ` +
    `on its own that would have been a question for you, not a refusal.${reasonLine}`;
  return {
    source: "session",
    message,
    note,
    match: {
      proposal: match.proposal,
      description: rej.description,
      ...(rej.reason ? { reason: rej.reason } : {}),
      ...(rej.concept ? { concept: rej.concept } : {}),
      via: match.via,
      alias: match.alias,
    },
  };
}

/** #866 — the caution for a negated session match (see PreflightCaution). */
function buildCaution(match: RejectedApproachMatch, cue: string): PreflightCaution {
  const rej = match.rejected;
  const reasonLine = rej.reason ? `\nPrior rejection reason: "${rej.reason}"` : "";
  const conceptLine = rej.concept && rej.concept !== rej.description ? `\nMatched on underlying concept: "${rej.concept}".` : "";
  const message =
    `REJECTED_APPROACH_ASK: this change mentions your stance "${rej.description}", but in a removing or replacing context ` +
    `("${cue}"). It looks like it may move away from that approach rather than bring it back, so it is paused for your ` +
    `review instead of refused.${reasonLine}${conceptLine}\n\n` +
    `Allow it if it removes or replaces the rejected approach; deny it if it brings that approach back.`;
  const note =
    `Also, this change mentions your stance "${rej.description}" in a removing or replacing context ("${cue}"); ` +
    `on its own that would have been a question for you, not a refusal.${reasonLine}`;
  return {
    source: "session",
    message,
    note,
    match: {
      proposal: match.proposal,
      description: rej.description,
      ...(rej.reason ? { reason: rej.reason } : {}),
      ...(rej.concept ? { concept: rej.concept } : {}),
      via: match.via,
      cue,
    },
  };
}

// ===========================================================================
// #557 — one malformed ledger entry must not disable every stance.
// ===========================================================================

/**
 * The concept a stored entry can actually be matched on. A string is kept as
 * is; `null`/`undefined` stay as they are (the matcher already falls back to
 * the description); the option-schema shape `{ name: "…" }` yields its name.
 * Anything else (a number, an array, a boolean, another object) is treated as
 * ABSENT, so the entry still matches on its description. `changed` says the
 * stored value was not usable as written.
 */
export function coerceStanceConcept(concept: unknown): { concept: string | null | undefined; changed: boolean } {
  if (concept === undefined || concept === null || typeof concept === "string") return { concept, changed: false };
  if (typeof concept === "object" && !Array.isArray(concept)) {
    const name = (concept as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return { concept: name, changed: true };
  }
  return { concept: undefined, changed: true };
}

export interface GuardedPreflightResult {
  result: PreflightResult;
  /** Entries whose concept was unusable and was ignored or coerced (the entry still matched). */
  coerced: number[];
  /** Entries dropped because the matcher still threw on them. */
  skipped: number[];
}

/**
 * runPreflight, hardened per entry. Shared by the PreToolUse hook core (both
 * emitters) and the MCP-side present_* gate.
 *
 *   1. each entry's concept is made matchable (coerceStanceConcept); a fully
 *      valid ledger passes through untouched, as the very same objects;
 *   2. the matcher runs ONCE over the whole ledger — for a fully valid ledger
 *      this is exactly the call it always was, so its output is unchanged;
 *   3. only if that call throws is each entry probed alone (try/catch per
 *      entry); entries that still throw are dropped and the matcher runs once
 *      more over the survivors. If no single entry is to blame, the original
 *      error propagates unchanged.
 *
 * `indexOf` maps a position in `rejectedApproaches` to the index the caller
 * wants to report (the hook reports the file's array index).
 */
export function runPreflightGuarded(input: PreflightInput, indexOf: (i: number) => number = (i) => i): GuardedPreflightResult {
  const coerced: number[] = [];
  const skipped: number[] = [];
  let entries = input.rejectedApproaches.map((entry, i) => {
    const c = coerceStanceConcept((entry as { concept?: unknown }).concept);
    if (!c.changed) return { entry, i };
    coerced.push(indexOf(i));
    return { entry: { ...entry, concept: c.concept ?? undefined } as RejectedApproach, i };
  });
  const run = (list: typeof entries, team = input.teamPreferences) =>
    runPreflight({ ...input, rejectedApproaches: list.map((e) => e.entry), teamPreferences: team });
  let result: PreflightResult;
  try {
    result = run(entries);
  } catch (err) {
    const survivors = entries.filter((e) => {
      try {
        runPreflight({ toolName: input.toolName, proposalStrings: input.proposalStrings, proposalPaths: input.proposalPaths, proposalConcepts: input.proposalConcepts, rejectedApproaches: [e.entry], teamPreferences: [] });
        return true;
      } catch {
        skipped.push(indexOf(e.i));
        return false;
      }
    });
    if (survivors.length === entries.length) throw err; // not an entry fault: unchanged
    entries = survivors;
    result = run(entries);
  }
  return { result, coerced: coerced.sort((a, b) => a - b), skipped: skipped.sort((a, b) => a - b) };
}
