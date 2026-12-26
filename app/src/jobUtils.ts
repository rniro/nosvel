export function createSerialQueue() {
  let tail: Promise<void> = Promise.resolve();
  const active = new Set<string>();
  const push = (task: () => Promise<void>, onError?: (err: unknown) => void): void => {
    tail = tail.then(task, task);
    if (onError) tail = tail.catch(onError);
  };
  return {
    push,
    schedule(id: string, task: () => Promise<void>, onError: (err: unknown) => void): void {
      if (active.has(id)) return;
      active.add(id);
      push(task, onError);
      void tail.finally(() => { active.delete(id); });
    },
    idle: (): Promise<void> => tail,
  };
}
