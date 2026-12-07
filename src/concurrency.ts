/**
 * Running several IBM i round trips at once, with a limit. No VS Code
 * dependencies, so it can be tested on its own.
 */

export const DEFAULT_PARALLEL_TRANSFERS = 3;
export const MIN_PARALLEL_TRANSFERS = 1;
export const MAX_PARALLEL_TRANSFERS = 10;

/**
 * The parallelTransfers setting as a usable number: whole, 1–10, default 3.
 * settings.json isn't validated at runtime, so anything else is corrected here.
 */
export function clampParallelTransfers(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    return DEFAULT_PARALLEL_TRANSFERS;
  }
  return Math.min(MAX_PARALLEL_TRANSFERS, Math.max(MIN_PARALLEL_TRANSFERS, Math.floor(n)));
}

export type ItemResult<R> =
  | { status: "fulfilled"; value: R }
  | { status: "rejected"; reason: unknown }
  /** Not started because the run was cancelled. */
  | { status: "skipped" };

export interface MapWithLimitOptions {
  /** Checked before each item starts; once true, the remaining items are skipped. Items under way finish. */
  isCancelled?: () => boolean;
  /** Called as each item starts. */
  onStart?: (index: number) => void;
  /** Called as each item finishes or is skipped, in completion order. */
  onSettled?: (index: number, result: ItemResult<unknown>) => void;
}

/**
 * Runs fn over items with at most `limit` running at once, starting them in
 * order. Like Promise.allSettled with a limit: results are in the items'
 * order, and one failure never stops the others.
 */
export async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options: MapWithLimitOptions = {}
): Promise<ItemResult<R>[]> {
  const results: ItemResult<R>[] = new Array(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      let result: ItemResult<R>;
      if (options.isCancelled?.()) {
        result = { status: "skipped" };
      } else {
        options.onStart?.(index);
        try {
          result = { status: "fulfilled", value: await fn(items[index], index) };
        } catch (reason) {
          result = { status: "rejected", reason };
        }
      }
      results[index] = result;
      options.onSettled?.(index, result);
    }
  };

  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
