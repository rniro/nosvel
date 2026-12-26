export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  const active = new Set<string>();

  const push = (task: () => Promise<unknown>, onError?: (err: unknown) => void): void => {
    tail = tail.then(task, task).catch((err) => {
      onError?.(err);
    });
  };

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const next = tail.then(task, task);
      tail = next.catch(() => {});
      return next;
    },
    push,
    schedule(id: string, task: () => Promise<void>, onError: (err: unknown) => void): void {
      if (active.has(id)) return;
      active.add(id);
      push(async () => {
        try {
          await task();
        } finally {
          active.delete(id);
        }
      }, onError);
    },
    idle(): Promise<void> {
      return tail.then(() => {});
    },
  };
}
