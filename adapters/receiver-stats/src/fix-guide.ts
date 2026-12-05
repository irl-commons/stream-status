// Where the mod view's "fix guide" button points, per finding code.
//
// The defaults are sections of howtoirl.org whose ids were checked against
// the live pages on 2026-12-05 (see README). Pages change, so the map is
// configurable: --fix-guide FILE merges a JSON object of the same shape, and
// --fix-base replaces the https://howtoirl.org origin (for a mirror or a
// translation).
import { readFileSync } from "node:fs";

export interface FixGuide {
  /** Used for codes without their own entry. */
  default: string;
  /** Code -> URL. */
  codes: Record<string, string>;
}

export const HOWTOIRL = "https://howtoirl.org";

export const DEFAULT_FIX_GUIDE: FixGuide = {
  default: `${HOWTOIRL}/fix`,
  codes: {
    "x_statuslamp.transport.low_bitrate": `${HOWTOIRL}/something-wrong#lower-bitrate`,
    "x_statuslamp.transport.packet_loss": `${HOWTOIRL}/something-wrong#time-to-recover`,
    "x_statuslamp.transport.high_rtt": `${HOWTOIRL}/protocols#latency`,
    "x_statuslamp.stream.feed_stopped": `${HOWTOIRL}/something-wrong#drops`,
    "x_statuslamp.relay.stats_stale": `${HOWTOIRL}/something-wrong#where-to-look`,
    "capture.signal_lost": `${HOWTOIRL}/fix/picture-frozen`,
    "audio.silent": `${HOWTOIRL}/fix/no-sound-or-alerts`,
    "link.idle_connected": `${HOWTOIRL}/fix/second-link-idle`,
    "stream.standby": `${HOWTOIRL}/something-wrong#show-something`,
  },
};

function checkUrl(value: unknown, where: string): string {
  if (typeof value !== "string") throw new Error(`${where}: not a string`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${where}: not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${where}: only http(s) links are allowed`);
  return url.href;
}

/** Merge overrides into the defaults, and optionally move every default link to another origin. */
export function makeFixGuide(overrides?: unknown, base?: string): FixGuide {
  const guide: FixGuide = { default: DEFAULT_FIX_GUIDE.default, codes: { ...DEFAULT_FIX_GUIDE.codes } };
  if (base !== undefined) {
    const origin = checkUrl(base, "--fix-base").replace(/\/+$/, "");
    const move = (url: string) => (url.startsWith(HOWTOIRL) ? origin + url.slice(HOWTOIRL.length) : url);
    guide.default = move(guide.default);
    for (const code of Object.keys(guide.codes)) guide.codes[code] = move(guide.codes[code]!);
  }
  if (overrides !== undefined) {
    if (typeof overrides !== "object" || overrides === null) throw new Error("fix guide: expected a JSON object");
    const o = overrides as { default?: unknown; codes?: unknown };
    if (o.default !== undefined) guide.default = checkUrl(o.default, "fix guide default");
    if (o.codes !== undefined) {
      if (typeof o.codes !== "object" || o.codes === null) throw new Error("fix guide codes: expected an object");
      for (const [code, url] of Object.entries(o.codes)) guide.codes[code] = checkUrl(url, `fix guide ${code}`);
    }
  }
  return guide;
}

export function loadFixGuide(file: string | undefined, base: string | undefined): FixGuide {
  return makeFixGuide(file === undefined ? undefined : JSON.parse(readFileSync(file, "utf8")), base);
}
