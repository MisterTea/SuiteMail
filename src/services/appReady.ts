/**
 * Resolves once App has finished its startup (database open, accounts loaded, router mounted).
 * Work triggered before that, such as a notification tap that cold-launched the app, waits here
 * instead of acting on an empty account list or a router that has not mounted yet.
 */
let ready = false;
let markReady: () => void = () => {};
const readyPromise = new Promise<void>((resolve) => {
  markReady = resolve;
});

export function markAppReady(): void {
  ready = true;
  markReady();
}

export function isAppReady(): boolean {
  return ready;
}

/** Wait for startup, giving up after `timeoutMs` so a failed startup can't strand a caller. */
export function whenAppReady(timeoutMs = 20_000): Promise<void> {
  if (ready) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void readyPromise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
