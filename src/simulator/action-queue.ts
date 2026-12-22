/** Runs work one piece at a time, in order. Two tools driving the mouse at once would mix their input. */
export class ActionQueue {
  private last: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => {});
    return result;
  }
}
