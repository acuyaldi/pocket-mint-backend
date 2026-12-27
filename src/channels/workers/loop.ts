/** In-process wakeups are a latency hint; the durable queue is still polled. */
export function createWorkerWakeSignal() {
  const events = new EventTarget();
  let generation = 0;
  return {
    get generation() { return generation; },
    wake() {
      generation++;
      events.dispatchEvent(new Event('wake'));
    },
    subscribe(listener: () => void) {
      events.addEventListener('wake', listener);
      return () => events.removeEventListener('wake', listener);
    },
  };
}

export interface LoopOptions {
  readonly signal: AbortSignal;
  readonly pollIntervalMs: number;
  readonly wakeSignal?: ReturnType<typeof createWorkerWakeSignal>;
  /** Runs one poll tick; returns the number of items processed (0 triggers the sleep). */
  readonly poll: () => Promise<number>;
  readonly onError?: (error: unknown) => void;
}

function sleep(opts: LoopOptions, observed: number | undefined): Promise<void> {
  const { signal, wakeSignal, pollIntervalMs } = opts;
  if (signal.aborted || wakeSignal?.generation !== observed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, pollIntervalMs);
    const unsubscribe = wakeSignal?.subscribe(finish);
    signal.addEventListener('abort', finish, { once: true });

    function finish() {
      clearTimeout(timer);
      unsubscribe?.();
      signal.removeEventListener('abort', finish);
      resolve();
    }
  });
}

/**
 * Controlled async loop: wait → claim/process → repeat, stopping on abort.
 * Deliberately not `setInterval` — a slow poll never overlaps the next one.
 */
export async function runWorkerLoop(opts: LoopOptions): Promise<void> {
  while (!opts.signal.aborted) {
    const observed = opts.wakeSignal?.generation;
    let processed = 0;
    try {
      processed = await opts.poll();
    } catch (error) {
      opts.onError?.(error);
    }
    if (opts.signal.aborted) return;
    if (processed === 0) {
      await sleep(opts, observed);
    }
  }
}
