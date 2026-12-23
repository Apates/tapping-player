/** Tapping along: works out a steady tempo from taps that are never quite even. */

export interface TapResult {
  /** Seconds per beat. */
  period: number;
  /** Time of the first tap's beat, with the unevenness averaged out. */
  first: number;
  taps: number;
  /** Likely error of the tempo in BPM. */
  error: number;
}

export const ENOUGH_TAPS = 4;
/** A longer pause in seconds starts over. */
export const PAUSE = 2;

export class Taps {
  #times: number[] = [];

  get count() { return this.#times.length; }
  clear() { this.#times = []; }

  /** Adds a tap, in seconds. Returns the tempo once there are enough. */
  add(time: number): TapResult | null {
    const times = this.#times;
    if (times.length && time - times.at(-1)! > PAUSE) times.length = 0;
    times.push(time);
    // Several taps in a row at another tempo: the tapper has changed their mind.
    const recent = times.slice(-ENOUGH_TAPS), before = times.slice(0, -ENOUGH_TAPS + 1);
    if (before.length >= ENOUGH_TAPS) {
      const old = fit(before).period;
      if (recent.slice(1).every((t, i) => Math.abs((t - recent[i]!) / old - 1) > 0.12) && Math.abs(fit(recent).period / old - 1) > 0.12) this.#times = recent;
    }
    return this.#times.length < ENOUGH_TAPS ? null : fit(this.#times);
  }
}

/** Fits a line through all taps, so the result settles quickly the longer one taps. */
function fit(times: readonly number[]): TapResult {
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  const usual = gaps.toSorted((a, b) => a - b)[gaps.length >> 1]!;
  // A gap twice as long is a missed tap.
  let beat = 0;
  const beats = [0, ...gaps.map((g) => (beat += Math.max(1, Math.round(g / usual))))];
  const n = times.length;
  const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / n;
  const x = mean(beats), y = mean(times);
  const spread = beats.reduce((sum, b) => sum + (b - x) ** 2, 0);
  const period = beats.reduce((sum, b, i) => sum + (b - x) * (times[i]! - y), 0) / spread;
  const first = y - x * period;
  const rest = beats.reduce((sum, b, i) => sum + (times[i]! - first - b * period) ** 2, 0);
  const error = (Math.sqrt(rest / (n - 2) / spread) / period) * (60 / period);
  return { period, first, taps: n, error };
}

/** Rounds as finely as the taps allow, so that the number does not flicker. */
export const readable = (bpm: number, error: number) => (error > 0.15 ? Math.round(bpm) : Math.round(bpm * 10) / 10);
