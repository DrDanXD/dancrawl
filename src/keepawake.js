// Free hosts put a web service to sleep when nobody visits it for a while (Render: 15 minutes),
// and waking it up takes about a minute. A visit to our own public address every few minutes
// keeps the service awake. It is off unless the owner turns it on with DANCRAWL_KEEP_AWAKE.

const ON = /^(1|true|yes|on)$/i;
const OFF = /^(|0|false|no|off)$/i;

/**
 * The address to visit, or null when staying awake was not asked for or no address is known.
 *   DANCRAWL_KEEP_AWAKE=true                     use the address the host reports (Render sets RENDER_EXTERNAL_URL)
 *   DANCRAWL_KEEP_AWAKE=https://my-app.example   use this address
 */
export function keepAwakeTarget(env = process.env) {
  const wish = (env.DANCRAWL_KEEP_AWAKE || '').trim();
  if (OFF.test(wish)) return null;
  const base = ON.test(wish) ? env.RENDER_EXTERNAL_URL : wish;
  try {
    const url = new URL('/health', base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** True when the owner asked to stay awake but no public address is known to visit. */
export const keepAwakeUnmet = (env = process.env) => !OFF.test((env.DANCRAWL_KEEP_AWAKE || '').trim()) && !keepAwakeTarget(env);

/**
 * Visit our own /health on a timer.
 *
 * @param {object} [options]
 * @param {string|null} [options.url]  Default: from DANCRAWL_KEEP_AWAKE.
 * @param {number} [options.everyMs]   Default ten minutes, inside the fifteen that Render allows.
 * @returns {{url: string, stop: () => void} | null}  null when it is off.
 */
export function keepAwake({ url = keepAwakeTarget(), everyMs = 10 * 60_000 } = {}) {
  if (!url) return null;
  const visit = async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      await response.body?.cancel();
    } catch {
      // one missed visit does not matter; the next one is minutes away
    }
  };
  const timer = setInterval(visit, everyMs);
  timer.unref();
  return { url, stop: () => clearInterval(timer) };
}
