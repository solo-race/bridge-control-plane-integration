// Each operation family gets an independent queue per repository and run.
export function createRunLock() {
  const locks = new Map<string, Promise<void>>();
  return async function withRunLock<T>(root: string, runId: string, operation: () => Promise<T>): Promise<T> {
    const key = `${root}\0${runId}`;
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    locks.set(key, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(key) === queued) locks.delete(key);
    }
  };
}
