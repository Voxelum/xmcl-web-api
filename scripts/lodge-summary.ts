import { events, reasons } from "../src/lodgeEvents.ts";
export function summarize(lines: string[]) {
  const seen = new Set<string>(),
    totals: Record<string, number> = {},
    runs = new Set<string>(),
    played = new Set<string>(),
    paid = new Set<string>(),
    credited = new Set<string>(),
    links = new Map<string, string>(),
    active = new Set<string>();
  const valid = (x: unknown): x is string =>
    typeof x === "string" && /^[a-f0-9]{32}$/.test(x);
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (
        row?.schema !== "lodge.v1" || !events.includes(row.event) ||
        !valid(row.id) || seen.has(row.id)
      ) continue;
      seen.add(row.id);
      const key = row.event +
        (row.reason
          ? ":" + (reasons.includes(row.reason) ? row.reason : "other")
          : "");
      totals[key] = (totals[key] ?? 0) + 1;
      if (valid(row.run)) {
        if (row.event === "ready") runs.add(row.run);
        if (row.event === "players_positive") {
          played.add(row.run);
          if (valid(row.service)) active.add(row.service);
        }
      }
      if (valid(row.order)) {
        if (row.event === "paid") paid.add(row.order);
        if (row.event === "credited") credited.add(row.order);
        if (
          row.event === "entitled" && row.kind === "dedicated_starter_pack" &&
          valid(row.service)
        ) links.set(row.order, row.service);
      }
    } catch { /* ignore unrelated logs */ }
  }
  return {
    totals,
    readyWithPlayers: [...runs].filter((x) => played.has(x)).length,
    paidAndCredited: [...paid].filter((x) => credited.has(x)).length,
    paidStarterWithPlayers:
      [...links].filter(([o, s]) =>
        paid.has(o) && credited.has(o) && active.has(s)
      ).length,
  };
}
if (import.meta.main) {
  console.log(
    JSON.stringify(
      summarize((await new Response(Deno.stdin.readable).text()).split("\n")),
    ),
  );
}
