import { describe, expect, it } from "vitest";
import { coerceChangesetContent } from "@deeppairing/shared";
import { makeCallTool, setupServerTest } from "./server-test-harness.js";

const ctx = setupServerTest();
const callTool = makeCallTool(ctx);

async function presentPage(presentedBy?: string) {
  const result = await callTool("present_page", {
    title: "Review overview",
    html: "<h1>Review overview</h1><p>Validate the draft save path.</p>",
    ...(presentedBy !== undefined ? { presentedBy } : {}),
  });
  expect(result.isError).toBeFalsy();
  return ctx.store.getArtifacts().find((artifact) => artifact.type === "page")!;
}

function presentChangeset(extra: Record<string, unknown> = {}) {
  return callTool("present_changeset", {
    title: "Save drafts",
    files: [{ path: "src/drafts.ts", changeType: "modified", hunks: [] }],
    ...extra,
  });
}

function changeset() {
  const artifact = ctx.store.getArtifacts().find((entry) => entry.type === "changeset");
  expect(artifact).toBeDefined();
  return artifact!;
}

describe("present_changeset reviewPageId", () => {
  it("advertises and retains the page reference for the same normalized presenter", async () => {
    const { tools } = await ctx.client.listTools();
    expect(tools.find((tool) => tool.name === "present_changeset")?.inputSchema.properties)
      .toHaveProperty("reviewPageId");

    const label = "a".repeat(80);
    const page = await presentPage(label);
    const result = await presentChangeset({
      reviewPageId: ` ${page.id} `,
      presentedBy: ` ${label} extra label text `,
    });

    expect(result.isError).toBeFalsy();
    expect(result.text).not.toContain("Ignored reviewPageId");
    expect(changeset()).toMatchObject({ presentedBy: label, content: { reviewPageId: page.id } });
    expect(coerceChangesetContent(changeset().content).reviewPageId).toBe(page.id);
  });

  it.each(["art_missing", " ", null, 17])("drops the invalid page reference %j and still records the diff", async (reviewPageId) => {
    const result = await presentChangeset({ reviewPageId });

    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Ignored reviewPageId");
    expect(changeset().content).not.toHaveProperty("reviewPageId");
  });

  it("drops an ID belonging to another kind of artifact", async () => {
    const research = ctx.store.createArtifact({
      id: "art_research",
      type: "research",
      title: "Findings",
      content: { summary: "Notes", findings: [] },
    });
    const result = await presentChangeset({ reviewPageId: research.id });

    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Ignored reviewPageId");
    expect(changeset().content).not.toHaveProperty("reviewPageId");
  });

  it("drops a page presented under another identity", async () => {
    const page = await presentPage("reviewer");
    const result = await presentChangeset({ reviewPageId: page.id, presentedBy: "builder" });

    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Ignored reviewPageId");
    expect(changeset().content).not.toHaveProperty("reviewPageId");
  });

  it("keeps a changeset with no page reference in its original shape", async () => {
    const result = await presentChangeset();

    expect(result.isError).toBeFalsy();
    expect(result.text).not.toContain("Ignored reviewPageId");
    expect(Object.keys(changeset().content)).toEqual(["files"]);
  });

  it("ignores the reference on an external changeset", async () => {
    const page = await presentPage();
    const result = await presentChangeset({ reviewIntent: "external", reviewPageId: page.id });

    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Ignored reviewPageId");
    expect(changeset().content).toHaveProperty("reviewIntent", "external");
    expect(changeset().content).not.toHaveProperty("reviewPageId");
  });
});
