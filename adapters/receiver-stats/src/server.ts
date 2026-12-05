// The local bridge: publishes the synthesizer's snapshots over plain HTTP and
// Server-Sent Events, and serves the lamp and mod pages.
//
//   GET /status.json   the latest snapshot (also works with `stream-status inspect`)
//   GET /events        SSE: config, backlog, samples, then a snapshot and a sample per poll
//   GET /lamp.html     OBS dock / browser source
//   GET /mod.html      mod view
//   GET /config.json   receiver, thresholds and fix-guide links for the pages
//   GET /backlog.json  recent snapshots whose content changed (for a timeline)
//   GET /samples.json  recent bitrate / RTT points (sparkline)
//   GET /healthz       counters
//
// Read-only: GET and HEAD only. Binds to 127.0.0.1 by default and then only
// answers Host headers naming the loopback, so a web page can't read it
// through DNS rebinding.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { validate } from "@irl-commons/stream-status";
import type { Snapshot } from "@irl-commons/stream-status";
import type { FixGuide } from "./fix-guide.js";
import type { SamplePoint, Thresholds } from "./synth.js";
import { RECEIVER_FIELD } from "./codes.js";
import type { ReceiverKind } from "./codes.js";

export interface BridgeConfig {
  receiver: ReceiverKind;
  receiver_name: string;
  mode: "live" | "replay";
  interval_ms: number;
  thresholds: Thresholds;
  fix_guide: FixGuide;
}

export interface BridgeOptions {
  host?: string;
  port?: number;
  config: BridgeConfig;
  /** The built pages, each with the Content-Security-Policy from its own meta tag. */
  pages: { lamp: Page; mod: Page };
  /** An origin allowed to read the JSON and the event stream from another page (CORS). Off by default. */
  allowOrigin?: string;
  /** How many changed snapshots to keep for the timeline backlog. */
  backlogMax?: number;
  /** How long the backlog reaches back, ms. */
  backlogMs?: number;
  samplesMax?: number;
  maxClients?: number;
  log?: (line: string) => void;
}

export interface Page {
  html: string;
  csp: string;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const INDEX_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function contentKey(snapshot: Snapshot): string {
  // What a timeline cares about: everything but the counters and times that change on every poll.
  return JSON.stringify({
    live: snapshot.live,
    findings: snapshot.findings.map((f) => [f.code, f.subject.kind, f.subject.id, f.status, f.severity, f.since]),
    checked: snapshot.checked.map((c) => [c.subject.kind, c.subject.id, c.state]),
    boot: snapshot.source.boot,
  });
}

export class Bridge {
  private readonly options: BridgeOptions;
  private readonly server: Server;
  private readonly clients = new Set<ServerResponse>();
  private latest: Snapshot | undefined;
  private lastKey = "";
  private backlog: Array<{ at: number; snapshot: Snapshot }> = [];
  private samples: SamplePoint[] = [];
  private published = 0;
  private suppressed = 0;
  private keepalive: NodeJS.Timeout | undefined;
  private boundHost = "127.0.0.1";

  constructor(options: BridgeOptions) {
    this.options = options;
    this.server = createServer((req, res) => this.handle(req, res));
    this.server.keepAliveTimeout = 5000;
  }

  get counters() {
    return { published: this.published, suppressed: this.suppressed, clients: this.clients.size };
  }

  async listen(): Promise<number> {
    this.boundHost = this.options.host ?? "127.0.0.1";
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port ?? 8787, this.boundHost, () => resolve());
    });
    this.keepalive = setInterval(() => this.broadcastRaw(": keepalive\n\n"), 15000);
    this.keepalive.unref();
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    if (this.keepalive) clearInterval(this.keepalive);
    for (const client of this.clients) client.end();
    this.clients.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections?.();
  }

  /**
   * Publish one snapshot. It is checked with the repository's validator first;
   * an invalid one is never sent. A minimal "unknown" snapshot goes out
   * instead, so readers say unknown rather than keep an old picture.
   */
  publish(snapshot: Snapshot, point?: SamplePoint): Snapshot {
    const errors = validate(snapshot);
    let out = snapshot;
    if (errors.length) {
      this.suppressed += 1;
      this.options.log?.(`refused to publish an invalid snapshot (seq ${snapshot.source?.seq}): ${errors.join("; ")}`);
      out = {
        format: "stream-status",
        v: 0,
        source: { ...snapshot.source },
        generated: snapshot.generated,
        valid_for_ms: snapshot.valid_for_ms,
        live: { state: "unknown", since: null },
        findings: [],
        checked: [],
      };
      (out as Record<string, unknown>)[RECEIVER_FIELD] = this.options.config.receiver;
      if (validate(out).length) return snapshot; // nothing safe to say; publish nothing
    }
    this.latest = out;
    this.published += 1;
    const key = contentKey(out);
    const now = Date.now();
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.backlog.push({ at: now, snapshot: out });
      const max = this.options.backlogMax ?? 300;
      const reach = this.options.backlogMs ?? 15 * 60_000;
      this.backlog = this.backlog.filter((item) => now - item.at <= reach).slice(-max);
    }
    this.broadcast("snapshot", out);
    if (point) {
      this.samples.push(point);
      const max = this.options.samplesMax ?? 150;
      if (this.samples.length > max) this.samples = this.samples.slice(-max);
      this.broadcast("sample", point);
    }
    return out;
  }

  private broadcast(event: string, data: unknown): void {
    this.broadcastRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private broadcastRaw(text: string): void {
    for (const client of this.clients) client.write(text);
  }

  private hostAllowed(req: IncomingMessage): boolean {
    if (!LOOPBACK.has(this.boundHost)) return true;
    const host = (req.headers.host ?? "").toLowerCase();
    const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0] ?? "";
    return LOOPBACK.has(name);
  }

  private headers(res: ServerResponse, type: string, cors: boolean): void {
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (cors && this.options.allowOrigin) {
      res.setHeader("Access-Control-Allow-Origin", this.options.allowOrigin);
      res.setHeader("Vary", "Origin");
    }
  }

  private send(req: IncomingMessage, res: ServerResponse, status: number, type: string, body: string, cors = true): void {
    this.headers(res, type, cors);
    res.statusCode = status;
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.end(req.method === "HEAD" ? undefined : body);
  }

  private json(req: IncomingMessage, res: ServerResponse, status: number, value: unknown): void {
    this.send(req, res, status, "application/json; charset=utf-8", JSON.stringify(value, null, 2) + "\n");
  }

  private page(req: IncomingMessage, res: ServerResponse, { html, csp }: Page): void {
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    this.send(req, res, 200, "text/html; charset=utf-8", html, false);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (!this.hostAllowed(req)) {
      this.send(req, res, 421, "text/plain; charset=utf-8", "Misdirected request: use http://127.0.0.1\n", false);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      this.send(req, res, 405, "text/plain; charset=utf-8", "Read-only: GET and HEAD only\n", false);
      return;
    }
    const path = new URL(req.url ?? "/", "http://bridge").pathname;
    switch (path) {
      case "/":
        this.page(req, res, { html: indexPage(this.options.config), csp: INDEX_CSP });
        return;
      case "/lamp.html":
        this.page(req, res, this.options.pages.lamp);
        return;
      case "/mod.html":
        this.page(req, res, this.options.pages.mod);
        return;
      case "/status.json":
        if (this.latest) this.json(req, res, 200, this.latest);
        else this.json(req, res, 503, { error: "no snapshot yet" });
        return;
      case "/config.json":
        this.json(req, res, 200, this.options.config);
        return;
      case "/backlog.json":
        this.json(req, res, 200, this.backlog.map((item) => item.snapshot));
        return;
      case "/samples.json":
        this.json(req, res, 200, this.samples);
        return;
      case "/healthz":
        this.json(req, res, 200, { ok: true, ...this.counters, has_snapshot: this.latest !== undefined });
        return;
      case "/events":
        this.events(req, res);
        return;
      default:
        this.send(req, res, 404, "text/plain; charset=utf-8", "Not found\n", false);
    }
  }

  private events(req: IncomingMessage, res: ServerResponse): void {
    if (this.clients.size >= (this.options.maxClients ?? 32)) {
      this.send(req, res, 503, "text/plain; charset=utf-8", "Too many listeners\n");
      return;
    }
    this.headers(res, "text/event-stream; charset=utf-8", true);
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.statusCode = 200;
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.flushHeaders();
    res.write("retry: 3000\n\n");
    res.write(`event: config\ndata: ${JSON.stringify(this.options.config)}\n\n`);
    res.write(`event: backlog\ndata: ${JSON.stringify(this.backlog.map((item) => item.snapshot))}\n\n`);
    res.write(`event: samples\ndata: ${JSON.stringify(this.samples)}\n\n`);
    if (this.latest) res.write(`event: snapshot\ndata: ${JSON.stringify(this.latest)}\n\n`);
    this.clients.add(res);
    req.on("close", () => this.clients.delete(res));
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function indexPage(config: BridgeConfig): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Status Lamp bridge</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;background:#fff;color:#1a1a1a}
@media (prefers-color-scheme:dark){body{background:#15171a;color:#e8e8e8}a{color:#8cc8ff}}code{font-size:.9em}</style></head>
<body><h1>Status Lamp bridge</h1><p>Reading ${escapeHtml(config.receiver_name)} (${config.mode === "replay" ? "replay" : "live"}).</p>
<ul><li><a href="/lamp.html">Lamp</a>: OBS dock or browser source</li><li><a href="/mod.html">Mod view</a></li>
<li><a href="/status.json">status.json</a>: the latest stream-status snapshot</li><li><a href="/events">events</a>: Server-Sent Events</li></ul></body></html>
`;
}
