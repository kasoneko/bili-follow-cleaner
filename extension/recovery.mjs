// Back off progressively when a request keeps failing at the same scan checkpoint.
export const scanBackoff = [60_000, 180_000, 600_000];

export function parseRetryAfter(header, now = Date.now()) {
  if (typeof header !== "string" || !header.trim()) return null;
  const value = header.trim();
  const isDelay = /^\d+$/.test(value);
  if (!isDelay && !/^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat).*\d{2}:\d{2}:\d{2}/i.test(value)) return null;
  const timestamp = isDelay
    ? now + Number(value) * 1000
    : Date.parse(value);
  return Number.isSafeInteger(timestamp) && timestamp <= 8.64e15
    ? Math.max(now, timestamp)
    : null;
}

export async function waitUntil(timestamp, signal) {
  while (true) {
    signal?.throwIfAborted();
    const remaining = timestamp - Date.now();
    if (!(remaining > 0)) return;
    await new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", stop);
        resolve();
      }, Math.min(remaining, 2_147_483_647));
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}
