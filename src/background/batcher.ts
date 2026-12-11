/**
 * Coalesces bursts of tab events (page loads fire onUpdated many times per tab) into a
 * single async flush. Service workers have no requestAnimationFrame, so a short timer is
 * used. Flushes never overlap: events arriving mid-flush schedule exactly one follow-up.
 */
export function createBatcher(flush: () => Promise<void>, delayMs = 16) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let waiters: (() => void)[] = [];

  const run = async () => {
    timer = null;
    if (running) {
      again = true;
      return;
    }
    running = true;
    const done = waiters;
    waiters = [];
    try {
      await flush();
    } catch (err) {
      console.error('[vc] flush failed', err);
    } finally {
      running = false;
      if (again) {
        again = false;
        schedule();
      }
      for (const resolve of done) resolve();
    }
  };

  function schedule(): void {
    if (timer === null) timer = setTimeout(run, delayMs);
  }

  /**
   * Resolves when the next flush to start has finished, or at once when none is scheduled.
   * One flush at most, so steady event traffic can't hold a caller indefinitely.
   */
  function flushed(): Promise<void> {
    if (timer === null) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  }

  return { schedule, flushed };
}
