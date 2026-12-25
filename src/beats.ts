import { lowerBound } from './transport.ts';

/** A stretch with one tempo and one metre. */
export interface Section {
  /** First beat. A section lasts until the next one starts; the first also covers everything before it. */
  start: number;
  /** Beats before the first full bar, if the section starts within one. Never used by the first section. */
  pickup?: number;
  bpm: number;
  beatsPerBar: number;
  /** Note value of one beat: the lower number of the metre. */
  unit: number;
  /** True if the beats follow the recording (`TempoMap.tracked`) instead of a constant tempo. */
  tracked: boolean;
}

export interface TempoMap {
  sections: Section[];
  tracked: number[];
  /** Changed by hand, so detection should not replace it unasked. */
  edited: boolean;
}

export interface Beats { times: number[]; accents: Set<number> }

export const MIN_BPM = 20, MAX_BPM = 400;
export const METRES = ['2/4', '3/4', '4/4', '5/4', '6/4', '7/4', '5/8', '6/8', '7/8', '9/8', '12/8'];
export const metre = (s: Section) => `${s.beatsPerBar}/${s.unit}`;
export const describe = (s: Section) => `${s.tracked ? '≈ ' : ''}${+s.bpm.toFixed(1)} BPM · ${metre(s)}`;

export function sectionAt(map: TempoMap, time: number): number {
  return Math.max(0, map.sections.findLastIndex((s) => s.start <= time + 0.01));
}

export function layOut(map: TempoMap, duration: number): Beats {
  const times: number[] = [];
  const accents = new Set<number>();
  map.sections.forEach((s, n) => {
    const next = map.sections[n + 1];
    const period = 60 / s.bpm;
    const from = n ? s.start : 0;
    // A beat crowding the next section's first one would sound like a stumble.
    const to = next ? next.start - 0.35 * period : duration;
    const base = times.length;
    let phase: number;
    if (s.tracked) {
      for (const t of map.tracked) if (t >= from - 0.02 && t < to) times.push(Math.max(0, t));
      phase = Math.max(0, nearestIndex(times.slice(base), s.start));
      // Beyond the beats found in the recording, carry on at their latest tempo.
      const known = times.slice(Math.max(base, times.length - 9));
      const last = known.at(-1) ?? s.start - period;
      const gap = known.length > 1 ? (last - known[0]!) / (known.length - 1) : period;
      for (let t = last + gap; t < to; t += gap) times.push(t);
    } else {
      const first = n ? 0 : Math.ceil(-s.start / period);
      for (let i = first; s.start + i * period < to; i++) times.push(Math.max(0, s.start + i * period));
      phase = -first;
    }
    phase += n ? s.pickup ?? 0 : 0;
    for (let i = base + (phase % s.beatsPerBar); i < times.length; i += s.beatsPerBar) accents.add(i);
  });
  return { times, accents };
}

export function nearestIndex(beats: readonly number[], time: number): number {
  const i = lowerBound(beats, time);
  if (i === beats.length) return i - 1;
  return i > 0 && time - beats[i - 1]! < beats[i]! - time ? i - 1 : i;
}

const replace = (map: TempoMap, index: number, patch: Partial<Section>): TempoMap => ({
  ...map, edited: true, sections: map.sections.map((s, i) => (i === index ? { ...s, ...patch } : s)),
});

/** Applies `change` to the tracked beats belonging to one section. */
function changeTracked(map: TempoMap, index: number, change: (beats: number[]) => number[]): number[] {
  const from = index ? map.sections[index]!.start - 0.02 : -Infinity;
  const to = (map.sections[index + 1]?.start ?? Infinity) - 0.02;
  const t = map.tracked;
  return [...t.filter((b) => b < from), ...change(t.filter((b) => b >= from && b < to)), ...t.filter((b) => b >= to)];
}

export const setBpm = (map: TempoMap, index: number, bpm: number) =>
  replace(map, index, { bpm: Math.min(MAX_BPM, Math.max(MIN_BPM, bpm)), tracked: false });

export function setMetre(map: TempoMap, index: number, value: string): TempoMap {
  const [beatsPerBar, unit] = value.split('/').map(Number) as [number, number];
  return replace(map, index, { beatsPerBar, unit });
}

/** Doubles (2) or halves (0.5) a section's tempo, keeping its bar starts on a beat. */
export function scaleTempo(map: TempoMap, index: number, factor: 2 | 0.5): TempoMap {
  const s = map.sections[index]!;
  const bpm = s.bpm * factor;
  if (bpm < MIN_BPM || bpm > MAX_BPM) return map;
  const pickup = index ? s.pickup ?? 0 : 0;
  // Halving drops every other beat, which must not be the ones that start bars.
  const start = factor === 0.5 && pickup % 2 ? beatFrom(map, index, 1) ?? s.start : s.start;
  const tracked = !s.tracked ? map.tracked : changeTracked(map, index, (t) => {
    if (factor === 2) return t.flatMap((b, i) => (i + 1 < t.length ? [b, (b + t[i + 1]!) / 2] : [b]));
    const parity = Math.max(0, nearestIndex(t, start)) % 2;
    return t.filter((_, i) => i % 2 === parity);
  });
  return { ...replace(map, index, { bpm, start, pickup: Math.floor(pickup * factor) % s.beatsPerBar }), tracked };
}

/** Time of a section's first full bar. */
export const firstBar = (map: TempoMap, index: number) => (index && beatFrom(map, index, map.sections[index]!.pickup ?? 0)) || map.sections[index]!.start;

/** Time of the beat `count` beats after a section's start, if there is one. */
function beatFrom(map: TempoMap, index: number, count: number): number | undefined {
  const s = map.sections[index]!;
  return s.tracked ? map.tracked[nearestIndex(map.tracked, s.start) + count] : s.start + (count * 60) / s.bpm;
}

/** Moves a section's start, keeping it between its neighbours. */
export function moveStart(map: TempoMap, index: number, start: number): TempoMap {
  const low = index ? map.sections[index - 1]!.start + 0.25 : 0;
  const high = (map.sections[index + 1]?.start ?? Infinity) - 0.25;
  return replace(map, index, { start: Math.min(high, Math.max(low, start)) });
}

/**
 * Beats a section's start can snap to while it is moved. With a constant tempo, its own beats
 * would move along, so these are the beats of the section before it, as if that one carried on.
 */
export const gridFor = (map: TempoMap, index: number, duration: number) =>
  layOut(map.sections[index]!.tracked ? map : removeChange(map, index), duration).times;

/** Shifts a section's beats slightly, to line the click up with the music. */
export function nudge(map: TempoMap, index: number, seconds: number): TempoMap {
  const s = map.sections[index]!;
  const start = s.start + seconds;
  // The first section repeats every bar, so stepping past zero just moves on by one bar.
  const wrapped = index === 0 && start < 0 ? start + (60 / s.bpm) * s.beatsPerBar : start;
  const tracked = s.tracked ? changeTracked(map, index, (t) => t.map((b) => b + seconds)) : map.tracked;
  return { ...moveStart(map, index, wrapped), tracked };
}

/** Moves where a section's bars start by whole beats, leaving the beats themselves alone. */
export function shiftBeats(map: TempoMap, index: number, count: number): TempoMap {
  const s = map.sections[index]!;
  // Later sections keep their start, as that is where the music changes.
  if (index) return replace(map, index, { pickup: (((s.pickup ?? 0) + count) % s.beatsPerBar + s.beatsPerBar) % s.beatsPerBar });
  let start = beatFrom(map, index, count);
  // The first section repeats every bar, so before the beginning the same place in the next bar will do.
  if (start === undefined || start < 0) start = beatFrom(map, index, count + s.beatsPerBar);
  if (start === undefined) return map;
  const moved = moveStart(map, index, start);
  // Squeezed against a neighbour, it would no longer sit on a beat.
  return Math.abs(moved.sections[index]!.start - start) < 1e-6 ? moved : map;
}

/** Makes sure that a constant tempo given by the listener is used, whatever detection made of it. */
export function withTempo(map: TempoMap, bpm: number): TempoMap {
  const close = (m: TempoMap) => Math.abs(m.sections[0]!.bpm / bpm - 1) < 0.05;
  if (map.sections.length !== 1 || close(map)) return map;
  const related = ([2, 0.5] as const).map((f) => scaleTempo(map, 0, f)).find(close);
  return { ...(related ?? setBpm(map, 0, bpm)), edited: map.edited };
}

/** Starts a new section, or returns the one already starting there. */
export function addChange(map: TempoMap, time: number): { map: TempoMap; index: number } {
  const near = map.sections.findIndex((s) => Math.abs(s.start - time) < 0.25);
  if (near >= 0) return { map, index: near };
  const at = map.sections.findLastIndex((s) => s.start < time);
  if (at < 0) return { map, index: 0 };
  const sections = map.sections.toSpliced(at + 1, 0, { ...map.sections[at]!, start: time, pickup: 0 });
  return { map: { ...map, sections, edited: true }, index: at + 1 };
}

/** Removes a change, so that the section before it continues in its place. */
export function removeChange(map: TempoMap, index: number): TempoMap {
  if (!index) return map;
  const before = map.sections[index - 1]!, removed = map.sections[index]!;
  // Beats tracked for the removed section must not live on in the previous one, unless
  // this was one tracked section that had been divided by hand.
  const divided = before.tracked && removed.tracked && before.bpm === removed.bpm;
  const tracked = divided ? map.tracked : changeTracked(map, index, () => []);
  return { ...map, edited: true, tracked, sections: map.sections.toSpliced(index, 1) };
}
