import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PreflightTrace } from "@deeppairing/shared";
import { PreflightBreadcrumb, classifyPreflightTier } from "../PreflightBreadcrumb";
import { resetLedgerStoreForTests } from "../../stores/ledger";

function trace(overrides: Partial<PreflightTrace> = {}): PreflightTrace {
  return {
    version: 1,
    at: new Date("2026-04-30T12:00:00Z").toISOString(),
    artifactId: "art_test",
    toolName: "present_findings",
    decision: "admitted",
    consideredCount: 0,
    consideredConcepts: [],
    nearMisses: [],
    ...overrides,
  };
}

function mockFetchTrace(t: PreflightTrace | null) {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ trace: t }),
  });
}

beforeEach(() => {
  // AA6.5 — bootstrap-dismissed flag is now in localStorage scoped by
  // projectRoot. Wipe both to give each test a clean "first-time user"
  // state regardless of which storage the prior test used.
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith("dp:preflight-bootstrap-dismissed")) localStorage.removeItem(k);
    }
    sessionStorage.removeItem("dp:preflight-bootstrap-dismissed");
  } catch {}
  // EE2 — reset the shared ledger store so each test starts with a
  // clean digest cache + listener flag.
  resetLedgerStoreForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetLedgerStoreForTests();
});

describe("PreflightBreadcrumb (Y1')", () => {
  it("renders nothing when no trace exists", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(null));
    const { container } = render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => expect(container.firstChild).toBeNull());
  });

  // Z3 — Y1' originally hid the breadcrumb on empty ledger; PMF council
  // amendment turned that into a bootstrap onboarding moment so first-
  // time users learn the moat exists. Suppressed once the user dismisses
  // (sessionStorage), or once they hit any non-empty trace.
  it("Z3: renders bootstrap onboarding when consideredCount is zero (and not dismissed)", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({ consideredCount: 0 })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => expect(
      screen.getByText(/Your philosophy ledger is empty/),
    ).toBeInTheDocument());
    expect(
      screen.getByText(/Reject something — or add reasoning/),
    ).toBeInTheDocument();
  });

  it("AA6.5: dismiss button persists via localStorage scoped by projectRoot", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", mockFetchTrace(trace({ consideredCount: 0 })));
    const first = render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => screen.getByText(/Your philosophy ledger is empty/));
    await user.click(screen.getByRole("button", { name: /dismiss bootstrap message/i }));
    // Disappears from this instance.
    expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
    first.unmount();

    // Mount a NEW instance for a different artifact — should still be hidden.
    render(<PreflightBreadcrumb artifactId="art_test_2" />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
  });

  it("AA6.5: dismissal is scoped per projectRoot (project A's dismiss doesn't silence project B)", async () => {
    // Pre-AA6.5 the key was global; dismissing in any project silenced
    // the bootstrap everywhere. Now each projectRoot has its own key
    // so the user re-onboards once per project.
    (window as any).__dpConnectionStore = { getState: () => ({ projectRoot: "/projects/A" }) };
    vi.stubGlobal("fetch", mockFetchTrace(trace({ consideredCount: 0 })));
    const userA = userEvent.setup();
    const a = render(<PreflightBreadcrumb artifactId="art_a" />);
    await waitFor(() => screen.getByText(/Your philosophy ledger is empty/));
    await userA.click(screen.getByRole("button", { name: /dismiss bootstrap message/i }));
    a.unmount();

    // Switch to project B; the bootstrap should appear again.
    (window as any).__dpConnectionStore = { getState: () => ({ projectRoot: "/projects/B" }) };
    render(<PreflightBreadcrumb artifactId="art_b" />);
    await waitFor(() => expect(
      screen.getByText(/Your philosophy ledger is empty/),
    ).toBeInTheDocument());
  });

  it("drops the empty-ledger note as soon as something is written to the ledger, and keeps it gone", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({ consideredCount: 0 })));
    // Two visited panes are both still mounted.
    const first = render(<><PreflightBreadcrumb artifactId="art_w0" /><PreflightBreadcrumb artifactId="art_w" /></>);
    await waitFor(() => expect(screen.getAllByText(/Your philosophy ledger is empty/)).toHaveLength(2));
    act(() => { window.dispatchEvent(new CustomEvent("dp:ledger-write")); });
    expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
    first.unmount();
    render(<PreflightBreadcrumb artifactId="art_w2" />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
  });

  it("AA6.5: a non-empty trace event implicit-dismisses the bootstrap", async () => {
    (window as any).__dpConnectionStore = { getState: () => ({ projectRoot: "/projects/A" }) };
    vi.stubGlobal("fetch", mockFetchTrace(trace({ consideredCount: 0 })));
    const a = render(<PreflightBreadcrumb artifactId="art_z" />);
    await waitFor(() => screen.getByText(/Your philosophy ledger is empty/));

    // Simulate the daemon broadcasting a non-empty trace for ANOTHER artifact.
    act(() => {
      window.dispatchEvent(new CustomEvent("dp:preflight-trace", {
        detail: {
          artifactId: "art_other_with_data",
          trace: trace({
            artifactId: "art_other_with_data",
            consideredCount: 5,
            consideredConcepts: [{ source: "session", concept: "x" }],
          }),
        },
      }));
    });
    // The bootstrap on THIS instance disappears (the user has a ledger now).
    expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
    a.unmount();

    // Mount a fresh instance — dismissal persists in localStorage for this project.
    vi.stubGlobal("fetch", mockFetchTrace(trace({ consideredCount: 0 })));
    render(<PreflightBreadcrumb artifactId="art_after" />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
  });

  it("Z3: renders the active-voice headline with considered count + pluralization", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 14,
      consideredConcepts: [{ source: "session", concept: "graphql federation" }],
    })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => expect(
      screen.getByText(/14 prior stances shaped this proposal/),
    ).toBeInTheDocument());
  });

  it("Z3: uses 'stance' (singular) for count of 1", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "x" }],
    })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => expect(
      screen.getByText(/1 prior stance shaped this proposal/),
    ).toBeInTheDocument());
    expect(screen.queryByText(/1 prior stances shaped/)).not.toBeInTheDocument();
  });

  it("renders the near-miss line above the expand toggle (always visible when present)", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 3,
      consideredConcepts: [{ source: "session", concept: "x" }],
      nearMisses: [{
        source: "session",
        concept: "useEffect cleanup",
        why: "Partial token overlap (67%) with a past rejection.",
      }],
    })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => expect(
      screen.getByText(/Almost flagged this — your past stance on/),
    ).toBeInTheDocument());
    expect(screen.getByText("useEffect cleanup")).toBeInTheDocument();
  });

  it("#866 review — a confirmed-alias match leads a mixed trace, naming the alias and the stance, never 'adjacent'", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 3,
      consideredConcepts: [{ source: "session", concept: "x" }],
      nearMisses: [
        // A plain adjacency first in the trace, and a cross-project advisory.
        { source: "session", concept: "useEffect cleanup", why: "Partial token overlap (67%) with a past rejection." },
        { source: "global", concept: "redis for caching", project: "other" },
        { source: "session", concept: "plaintext password storage", reason: "hash with argon2id", alias: "store raw passwords", why: "Matched an alias." },
      ],
    })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    const lead = await screen.findByTestId("preflight-alias-match");
    expect(lead).toHaveTextContent("Stance check — this matches “store raw passwords”, a name you confirmed for your stance plaintext password storage");
    expect(lead).toHaveTextContent("hash with argon2id");
    expect(screen.queryByText(/Almost flagged this/)).not.toBeInTheDocument();
    expect(screen.queryByText(/is adjacent/)).not.toBeInTheDocument();
  });

  it("#866 — a negated stance match leads over plain adjacency", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 2,
      consideredConcepts: [{ source: "session", concept: "x" }],
      nearMisses: [
        { source: "session", concept: "useEffect cleanup" },
        { source: "session", concept: "redis session cache", negated: true },
      ],
    })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    const lead = await screen.findByTestId("preflight-negated-match");
    expect(lead).toHaveTextContent("this names your stance redis session cache in a removing or replacing context");
    expect(screen.queryByText(/Almost flagged this/)).not.toBeInTheDocument();
  });

  it("expand toggle reveals considered concepts on click", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 2,
      consideredConcepts: [
        { source: "session", concept: "global mutable state", reason: "testability" },
        { source: "team", concept: "manual SQL", reason: "use the orm" },
      ],
    })));
    render(<PreflightBreadcrumb artifactId="art_test" />);
    await waitFor(() => screen.getByText(/shaped this proposal/));
    expect(screen.queryByText("Considered:")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("Considered:")).toBeInTheDocument();
    expect(screen.getByText("global mutable state")).toBeInTheDocument();
    expect(screen.getByText("manual SQL")).toBeInTheDocument();
  });

  it("picks up live trace via dp:preflight-trace event without a refetch", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(null)); // no trace at fetch time
    render(<PreflightBreadcrumb artifactId="art_live" />);
    await new Promise((r) => setTimeout(r, 20));
    // Component is currently empty (no trace, no bootstrap).
    expect(screen.queryByText(/shaped this proposal/)).not.toBeInTheDocument();

    // Simulate the daemon broadcasting a fresh trace.
    act(() => {
      window.dispatchEvent(new CustomEvent("dp:preflight-trace", {
        detail: {
          artifactId: "art_live",
          trace: trace({
            artifactId: "art_live",
            consideredCount: 5,
            consideredConcepts: [{ source: "session", concept: "x" }],
          }),
        },
      }));
    });
    expect(
      screen.getByText(/5 prior stances shaped this proposal/),
    ).toBeInTheDocument();
  });

  it("ignores broadcast events scoped to a different artifact", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(null));
    render(<PreflightBreadcrumb artifactId="art_mine" />);
    await new Promise((r) => setTimeout(r, 20));
    act(() => {
      window.dispatchEvent(new CustomEvent("dp:preflight-trace", {
        detail: {
          artifactId: "art_someone_else",
          trace: trace({ consideredCount: 99, consideredConcepts: [{ source: "session", concept: "x" }] }),
        },
      }));
    });
    expect(screen.queryByText(/Cross-checked/)).not.toBeInTheDocument();
  });
});

// AA8 — three-tier visual treatment. Pure helper test plus per-tier
// render assertions. PMF council Z review pushed back on always-on
// violet box ("50 violet bars saying 'trust me'"); these tests pin the
// scarcity-equals-signal rules.
describe("classifyPreflightTier (AA8)", () => {
  it("bootstrap when consideredCount is 0", () => {
    expect(classifyPreflightTier(trace({ consideredCount: 0 }))).toBe("bootstrap");
  });

  it("signal when there's at least one near-miss", () => {
    expect(
      classifyPreflightTier(
        trace({
          consideredCount: 3,
          consideredConcepts: [{ source: "session", concept: "x" }],
          nearMisses: [{ source: "session", concept: "almost" }],
        }),
      ),
    ).toBe("signal");
  });

  it("signal when at least one considered concept is team-source", () => {
    expect(
      classifyPreflightTier(
        trace({
          consideredCount: 1,
          consideredConcepts: [{ source: "team", concept: "use the orm" }],
          nearMisses: [],
        }),
      ),
    ).toBe("signal");
  });

  it("ambient when only session-source concepts and no near-misses", () => {
    expect(
      classifyPreflightTier(
        trace({
          consideredCount: 5,
          consideredConcepts: [
            { source: "session", concept: "a" },
            { source: "session", concept: "b" },
          ],
          nearMisses: [],
        }),
      ),
    ).toBe("ambient");
  });

  it("near-miss wins over ambient even when other concepts are session-only", () => {
    expect(
      classifyPreflightTier(
        trace({
          consideredCount: 4,
          consideredConcepts: [{ source: "session", concept: "x" }],
          nearMisses: [{ source: "session", concept: "x" }],
        }),
      ),
    ).toBe("signal");
  });

  it("DD6 — escalates ambient to signal when a considered concept has citationCount ≥ 3", () => {
    const t = trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "global mutable state" }],
      nearMisses: [],
    });
    // No counts → ambient (existing behavior).
    expect(classifyPreflightTier(t)).toBe("ambient");
    // Below threshold → still ambient.
    expect(classifyPreflightTier(t, { "global mutable state": 2 })).toBe("ambient");
    // At threshold → signal.
    expect(classifyPreflightTier(t, { "global mutable state": 3 })).toBe("signal");
    // Above threshold → signal.
    expect(classifyPreflightTier(t, { "global mutable state": 11 })).toBe("signal");
  });

  it("DD6 — citation escalation respects per-concept matching (unrelated counts don't trip)", () => {
    const t = trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "alpha" }],
      nearMisses: [],
    });
    // High count for an unrelated concept doesn't escalate.
    expect(classifyPreflightTier(t, { "beta": 10 })).toBe("ambient");
  });

  it("EE3 — escalates on cross-project citation count even when project-local count is below threshold", () => {
    const t = trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "global mutable state" }],
      nearMisses: [],
    });
    // Project-local 1 (below DD6 threshold of 3), global 5 (at EE3 threshold).
    expect(classifyPreflightTier(t, {
      "global mutable state": { project: 1, global: 5 },
    })).toBe("signal");
    // Just-below global threshold (4) → still ambient.
    expect(classifyPreflightTier(t, {
      "global mutable state": { project: 1, global: 4 },
    })).toBe("ambient");
  });

  it("EE3 — back-compat: bare-number entries still treated as project-local count", () => {
    const t = trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "x" }],
      nearMisses: [],
    });
    // Pre-EE3 callers passed Record<string, number>; that path still works.
    expect(classifyPreflightTier(t, { x: 3 })).toBe("signal");
    expect(classifyPreflightTier(t, { x: 2 })).toBe("ambient");
  });
});

describe("PreflightBreadcrumb tier render (AA8)", () => {
  it("ambient tier renders the headline WITHOUT the violet card border", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 7,
      consideredConcepts: [{ source: "session", concept: "graphql" }],
      nearMisses: [],
    })));
    const { container } = render(<PreflightBreadcrumb artifactId="art_amb" />);
    await waitFor(() => screen.getByText(/7 prior stances shaped this proposal/));
    // Top-level wrapper is the ambient div (no violet border classes).
    const root = container.firstChild as HTMLElement;
    expect(root?.className ?? "").not.toMatch(/border-accent-violet/);
    expect(root?.className ?? "").not.toMatch(/bg-accent-violet-dim/);
  });

  it("signal tier renders the violet card when nearMisses is non-empty", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 3,
      consideredConcepts: [{ source: "session", concept: "x" }],
      nearMisses: [{ source: "session", concept: "useEffect cleanup" }],
    })));
    const { container } = render(<PreflightBreadcrumb artifactId="art_sig" />);
    await waitFor(() => screen.getByText(/3 prior stances shaped this proposal/));
    const root = container.firstChild as HTMLElement;
    expect(root?.className ?? "").toMatch(/border-accent-violet/);
    expect(root?.className ?? "").toMatch(/bg-accent-violet-dim/);
    expect(screen.getByText(/Almost flagged this/)).toBeInTheDocument();
  });

  it("signal tier renders the violet card when a team-source concept was weighed", async () => {
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "team", concept: "use the orm" }],
      nearMisses: [],
    })));
    const { container } = render(<PreflightBreadcrumb artifactId="art_team" />);
    await waitFor(() => screen.getByText(/1 prior stance shaped this proposal/));
    const root = container.firstChild as HTMLElement;
    expect(root?.className ?? "").toMatch(/border-accent-violet/);
    expect(root?.className ?? "").toMatch(/bg-accent-violet-dim/);
    // No near-miss line here; team-source alone earns the violet
    // treatment but the amber "almost flagged" only appears when a
    // near-miss exists.
    expect(screen.queryByText(/Almost flagged this/)).not.toBeInTheDocument();
  });

  it("EE9 — once classified signal, never downgrades to ambient mid-mount (latch)", async () => {
    // Pre-EE9 a popular stance hovering at the citation threshold could
    // flicker signal → ambient as topCitedStances reordered when new
    // traces landed. The latch keeps the violet chrome stable across
    // re-renders triggered by store updates.
    const { useLedgerStore } = await import("../../stores/ledger");
    const myTrace = trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "alpha" }],
      nearMisses: [],
    });
    // URL-aware fetch: trace endpoint returns the trace, digest
    // endpoint returns whatever's currently in the store. Otherwise
    // the store overwrites our seeded high-count digest.
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.includes("/preflight-trace")) {
        return Promise.resolve({ ok: true, json: async () => ({ trace: myTrace }) });
      }
      if (url.includes("/api/ledger/digest")) {
        return Promise.resolve({
          ok: true,
          json: async () => useLedgerStore.getState().digest,
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    }));
    // Seed shared store with a high citation count → tier should be signal.
    act(() => {
      useLedgerStore.setState({
        digest: {
          shapedThisProject: 1,
          nearMissesThisProject: 0,
          blockedThisProject: 0,
          sessionsTouched: 1,
          topCitedStances: [
            { concept: "alpha", source: "session", citationCount: 5, globalCitationCount: 5 },
          ],
          seededStances: [],
          globalLedger: { concepts: 1, projects: 1, multiProjectConcepts: 0 },
        },
        error: null,
        loading: false,
        version: 1,
      });
    });
    const { container } = render(<PreflightBreadcrumb artifactId="art_latch" />);
    await waitFor(() => screen.getByText(/1 prior stance shaped this proposal/));
    expect((container.firstChild as HTMLElement)?.className).toMatch(/border-accent-violet/);
    // Now simulate a re-fetch where the count drops below threshold —
    // pre-EE9 would flicker to ambient. With the latch, stays signal.
    act(() => {
      useLedgerStore.setState({
        digest: {
          shapedThisProject: 1,
          nearMissesThisProject: 0,
          blockedThisProject: 0,
          sessionsTouched: 1,
          topCitedStances: [
            { concept: "alpha", source: "session", citationCount: 1, globalCitationCount: 1 },
          ],
          seededStances: [],
          globalLedger: { concepts: 1, projects: 1, multiProjectConcepts: 0 },
        },
        error: null,
        loading: false,
        version: 2,
      });
    });
    expect((container.firstChild as HTMLElement)?.className).toMatch(/border-accent-violet/);
  });

  /**
   * R2 — THE FALSE BREADCRUMB. Round 13 photographed this component telling a
   * user "Your philosophy ledger is empty" on a page whose gate-block card was
   * quoting one of their own stances back at them, with six stances and nine
   * blocks in the store. The bug is a category error: the bootstrap tier fires
   * on `trace.consideredCount === 0` — a fact about ONE ARTIFACT's preflight —
   * and the copy states it as a fact about the LEDGER.
   */
  describe("R2 — never claims an empty ledger to someone who has one", () => {
    function seedDigestAwareFetch(digest: any, t = trace({ consideredCount: 0 })) {
      return async () => {
        const { useLedgerStore } = await import("../../stores/ledger");
        vi.stubGlobal("fetch", vi.fn((url: string) => {
          if (url.includes("/preflight-trace")) {
            return Promise.resolve({ ok: true, json: async () => ({ trace: t }) });
          }
          if (url.includes("/api/ledger/digest")) {
            return Promise.resolve({ ok: true, json: async () => useLedgerStore.getState().digest });
          }
          return Promise.resolve({ ok: true, json: async () => ({}) });
        }));
        act(() => {
          useLedgerStore.setState({ digest, error: null, loading: false, version: 1 });
        });
      };
    }

    const populated = {
      // The exact shape of the repro: a LOCAL ledger with publishing off, so
      // globalLedger.concepts is 0 and shapedThisProject is 0 — the two fields
      // the old empty-test looked at — while nine blocks have fired.
      shapedThisProject: 0,
      nearMissesThisProject: 0,
      blockedThisProject: 9,
      sessionsTouched: 3,
      topCitedStances: [{ concept: "in-memory session store", source: "session" as const, citationCount: 4 }],
      seededStances: [],
      globalLedger: { concepts: 0, projects: 0, multiProjectConcepts: 0 },
    };

    it("a zero-considered trace renders NOTHING when the ledger holds stances", async () => {
      await seedDigestAwareFetch(populated)();
      const { container } = render(<PreflightBreadcrumb artifactId="art_false" />);
      await waitFor(() => expect(container.firstChild).toBeNull());
      expect(screen.queryByText(/Your philosophy ledger is empty/)).not.toBeInTheDocument();
    });

    it("a genuinely empty ledger still gets the onboarding card (the Z3 behaviour is intact)", async () => {
      await seedDigestAwareFetch({
        shapedThisProject: 0, nearMissesThisProject: 0, blockedThisProject: 0, sessionsTouched: 0,
        topCitedStances: [], seededStances: [], globalLedger: { concepts: 0, projects: 0, multiProjectConcepts: 0 },
      })();
      render(<PreflightBreadcrumb artifactId="art_true_empty" />);
      await waitFor(() => screen.getByText(/Your philosophy ledger is empty/));
    });

    it("an unloaded digest is 'don't know', not 'empty' — the card still shows (fail-open onboarding)", async () => {
      // Positive-knowledge only: we suppress on POSITIVE evidence of a ledger.
      // A null digest (dead daemon, first paint) keeps the pre-R2 behaviour so
      // a first-time user isn't silently denied the onboarding moment.
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url.includes("/preflight-trace")) {
          return Promise.resolve({ ok: true, json: async () => ({ trace: trace({ consideredCount: 0 }) }) });
        }
        return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
      }));
      render(<PreflightBreadcrumb artifactId="art_unknown" />);
      await waitFor(() => screen.getByText(/Your philosophy ledger is empty/));
    });
  });

  it("ambient tier still expands considered concepts on click", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 2,
      consideredConcepts: [
        { source: "session", concept: "global mutable state", reason: "testability" },
        { source: "session", concept: "manual SQL", reason: "use the orm" },
      ],
      nearMisses: [],
    })));
    render(<PreflightBreadcrumb artifactId="art_amb_expand" />);
    await waitFor(() => screen.getByText(/2 prior stances shaped this proposal/));
    expect(screen.queryByText("Considered:")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("Considered:")).toBeInTheDocument();
    expect(screen.getByText("global mutable state")).toBeInTheDocument();
  });

  it("BB6 — clicking an expanded 'Considered' concept dispatches dp:open-your-taste with the ledger payload", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 1,
      consideredConcepts: [
        { source: "session", concept: "global mutable state", reason: "testability" },
      ],
      nearMisses: [],
    })));
    const events: any[] = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("dp:open-your-taste", listener);
    try {
      render(<PreflightBreadcrumb artifactId="art_link" />);
      await waitFor(() => screen.getByText(/1 prior stance shaped this proposal/));
      await user.click(screen.getByRole("button", { expanded: false })); // expand
      await user.click(screen.getByRole("button", { name: /global mutable state/i }));
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ initialTab: "ledger", highlightConcept: "global mutable state" });
    } finally {
      window.removeEventListener("dp:open-your-taste", listener);
    }
  });

  it("BB6 — clicking the violet card's 'Almost flagged' near-miss concept also dispatches the deep-link", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", mockFetchTrace(trace({
      consideredCount: 1,
      consideredConcepts: [{ source: "session", concept: "x" }],
      nearMisses: [{ source: "session", concept: "useEffect cleanup", reason: "pattern" }],
    })));
    const events: any[] = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("dp:open-your-taste", listener);
    try {
      render(<PreflightBreadcrumb artifactId="art_signal_link" />);
      await waitFor(() => screen.getByText(/Almost flagged this/));
      await user.click(screen.getByRole("button", { name: /useEffect cleanup/i }));
      expect(events).toHaveLength(1);
      expect(events[0].highlightConcept).toBe("useEffect cleanup");
      expect(events[0].initialTab).toBe("ledger");
    } finally {
      window.removeEventListener("dp:open-your-taste", listener);
    }
  });
});
