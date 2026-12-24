import { summarize } from "./lodge-summary.ts";

Deno.test("Plus: activation is not paid; retries and unrelated credits do not inflate joins", () => {
  const row = (event: string, id: string, order: string, kind = "plus_pass") =>
    JSON.stringify({
      schema: "lodge.v1",
      event,
      id: id.repeat(32),
      order: order.repeat(32),
      kind,
    });
  const checkout = row("checkout", "1", "a");
  const paid = row("paid", "2", "a");
  const rows = [
    checkout,
    checkout,
    paid,
    paid,
    row("checkout", "3", "b", "plus_subscription"),
    row("entitled", "4", "b", "plus_subscription"),
    row("credited", "5", "c"),
  ];
  const { totals, paidAndCredited } = summarize(rows);
  if (
    totals.checkout !== 2 || totals.paid !== 1 || totals.entitled !== 1 ||
    paidAndCredited !== 0
  ) throw Error("incorrect funnel");
  if (summarize([row("credited", "6", "a"), ...rows]).paidAndCredited !== 1) {
    throw Error("missing order join");
  }
});
