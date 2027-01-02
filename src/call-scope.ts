import { AsyncLocalStorage } from 'node:async_hooks';

const ignore = (): void => {};

/**
 * One client request and the work it started. The signal tells that work to stop;
 * `drained` tells when it really has, which can be later than the reply, the
 * disconnect or the timeout.
 */
export class CallScope {
  private readonly controller = new AbortController();
  private readonly operations = new Set<Promise<void>>();

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  cancel(reason: string): void {
    if (!this.signal.aborted) this.controller.abort(new Error(reason));
  }

  /** Cancel together with another signal; returns the unlink function. */
  follow(signal: AbortSignal): () => void {
    const cancel = (): void => this.cancel('Request cancelled');
    if (signal.aborted) cancel();
    signal.addEventListener('abort', cancel, { once: true });
    return () => signal.removeEventListener('abort', cancel);
  }

  track<T>(operation: Promise<T>): Promise<T> {
    const settled: Promise<void> = operation.then(ignore, ignore).then(() => { this.operations.delete(settled); });
    this.operations.add(settled);
    return operation;
  }

  async drained(): Promise<void> {
    while (this.operations.size > 0) await Promise.all(this.operations);
  }
}

const storage = new AsyncLocalStorage<CallScope>();

export function runInCall<T>(call: CallScope, fn: () => T): T {
  return storage.run(call, fn);
}

export function currentCall(): CallScope | undefined {
  return storage.getStore();
}
