import { lodge } from "./lodgeEvents.ts";
import { summarize } from "../scripts/lodge-summary.ts";
import assert from "node:assert/strict";
Deno.test("domain separation, enum filtering, replay and funnel", () => {
  const lines: string[] = [];
  const original = console.info;
  console.info = (s) => lines.push(s);
  try {
    const order = "secret@example.com", service = order, run = order;
    const kind = "dedicated_starter_pack";
    lodge("paid", { order, kind });
    lodge("credited", { order, kind });
    lodge("entitled", { order, kind, service });
    lodge("ready", { service, run });
    lodge("players_positive", { service, run });
    lodge("snapshot_prepare_failed", { reason: order, kind: order });
  } finally {
    console.info = original;
  }
  assert(!lines.join("").includes("secret"));
  const row = JSON.parse(lines[2]);
  assert.notEqual(row.order, row.service);
  const result = summarize([...lines, ...lines]);
  assert.equal(result.readyWithPlayers, 1);
  assert.equal(result.paidStarterWithPlayers, 1);
  assert.equal(result.totals["snapshot_prepare_failed:other"], 1);
  assert.equal(result.totals.paid, 1);
});
