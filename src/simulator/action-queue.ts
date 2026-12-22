/** Why work must end early, if it must. Long work asks this between its steps. */
export type Stopped = () => string | undefined;

/** Runs work one piece at a time, in order. Two tools driving the mouse at once would mix their input. */
export class ActionQueue {
  private last: Promise<unknown> = Promise.resolve();
  private current?: { reason?: string };

  run<T>(work: (stopped: Stopped) => Promise<T>): Promise<T> {
    const result = this.last.then(async () => {
      const mine: { reason?: string } = this.current = {};
      try {
        return await work(() => mine.reason);
      } finally {
        this.current = undefined;
      }
    });
    this.last = result.catch(() => {});
    return result;
  }

  /** Asks the work in progress to end. What waits behind it still runs. */
  interrupt(reason: string): void {
    if (this.current) this.current.reason ??= reason;
  }
}
