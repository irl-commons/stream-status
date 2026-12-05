// Replays a scenario through an adapter and the synthesizer, with the
// scenario's own clock. Deterministic: the same file gives the same snapshots.
import type { Snapshot } from "@irl-commons/stream-status";
import type { PollResult } from "./receivers/types.js";
import type { Scenario, ScenarioStep } from "./scenario.js";
import { makeAdapter, pollStep } from "./scenario.js";
import { Synthesizer } from "./synth.js";
import type { SamplePoint, SynthOptions } from "./synth.js";

export interface Rendered {
  step: ScenarioStep;
  result: PollResult;
  snapshot: Snapshot;
  point: SamplePoint;
}

export interface RenderOptions {
  sourceId?: string;
  boot?: string;
  /** Wall-clock time of the first step; the scenario's `start` by default. */
  startWallMs?: number;
  synth?: Partial<SynthOptions>;
}

export function synthFor(scenario: Scenario, options: RenderOptions = {}): Synthesizer {
  return new Synthesizer({
    intervalMs: scenario.interval_ms,
    ...scenario.options,
    ...options.synth,
    receiver: scenario.receiver,
    sourceId: options.sourceId ?? "statuslamp-replay",
    boot: options.boot ?? "replay",
  });
}

export function renderScenario(scenario: Scenario, options: RenderOptions = {}): Rendered[] {
  const adapter = makeAdapter(scenario.receiver, scenario.stream);
  const synth = synthFor(scenario, options);
  const start = options.startWallMs ?? Date.parse(scenario.start);
  return scenario.steps.map((step) => {
    const at = { wallMs: start + step.t_ms, monoMs: step.t_ms };
    const result = pollStep(adapter, step, at);
    const { snapshot, point } = synth.step(result, at);
    return { step, result, snapshot, point };
  });
}
