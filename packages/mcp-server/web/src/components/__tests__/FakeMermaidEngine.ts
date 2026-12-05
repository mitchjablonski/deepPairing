import { setMermaidEngineForTests, type MermaidConfig, type MermaidEngine } from "../MermaidDiagram";

export type RenderHandler = (
  id: string,
  text: string,
  renderIndex: number,
) => Promise<{ svg: string }> | { svg: string };

export interface FakeMermaidNodeSpec {
  id: string;
  label?: string;
}

export interface FakeMermaidEngineOptions {
  defaultSvg?: string;
  ariaLabel?: string;
  onRender?: RenderHandler;
  error?: unknown;
}

const DEFAULT_SVG = "<svg aria-label='diagram'><g class='node'></g></svg>";

function escapeXmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("'", "&apos;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Shared test double for `MermaidEngine` (`#798`).
 *
 * Records `initialize` and `render` calls, emits SVG fixtures with optional
 * incrementing `dp-mmd-<seq>-<idx>-flowchart-<name>-<idx>` node IDs, and
 * supports one-shot or persistent render overrides and error modes.
 */
export class FakeMermaidEngine implements MermaidEngine {
  readonly initializeCalls: MermaidConfig[] = [];
  readonly renderCalls: Array<{ id: string; text: string }> = [];

  private defaultSvg: string;
  private ariaLabel: string;
  private defaultHandler: RenderHandler | null = null;
  private defaultError: { active: boolean; value: unknown } = { active: false, value: null };
  private onceQueue: Array<
    | { kind: "svg"; svg: string }
    | { kind: "handler"; handler: RenderHandler }
    | { kind: "error"; value: unknown }
  > = [];
  private renderSeq = 0;

  constructor(options: FakeMermaidEngineOptions = {}) {
    this.defaultSvg = options.defaultSvg ?? DEFAULT_SVG;
    this.ariaLabel = options.ariaLabel ?? "diagram";
    this.defaultHandler = options.onRender ?? null;
    if (options.error !== undefined) {
      this.defaultError = { active: true, value: options.error };
    }
  }

  /** Builds a `<svg>` string containing `<g class='node'>` elements with incrementing Mermaid-style IDs. */
  buildNodeSvg(nodes: ReadonlyArray<string | FakeMermaidNodeSpec>, ariaLabel = this.ariaLabel): string {
    const seq = ++this.renderSeq;
    const body = nodes
      .map((entry, idx) => {
        const spec = typeof entry === "string" ? { id: entry, label: entry } : entry;
        const label = spec.label ?? spec.id;
        const domId = `dp-mmd-${seq}-${idx}-flowchart-${spec.id}-${idx}`;
        return `<g class='node' id='${escapeXmlAttr(domId)}'><text>${escapeXmlText(label)}</text></g>`;
      })
      .join("");
    return `<svg aria-label='${escapeXmlAttr(ariaLabel)}'>${body}</svg>`;
  }

  install(): this {
    setMermaidEngineForTests(this);
    return this;
  }

  reset(options?: FakeMermaidEngineOptions): this {
    this.initializeCalls.length = 0;
    this.renderCalls.length = 0;
    this.onceQueue.length = 0;
    this.renderSeq = 0;
    if (options) {
      this.defaultSvg = options.defaultSvg ?? DEFAULT_SVG;
      this.ariaLabel = options.ariaLabel ?? "diagram";
      this.defaultHandler = options.onRender ?? null;
      this.defaultError =
        options.error !== undefined ? { active: true, value: options.error } : { active: false, value: null };
    } else {
      this.defaultHandler = null;
      this.defaultError = { active: false, value: null };
    }
    return this;
  }

  respondWith(svg: string): this {
    this.defaultSvg = svg;
    this.defaultHandler = null;
    this.defaultError = { active: false, value: null };
    return this;
  }

  respondWithNodes(nodes: ReadonlyArray<string | FakeMermaidNodeSpec>, ariaLabel = this.ariaLabel): this {
    return this.onRender(() => ({ svg: this.buildNodeSvg(nodes, ariaLabel) }));
  }

  respondOnce(svg: string): this {
    this.onceQueue.push({ kind: "svg", svg });
    return this;
  }

  onRender(handler: RenderHandler): this {
    this.defaultHandler = handler;
    this.defaultError = { active: false, value: null };
    return this;
  }

  onRenderOnce(handler: RenderHandler): this {
    this.onceQueue.push({ kind: "handler", handler });
    return this;
  }

  failWith(error: unknown): this {
    this.defaultError = { active: true, value: error };
    return this;
  }

  failOnce(error: unknown): this {
    this.onceQueue.push({ kind: "error", value: error });
    return this;
  }

  initialize(config: MermaidConfig): void {
    this.initializeCalls.push(config);
  }

  async render(id: string, text: string): Promise<{ svg: string }> {
    const renderIndex = this.renderCalls.length;
    this.renderCalls.push({ id, text });

    const next = this.onceQueue.shift();
    if (next) {
      if (next.kind === "error") {
        throw next.value;
      }
      if (next.kind === "handler") {
        return await next.handler(id, text, renderIndex);
      }
      return { svg: next.svg };
    }

    if (this.defaultError.active) {
      throw this.defaultError.value;
    }

    if (this.defaultHandler) {
      return await this.defaultHandler(id, text, renderIndex);
    }

    return { svg: this.defaultSvg };
  }
}

export function installFakeMermaidEngine(options: FakeMermaidEngineOptions = {}): FakeMermaidEngine {
  return new FakeMermaidEngine(options).install();
}
