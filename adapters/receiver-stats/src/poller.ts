// Reads a receiver's stats over HTTP and hands the responses to its adapter.
import type { Failure } from "./codes.js";
import type { Fetched, Instant, PollResult, ReceiverAdapter } from "./receivers/types.js";

export interface PollOptions {
  /** Base URL: scheme, host and port (any path is ignored; adapters supply their own). */
  base: URL;
  /** Per-request timeout, ms. */
  timeoutMs: number;
  /** Sent with every request, e.g. SLS's `Authorization: <api key>`. */
  headers?: Record<string, string>;
  /** Largest body accepted, bytes. */
  maxBytes?: number;
}

class TooLarge extends Error {}

function classify(error: unknown): Failure {
  const name = (error as { name?: string })?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  if (error instanceof TooLarge) return "bad_payload";
  return "refused";
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > maxBytes) throw new TooLarge();
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function fetchOne(url: URL, options: PollOptions): Promise<Fetched> {
  const response = await fetch(url, {
    headers: { accept: "application/json, application/xml, text/xml;q=0.9, */*;q=0.1", ...options.headers },
    signal: AbortSignal.timeout(options.timeoutMs),
    redirect: "error",
  });
  return { status: response.status, text: await readCapped(response, options.maxBytes ?? 4 * 1024 * 1024) };
}

/** One poll: request every path the adapter wants, then parse. Never throws. */
export async function poll(adapter: ReceiverAdapter, options: PollOptions, at: Instant): Promise<PollResult> {
  const paths = adapter.paths();
  const settled = await Promise.allSettled(paths.map((path) => fetchOne(new URL(path, options.base), options)));
  const responses = new Map<string, Fetched>();
  for (const [index, outcome] of settled.entries()) {
    if (outcome.status === "fulfilled") {
      responses.set(paths[index]!, outcome.value);
    } else if (index === 0) {
      // The main stats request failed: the whole poll failed.
      return { ok: false, failure: classify(outcome.reason) };
    }
  }
  try {
    return adapter.parse(responses, at);
  } catch {
    return { ok: false, failure: "bad_payload" };
  }
}
