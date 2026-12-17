/**
 * Vitest setup — registers jest-dom matchers so React Testing Library tests
 * can use .toBeInTheDocument() / .toBeDisabled() etc.
 *
 * Extend OUR `expect` instead of importing "@testing-library/jest-dom/vitest".
 * That entry imports `vitest` without declaring it as a peer, so pnpm may hand
 * it any of the vitest copies in this workspace. When the copy differs from the
 * one running the tests, a second snapshot client takes over toMatchSnapshot()
 * and every snapshot test fails with "The snapshot state for … is not found"
 * (sts-bmyu). The type-only import keeps the matcher types.
 */
import type {} from "@testing-library/jest-dom/vitest";
import * as jestDomMatchers from "@testing-library/jest-dom/matchers";
import { expect } from "vitest";
expect.extend(jestDomMatchers);

// React Testing Library's cleanup is automatic in vitest via its setup, but
// we also clear any window globals we add.
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

afterEach(() => {
  cleanup();
  // Reset our connection-store shim
  try {
    delete (window as any).__dpConnectionStore;
  } catch {}
});

// D9 — useDraft persists composer text to sessionStorage BY DESIGN; between
// tests that persistence is cross-test bleed (a draft typed in one test
// prefills the composer in the next). Isolate every test.
import { beforeEach as __dpBeforeEach } from "vitest";
__dpBeforeEach(() => {
  try { sessionStorage.clear(); } catch { /* no storage in this env */ }
});

// #417 review — the draft in-flight marker is module state; a send a test left
// unsettled must not keep the next test's composer disabled.
import { __resetDraftSendingForTests } from "../hooks/useDraft";
import { setAdapterFactoryForTests } from "../lib/connection-adapter";
import { setMermaidEngineForTests } from "../components/MermaidDiagram";
import { setExportRendererForTests } from "../components/ExportMenu";
afterEach(() => {
  __resetDraftSendingForTests();
  setAdapterFactoryForTests(null);
  setMermaidEngineForTests(null);
  setExportRendererForTests(null);
});
