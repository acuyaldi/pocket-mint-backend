"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createWorkerWakeSignal = createWorkerWakeSignal;
exports.runWorkerLoop = runWorkerLoop;
/** In-process wakeups are a latency hint; the durable queue is still polled. */
function createWorkerWakeSignal() {
    const events = new EventTarget();
    let generation = 0;
    return {
        get generation() { return generation; },
        wake() {
            generation++;
            events.dispatchEvent(new Event('wake'));
        },
        subscribe(listener) {
            events.addEventListener('wake', listener);
            return () => events.removeEventListener('wake', listener);
        },
    };
}
function sleep(opts, observed) {
    const { signal, wakeSignal, pollIntervalMs } = opts;
    if (signal.aborted || wakeSignal?.generation !== observed)
        return Promise.resolve();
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
async function runWorkerLoop(opts) {
    while (!opts.signal.aborted) {
        const observed = opts.wakeSignal?.generation;
        let processed = 0;
        try {
            processed = await opts.poll();
        }
        catch (error) {
            opts.onError?.(error);
        }
        if (opts.signal.aborted)
            return;
        if (processed === 0) {
            await sleep(opts, observed);
        }
    }
}
//# sourceMappingURL=loop.js.map