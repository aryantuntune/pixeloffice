// Dynamic imports cannot be aborted. Only the winner can install a route or
// start the office. A stalled request must leave a path back to Reload.
export function loadEntry<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Entry load timed out")), 60_000);
  });
  return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
}

/** Some WebKit builds retain failed module loads even across a page reload.
 * On explicit retry, revalidate just the affected static URLs with a bodyless
 * request. Never send account data, replay an API call or wait on this for long.
 * A zero-byte entry can also be a cached response in older browsers. */
export async function prepareReload(): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 1_500);
  try {
    // Interrupted module preloads may have no timing record at all.
    const links = document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]');
    const candidates = new Set(Array.from(links, link => link.href));
    const resources = performance.getEntriesByType?.("resource") as PerformanceResourceTiming[] | undefined;
    for (const { name, responseStatus, decodedBodySize } of resources ?? []) {
      if (responseStatus ? responseStatus < 400 : decodedBodySize > 0) candidates.delete(name);
      else candidates.add(name);
    }
    const files = new Set<string>();
    for (const name of candidates) {
      if (!name.startsWith(location.origin)) continue;
      const file = name.slice(location.origin.length);
      if (/^\/assets\/[\w.-]+\.js$/.test(file)) files.add(file);
    }
    await Promise.allSettled([...files].map(file => fetch(file, {
      method: "HEAD", cache: "reload", credentials: "omit", referrerPolicy: "no-referrer",
      redirect: "error", signal: abort.signal,
    })));
  } catch {
    // Resource timings may be unavailable. Reload still works independently.
  } finally {
    clearTimeout(timer);
  }
}
