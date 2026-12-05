// A loopback stand-in for a receiver's stats endpoint, played from a scenario
// fixture: real HTTP, real status codes, requests that hang until the client
// gives up, and connections reset mid-request. For demos and for testing the
// bridge's polling without a receiver binary.
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Scenario, ScenarioStep } from "./scenario.js";
import { responseText } from "./scenario.js";

const PRIMARY: Record<Scenario["receiver"], string> = {
  sls: "/stats",
  mediamtx: "/v3/paths/list",
  nginx_rtmp: "/stat",
};

export interface MockOptions {
  host?: string;
  port?: number;
  /**
   * "request": each request for the main stats path moves to the next step,
   * so a poller sees every step exactly once whatever its timing (tests).
   * "time": the step follows the clock, scaled by `speed` (demos).
   */
  advance?: "request" | "time";
  speed?: number;
  loop?: boolean;
  /** How long a "timeout" step holds the request before answering 504. */
  hangMs?: number;
}

export class MockReceiver {
  readonly scenario: Scenario;
  private readonly options: MockOptions;
  private readonly server: Server;
  private startMs = 0;
  private served = 0;
  /** Requests answered so far, by path. */
  readonly hits = new Map<string, number>();

  constructor(scenario: Scenario, options: MockOptions = {}) {
    this.scenario = scenario;
    this.options = options;
    this.server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://mock").pathname;
      this.hits.set(path, (this.hits.get(path) ?? 0) + 1);
      const step = this.stepFor(path);
      if (step === undefined) {
        res.writeHead(503, { "content-type": "text/plain" }).end("scenario finished\n");
        return;
      }
      if (step.error === "refused") {
        req.socket.destroy();
        return;
      }
      if (step.error === "timeout") {
        const timer = setTimeout(() => res.writeHead(504).end(), this.options.hangMs ?? 10_000);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      const response = step.responses?.[path];
      if (!response) {
        res.writeHead(404, { "content-type": "text/plain" }).end("404 page not found\n");
        return;
      }
      const type = response.content_type ?? (response.text !== undefined ? "text/plain" : "application/json");
      res.writeHead(response.status, { "content-type": type, "cache-control": "no-store" }).end(responseText(response));
    });
  }

  /** The step for a request on `path`. */
  private stepFor(path: string): ScenarioStep | undefined {
    const steps = this.scenario.steps;
    let index: number;
    if ((this.options.advance ?? "request") === "request") {
      if (path === PRIMARY[this.scenario.receiver]) this.served += 1;
      index = Math.max(0, this.served - 1);
    } else {
      const elapsed = (performance.now() - this.startMs) * (this.options.speed ?? 1);
      const span = steps[steps.length - 1]!.t_ms + this.scenario.interval_ms;
      const t = this.options.loop ? elapsed % span : elapsed;
      index = 0;
      while (index + 1 < steps.length && steps[index + 1]!.t_ms <= t) index += 1;
      if (!this.options.loop && t >= span) return undefined;
      return steps[index];
    }
    if (index >= steps.length) {
      if (!this.options.loop) return undefined;
      index %= steps.length;
    }
    return steps[index];
  }

  /** Steps served so far (request mode). */
  get position(): number {
    return this.served;
  }

  get finished(): boolean {
    return !this.options.loop && this.served >= this.scenario.steps.length;
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port ?? 0, this.options.host ?? "127.0.0.1", () => resolve());
    });
    this.startMs = performance.now();
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
