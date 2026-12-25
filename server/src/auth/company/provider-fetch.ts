import type { CustomFetch } from "openid-client";

const MAX_BYTES = 256 * 1024;

/** Only the registered metadata request, then the two checked URLs from
 * that document. No redirects, cookies, retries or unbounded JSON reads. */
export function providerFetch(
  allowed: ReadonlyMap<string, "GET" | "POST">,
  request: CustomFetch,
  timeoutMs: number,
): CustomFetch {
  return async (url, options) => {
    if (allowed.get(url) !== options.method) throw new Error("Unexpected identity endpoint");
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let stop: () => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(new Error("Identity request expired"));
      signal.addEventListener("abort", stop, { once: true });
    });

    async function send(): Promise<Response> {
      signal.throwIfAborted();
      const response = await request(url, { ...options, signal, redirect: "manual" });
      const size = Number(response.headers.get("content-length") ?? "0");
      if (signal.aborted || response.status !== 200 || response.redirected ||
          !Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new Error("Identity response unavailable");
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_BYTES) {
            cancel();
            throw new Error("Identity response too large");
          }
          if (value.byteLength) chunks.push(value);
        }
        signal.throwIfAborted();
        return new Response(Buffer.concat(chunks, total), {
          headers: { "Content-Type": response.headers.get("content-type") ?? "" },
        });
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    }

    try {
      return await Promise.race([send(), stopped]);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop!);
    }
  };
}
