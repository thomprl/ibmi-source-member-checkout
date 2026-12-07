// Unit tests for the parallel-transfer helper. Run with: npm test
const path = require("path");
const { mapWithLimit, clampParallelTransfers } = require(path.join(__dirname, "..", "out", "concurrency.js"));

let failed = 0;
function check(name, cond, extra) {
  if (!cond) { failed++; console.log("FAIL", name, extra !== undefined ? JSON.stringify(extra) : ""); }
  else console.log("ok  ", name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // Never more than the limit at once, results in input order
  let running = 0, peak = 0;
  const items = Array.from({ length: 20 }, (_, i) => i);
  const res = await mapWithLimit(items, 3, async (n) => {
    running++; peak = Math.max(peak, running);
    await sleep(5 + (n % 4) * 3);
    running--;
    return n * 2;
  });
  check("limit respected", peak === 3, peak);
  check("results in order", res.every((r, i) => r.status === "fulfilled" && r.value === i * 2));

  // Limit 1 = one at a time, in order
  const order = [];
  await mapWithLimit([1, 2, 3, 4], 1, async (n) => { order.push(n); await sleep(1); });
  check("limit 1 is sequential", order.join() === "1,2,3,4", order);

  // One failure doesn't stop the others
  const mixed = await mapWithLimit([1, 2, 3], 2, async (n) => { if (n === 2) throw new Error("boom"); return n; });
  check("failure isolated", mixed[0].status === "fulfilled" && mixed[1].status === "rejected" && mixed[2].status === "fulfilled");

  // Cancel: nothing new starts, in-flight finish
  let cancel = false, started = 0;
  const settled = [];
  const c = await mapWithLimit(Array.from({ length: 10 }, (_, i) => i), 2, async (n) => {
    started++;
    if (n === 1) cancel = true;
    await sleep(5);
    return n;
  }, { isCancelled: () => cancel, onSettled: (i, r) => settled.push(r.status) });
  check("cancel stops new work", started === 2 && c.filter((r) => r.status === "skipped").length === 8, { started });
  check("onSettled called for every item", settled.length === 10);

  // Empty input, limit larger than items
  check("empty input", (await mapWithLimit([], 3, async () => 1)).length === 0);
  check("limit > items", (await mapWithLimit([1], 10, async (n) => n))[0].value === 1);

  // Setting clamp
  check("clamp default", clampParallelTransfers(undefined) === 3);
  check("clamp low", clampParallelTransfers(0) === 1 && clampParallelTransfers(-5) === 1);
  check("clamp high", clampParallelTransfers(50) === 10);
  check("clamp fraction", clampParallelTransfers(4.7) === 4);
  check("clamp string", clampParallelTransfers("5") === 5 && clampParallelTransfers("abc") === 3);

  console.log(failed ? `${failed} FAILED` : "ALL PASSED");
  process.exit(failed ? 1 : 0);
})();
