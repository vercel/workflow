/**
 * Serializes builds and keeps at most one build waiting behind the running
 * one. A build that has not started yet sees every change made before it
 * starts, so requests made while one is waiting join it: it runs the most
 * recent task, and every joined caller resolves when it finishes.
 */
export function createBuildQueue() {
  let queue = Promise.resolve();
  let waiting: Promise<void> | undefined;
  let latestTask: () => Promise<void>;

  return (task: () => Promise<void>): Promise<void> => {
    latestTask = task;
    if (!waiting) {
      waiting = queue
        .then(() => {
          waiting = undefined;
          return latestTask();
        })
        .catch((err) => {
          console.error(err);
        });
      queue = waiting;
    }
    return waiting;
  };
}
