// Scenario fixtures: what a receiver's stats endpoints returned, poll by poll.
// The same file drives a replay (no network), the loopback mock receiver, and
// the tests.
//
//   { "format": "status-lamp-scenario", "v": 0,
//     "receiver": "sls", "stream": "publish/live/feed1",
//     "start": "2026-11-14T21:00:00Z", "interval_ms": 2000,
//     "options": { ...synthesizer overrides... },
//     "steps": [ { "t_ms": 0, "responses": { "/stats": { "status": 200, "body": {...} } } },
//                { "t_ms": 2000, "error": "timeout" } ],
//     "expect": [ { "t_ms": 0, "live": "live", "findings": {}, "lamp": "live" } ] }
import { readFileSync } from "node:fs";
import type { ReceiverKind } from "./codes.js";
import { RECEIVERS } from "./codes.js";
import { MediaMtxAdapter } from "./receivers/mediamtx.js";
import { NginxAdapter } from "./receivers/nginx.js";
import { SlsAdapter } from "./receivers/sls.js";
import type { Fetched, Instant, PollResult, ReceiverAdapter } from "./receivers/types.js";
import type { SynthOptions } from "./synth.js";

export interface ScenarioResponse {
  status: number;
  /** A JSON body, served as application/json. */
  body?: unknown;
  /** A raw body (XML, or a broken payload), served as is. */
  text?: string;
  content_type?: string;
}

export interface ScenarioStep {
  t_ms: number;
  /** Responses by request path. A path the adapter asks for that isn't listed answers 404. */
  responses?: Record<string, ScenarioResponse>;
  /** A network failure instead of a response. */
  error?: "timeout" | "refused";
  /** A note for people reading the fixture. */
  note?: string;
}

export interface ScenarioExpectation {
  t_ms: number;
  live?: "live" | "not_live" | "unknown";
  /** Every finding in the snapshot, as code -> "status/severity". */
  findings?: Record<string, string>;
  /** The lamp state the UI shows (see ui/src/core.js). */
  lamp?: string;
  /** Text the lamp's sentence contains. */
  says?: string;
}

export interface Scenario {
  format: "status-lamp-scenario";
  v: 0;
  description: string;
  receiver: ReceiverKind;
  stream?: string;
  start: string;
  interval_ms: number;
  options?: Partial<SynthOptions>;
  steps: ScenarioStep[];
  expect?: ScenarioExpectation[];
}

export function loadScenario(file: string): Scenario {
  const scenario = JSON.parse(readFileSync(file, "utf8")) as Scenario;
  checkScenario(scenario, file);
  return scenario;
}

export function checkScenario(scenario: Scenario, name = "scenario"): void {
  if (scenario.format !== "status-lamp-scenario" || scenario.v !== 0) throw new Error(`${name}: not a status-lamp scenario`);
  if (!(RECEIVERS as readonly string[]).includes(scenario.receiver)) throw new Error(`${name}: unknown receiver ${scenario.receiver}`);
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) throw new Error(`${name}: no steps`);
  let last = -1;
  for (const step of scenario.steps) {
    if (!(step.t_ms > last)) throw new Error(`${name}: step times must increase (at ${step.t_ms})`);
    last = step.t_ms;
    if ((step.error === undefined) === (step.responses === undefined)) {
      throw new Error(`${name}: step ${step.t_ms} needs either responses or error`);
    }
  }
}

export function makeAdapter(receiver: ReceiverKind, stream: string | undefined, path?: string): ReceiverAdapter {
  const options: { stream?: string; path?: string } = {};
  if (stream !== undefined) options.stream = stream;
  if (path !== undefined) options.path = path;
  switch (receiver) {
    case "sls":
      return new SlsAdapter(options);
    case "mediamtx":
      return new MediaMtxAdapter(options);
    case "nginx_rtmp":
      return new NginxAdapter(options);
  }
}

export function responseText(response: ScenarioResponse): string {
  if (response.text !== undefined) return response.text;
  return JSON.stringify(response.body ?? null);
}

/** What the adapter would have seen for this step, without a network. */
export function pollStep(adapter: ReceiverAdapter, step: ScenarioStep, at: Instant): PollResult {
  if (step.error !== undefined) return { ok: false, failure: step.error };
  const responses = new Map<string, Fetched>();
  for (const path of adapter.paths()) {
    const response = step.responses?.[path];
    responses.set(path, response ? { status: response.status, text: responseText(response) } : { status: 404, text: "404 page not found" });
  }
  return adapter.parse(responses, at);
}
