/**
 * Sleep for a bounded idle interval that a stop request can cut short. The timer
 * is always cleared, so an aborted sleep leaves nothing pending on the loop.
 *
 * Shared by the daemon cadence and the upstream poll wait. It has no further
 * dependency, so the consumer can import it without depending on the daemon.
 */
export function sleepUntil(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise<void>((settle) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      settle();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}
