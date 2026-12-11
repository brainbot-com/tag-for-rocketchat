/**
 * State that lives for as long as the app process does (Apps-Engine runs one process
 * per app). Everything that must survive a restart is persisted through the Store.
 */

const chains: { [key: string]: Promise<unknown> } = {};

/** Run fn after every earlier fn with the same key has finished (not reentrant). */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains[key] || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains[key] = tail;
  tail.then(() => {
    if (chains[key] === tail) delete chains[key];
  });
  return run;
}

export const shared = {
  /** The pump loop is running in this process (with its deadline). */
  pumpLoopUntil: 0,
  /** Poll pacing per session: next poll time and when the session became active. */
  pollTimes: {} as { [sessionId: string]: { next: number; since: number } },
  /** Last typing refresh per room. */
  typingAt: {} as { [roomId: string]: number },
  /** Last "you can't use Claude" notice per username. */
  deniedNotified: {} as { [username: string]: number },
};

/** Forget all process state (tests). */
export function resetShared(): void {
  shared.pumpLoopUntil = 0;
  shared.pollTimes = {};
  shared.typingAt = {};
  shared.deniedNotified = {};
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
