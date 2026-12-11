import { create } from "zustand";

type Theme = "dark" | "light" | "system";
// "auto" = fluid, viewport-scaled (the default; see the index.css clamp). The
// rest pin a fixed root size and override auto. "xxlarge"/"huge" lift the
// manual ceiling past the old 18px for large/high-DPI displays.
type FontSize = "auto" | "compact" | "default" | "large" | "xlarge" | "xxlarge" | "huge";

// Artifact-list sidebar width presets (px). The sidebar truncates titles hard,
// so wider presets give more descriptive labels (10 chars isn't enough on the
// default for many artifact names).
type SidebarWidth = "compact" | "default" | "wide" | "xwide";
export const SIDEBAR_WIDTHS: Record<SidebarWidth, number> = {
  compact: 200,
  default: 260,
  wide: 340,
  xwide: 440,
};

// Hoisted so fallbacks can reference the default preset without the
// Record<string, …> index turning it `| undefined`.
const VSCODE_PRESET = { label: "VS Code", template: "vscode://file/{path}:{line}:{column}" };

export const EDITOR_PRESETS: Record<string, { label: string; template: string }> = {
  vscode: VSCODE_PRESET,
  cursor: { label: "Cursor", template: "cursor://file/{path}:{line}:{column}" },
  windsurf: { label: "Windsurf", template: "windsurf://file/{path}:{line}:{column}" },
  zed: { label: "Zed", template: "zed://file/{path}:{line}:{column}" },
  jetbrains: { label: "JetBrains", template: "idea://open?file={path}&line={line}&column={column}" },
  sublime: { label: "Sublime Text", template: "subl://open?url=file://{path}&line={line}&column={column}" },
  none: { label: "None", template: "" },
};

interface PreferencesState {
  theme: Theme;
  fontSize: FontSize;
  contentWidth: "full" | "constrained";
  sidebarCollapsed: boolean;
  sidebarWidth: SidebarWidth;
  focusedPanel: "activity" | "artifact" | null;
  editorScheme: string;
  /** #430 PR 2 — the Next-up bar (docs/design/attention-hierarchy.md §4).
   *  Default OFF: with it off the UI is exactly what it was before PR 2. */
  nextUpBar: boolean;
  /** #856 — page review comment mode: an outline follows the element under
   *  the pointer. Default OFF (reading): clicks and text selections still
   *  comment, only the hover outline is gone. Per browser (localStorage). */
  pageCommentMode: boolean;

  setTheme: (theme: Theme) => void;
  setNextUpBar: (on: boolean) => void;
  setPageCommentMode: (on: boolean) => void;
  setFontSize: (size: FontSize) => void;
  toggleContentWidth: () => void;
  toggleSidebar: () => void;
  setSidebarWidth: (w: SidebarWidth) => void;
  setFocusedPanel: (panel: "activity" | "artifact" | null) => void;
  setEditorScheme: (scheme: string) => void;
  buildEditorLink: (filePath: string, line: number, column?: number) => string | null;
}

function getStoredTheme(): Theme {
  // M5 (#194) — default to "system" (honor the OS's prefers-color-scheme) when
  // the user hasn't made an explicit choice. An existing stored value ("dark"
  // /"light"/"system") is always respected. The non-browser branch keeps a
  // concrete fallback since matchMedia isn't available to resolve "system".
  if (typeof window === "undefined") return "dark";
  return (localStorage.getItem("dp-theme") as Theme) ?? "system";
}

function getStoredEditor(): string {
  if (typeof window === "undefined") return "vscode";
  return localStorage.getItem("dp-editor") ?? "vscode";
}

function getStoredFontSize(): FontSize {
  if (typeof window === "undefined") return "auto";
  return (localStorage.getItem("dp-font-size") as FontSize) ?? "auto";
}

function getStoredSidebarWidth(): SidebarWidth {
  if (typeof window === "undefined") return "default";
  const v = localStorage.getItem("dp-sidebar-width") as SidebarWidth | null;
  return v && v in SIDEBAR_WIDTHS ? v : "default";
}

/** Safe localStorage wrappers so the store loads in non-browser contexts. */
function lsGet(key: string): string | null {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return null;
  try { return localStorage.getItem(key); } catch { return null; }
}

function lsSet(key: string, value: string): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try { localStorage.setItem(key, value); } catch {}
}

function applyFontSize(size: FontSize): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-font-size", size);
}

/**
 * Resolve a Theme to the appearance actually on screen. "system" consults
 * prefers-color-scheme (defaulting to dark when matchMedia is unavailable, e.g.
 * SSR/jsdom). Exported so the command-palette toggle can flip AWAY from the
 * RESOLVED appearance rather than the raw setting — from "system" the raw value
 * isn't "dark"/"light", so a naive dark↔light flip could no-op against the OS.
 */
export function resolveTheme(theme: Theme): "dark" | "light" {
  if (theme !== "system") return theme;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", resolveTheme(theme));
}

export const usePreferencesStore = create<PreferencesState>((set, get) => {
  const initial = getStoredTheme();
  applyTheme(initial);
  const initialFontSize = getStoredFontSize();
  applyFontSize(initialFontSize);

  const editorKey = getStoredEditor();
  const editorScheme = EDITOR_PRESETS[editorKey]?.template ?? VSCODE_PRESET.template;

  return {
    theme: initial,
    fontSize: initialFontSize,
    contentWidth: (lsGet("dp-content-width") as "full" | "constrained") ?? "full",
    sidebarCollapsed: false,
    sidebarWidth: getStoredSidebarWidth(),
    focusedPanel: null,
    editorScheme,
    nextUpBar: lsGet("dp-next-up-bar") === "1",
    pageCommentMode: lsGet("dp-page-comment-mode") === "1",

    setNextUpBar: (on) => {
      lsSet("dp-next-up-bar", on ? "1" : "0");
      set({ nextUpBar: on });
    },

    setPageCommentMode: (on) => {
      lsSet("dp-page-comment-mode", on ? "1" : "0");
      set({ pageCommentMode: on });
    },

    setTheme: (theme) => {
      lsSet("dp-theme", theme);
      applyTheme(theme);
      set({ theme });
    },

    setFontSize: (size) => {
      lsSet("dp-font-size", size);
      applyFontSize(size);
      set({ fontSize: size });
    },

    setSidebarWidth: (w) => {
      lsSet("dp-sidebar-width", w);
      set({ sidebarWidth: w });
    },

    toggleContentWidth: () =>
      set((s) => {
        const next = s.contentWidth === "full" ? "constrained" : "full";
        lsSet("dp-content-width", next);
        return { contentWidth: next };
      }),

    toggleSidebar: () =>
      set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

    setFocusedPanel: (panel) => set({ focusedPanel: panel }),

    setEditorScheme: (scheme) => {
      // Find the preset key or save as custom
      const preset = Object.entries(EDITOR_PRESETS).find(([_, v]) => v.template === scheme);
      lsSet("dp-editor", preset ? preset[0] : "custom");
      lsSet("dp-editor-template", scheme);
      set({ editorScheme: scheme });
    },

    buildEditorLink: (filePath, line, column = 1) => {
      const scheme = get().editorScheme;
      if (!scheme) return null;
      // A code_change/plan step with no filePath (partial/legacy artifact) must
      // not crash the "open in editor" link — no path, no link.
      if (!filePath) return null;

      // Resolve relative paths against project root
      let absPath = filePath;
      if (!filePath.startsWith("/")) {
        try {
          const projectRoot = (window as any).__dpConnectionStore?.getState?.()?.projectRoot;
          if (projectRoot) {
            absPath = `${projectRoot}/${filePath}`;
          }
        } catch {}
      }

      return scheme
        .replace("{path}", absPath)
        .replace("{line}", String(line))
        .replace("{column}", String(column));
    },
  };
});
