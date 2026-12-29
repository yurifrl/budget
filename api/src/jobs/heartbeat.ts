const HEARTBEAT_EVERY_MS = 10_000;

/**
 * Runs `fn` while heartbeating on a timer, for work that is silent for longer than its activity's heartbeat timeout: an
 * upstream pull, a wait for a lock, a long statement. The timer is always cleared, on success and on error.
 */
export async function withHeartbeat<T>(fn: () => Promise<T>, heartbeat: () => void, everyMs: number = HEARTBEAT_EVERY_MS): Promise<T> {
  const timer = setInterval(heartbeat, everyMs);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}
