// What makes the bridge tick: poll a real receiver on an interval, or replay
// a scenario file on its own clock.
import { poll } from "./poller.js";
import type { PollOptions } from "./poller.js";
import type { ReceiverAdapter } from "./receivers/types.js";
import type { Scenario } from "./scenario.js";
import { makeAdapter, pollStep } from "./scenario.js";
import type { StepResult, Synthesizer } from "./synth.js";

export type Publish = (result: StepResult) => void;

export interface Driver {
  start(): void;
  stop(): void;
}

/** Polls a receiver every `intervalMs`, one poll at a time. */
export class LiveDriver implements Driver {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly adapter: ReceiverAdapter;
  private readonly synth: Synthesizer;
  private readonly pollOptions: PollOptions;
  private readonly intervalMs: number;
  private readonly publish: Publish;

  constructor(adapter: ReceiverAdapter, synth: Synthesizer, pollOptions: PollOptions, intervalMs: number, publish: Publish) {
    this.adapter = adapter;
    this.synth = synth;
    this.pollOptions = pollOptions;
    this.intervalMs = intervalMs;
    this.publish = publish;
  }

  start(): void {
    this.stopped = false;
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const started = performance.now();
    const at = { wallMs: Date.now(), monoMs: started };
    const result = await poll(this.adapter, this.pollOptions, at);
    if (this.stopped) return;
    this.publish(this.synth.step(result, at));
    const wait = Math.max(0, this.intervalMs - (performance.now() - started));
    this.timer = setTimeout(() => void this.tick(), wait);
  }
}

/** Plays a scenario's steps at their own spacing, divided by `speed`. */
export class ReplayDriver implements Driver {
  private timer: NodeJS.Timeout | undefined;
  private index = 0;
  private offsetMs = 0;
  private anchorWall = 0;
  private adapter: ReceiverAdapter;
  private readonly scenario: Scenario;
  private readonly synth: Synthesizer;
  private readonly speed: number;
  private readonly loop: boolean;
  private readonly publish: Publish;
  private readonly onEnd: (() => void) | undefined;

  constructor(scenario: Scenario, synth: Synthesizer, publish: Publish, options: { speed?: number; loop?: boolean; onEnd?: () => void } = {}) {
    this.scenario = scenario;
    this.synth = synth;
    this.publish = publish;
    this.speed = options.speed ?? 1;
    this.loop = options.loop ?? false;
    this.onEnd = options.onEnd;
    this.adapter = makeAdapter(scenario.receiver, scenario.stream);
  }

  start(): void {
    this.anchorWall = Date.now();
    this.index = 0;
    this.offsetMs = 0;
    this.fire();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private fire(): void {
    const steps = this.scenario.steps;
    const step = steps[this.index]!;
    const t = this.offsetMs + step.t_ms;
    const at = { wallMs: this.anchorWall + t, monoMs: t };
    this.publish(this.synth.step(pollStep(this.adapter, step, at), at));
    this.index += 1;
    let next = steps[this.index];
    let gap: number;
    if (next === undefined) {
      if (!this.loop) {
        this.onEnd?.();
        return;
      }
      // Start over; the stream "comes back" as a new run of the same scenario.
      this.offsetMs += step.t_ms + this.scenario.interval_ms;
      this.index = 0;
      next = steps[0]!;
      gap = this.scenario.interval_ms;
    } else {
      gap = next.t_ms - step.t_ms;
    }
    this.timer = setTimeout(() => this.fire(), gap / this.speed);
  }
}
