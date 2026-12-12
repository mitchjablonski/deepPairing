/**
 * #866 slice 2 review — alias suggestions through the production wiring: real
 * MCP server → real DaemonClient → real daemon composition
 * (`/memory/stance`, then the public `/api/stances` routes) → real FileStore.
 * A suggestion stays inert until the human confirms it through the public
 * bearer-gated route; the record_stance receipt is read from the persisted
 * row, so it is honest at the suggestion cap and for an already-confirmed name.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StanceWorld } from "./stance-exceptions.harness.js";

let world: StanceWorld;
afterEach(async () => { await world?.dispose(); });

const CONCEPT = "plaintext password storage";
const REASON = "hash credentials with argon2id";
const prefsPath = (dir: string) => path.join(dir, ".deeppairing", "preferences.json");
const rows = (dir: string) => (JSON.parse(fs.readFileSync(prefsPath(dir), "utf-8")).rejectedApproaches ?? []) as Array<Record<string, unknown>>;
const change = (reasoning: string) => ({
  filePath: "src/users.ts",
  changeType: "modify",
  before: "const users = [];",
  after: "export const users: string[] = [];",
  reasoning,
});

describe("#866 alias suggestions through the daemon", () => {
  it("record_stance → DaemonClient → daemon → store: the suggestion is saved inert, asks only after the human confirms it", async () => {
    world = new StanceWorld("dp-866-al-e2e-");
    const w = await world.wrapper();
    const added = await w.call("record_stance", { text: `${CONCEPT} -- ${REASON}`, requestedBy: "user", suggestedAliases: ["store raw passwords"] });
    expect(added.isError).toBeFalsy();
    expect(added.text).toContain('Suggested aliases waiting for the human to review: "store raw passwords"');
    expect(rows(world.dir)).toEqual([expect.objectContaining({ concept: CONCEPT, suggestedAliases: ["store raw passwords"] })]);
    expect(rows(world.dir)[0]).not.toHaveProperty("aliases");

    // Inert: the suggested name neither blocks nor asks.
    const before = await w.call("present_code_change", change("We store raw passwords so support can read them"));
    expect(before.isError, before.text).toBeFalsy();
    expect(before.text).not.toContain("Stance check (not a block)");

    // The human confirms it in the companion (public bearer-gated route).
    const listed = await (await world.publicRequest("/api/stances", { headers: { "X-Session-Id": w.sessionId } })).json();
    const stance = listed.stances[0];
    expect(stance.suggestedAliases).toEqual(["store raw passwords"]);
    const confirm = await world.publicRequest(`/api/stances/${stance.id}/aliases`, {
      method: "POST",
      headers: { "X-Session-Id": w.sessionId },
      body: JSON.stringify({ add: ["store raw passwords"], revision: stance.revision }),
    });
    expect(confirm.status).toBe(200);
    expect(rows(world.dir)[0]).toMatchObject({ aliases: ["store raw passwords"] });
    expect(rows(world.dir)[0]).not.toHaveProperty("suggestedAliases");

    // Now it asks: admitted for review with the stance check, never refused.
    const after = await w.call("present_code_change", change("We store raw passwords so support can read them, again"));
    expect(after.isError).toBeFalsy();
    expect(after.text).toContain('this matches "store raw passwords"');

    // The suggestion route can't confirm: an `aliases` key is still refused by the strict body.
    const smuggled = await w.client.addStance({ concept: "redis for caching", reason: "ops cost", addedVia: "mcp", requestedBy: "user", maxRows: 200, aliases: ["memcached"] } as never).catch((e: unknown) => e);
    expect(smuggled).toBeInstanceOf(Error);
    expect(rows(world.dir).some((r) => r.concept === "redis for caching")).toBe(false);
  });

  it("the receipt comes from the persisted row: an already-confirmed name and a full suggestion list are not reported as saved", async () => {
    world = new StanceWorld("dp-866-al-cap-");
    fs.mkdirSync(path.dirname(prefsPath(world.dir)), { recursive: true });
    fs.writeFileSync(prefsPath(world.dir), JSON.stringify({
      rejectedApproaches: [{
        description: CONCEPT, concept: CONCEPT, reason: REASON,
        aliases: ["store raw passwords"],
        suggestedAliases: Array.from({ length: 12 }, (_, i) => `suggested name ${i}`),
      }],
    }));
    const w = await world.wrapper();
    const r = await w.call("record_stance", { text: `${CONCEPT} -- ${REASON}`, requestedBy: "user", suggestedAliases: ["store raw passwords", "md5 password"] });
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toContain("waiting for the human to review");
    expect(r.text).toContain('Already confirmed by the human (nothing to suggest): "store raw passwords"');
    expect(r.text).toContain("1 suggested alias was not saved: this stance already holds the most suggestions it can.");
    expect(rows(world.dir)[0]!.suggestedAliases).toHaveLength(12);
    expect(rows(world.dir)[0]!.suggestedAliases).not.toContain("md5 password");
  });
});
