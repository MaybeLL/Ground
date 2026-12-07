/**
 * Per-key FIFO async mutex shared by `SandboxRuntimeV2` adapters.
 *
 * Guarantees:
 * - Operations sharing a key execute strictly one at a time in submission order.
 * - A rejected critical section never blocks or poisons subsequent waiters.
 * - Completed keys are evicted from the map so long-lived runtimes never leak memory.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this.tails.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }

  /** Exposed for diagnostics and tests to assert zero lock-map leaks. */
  get activeKeys(): number {
    return this.tails.size;
  }
}
