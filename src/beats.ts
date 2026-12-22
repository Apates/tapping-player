import { lowerBound } from './transport.ts';

/** A stretch with one tempo and one metre. */
export interface Section {
  /** First beat of a bar. A section lasts until the next one starts; the first also covers everything before it. */
  start: number;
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
    } else {
      const first = n ? 0 : Math.ceil(-s.start / period);
      for (let i = first; s.start + i * period < to; i++) times.push(Math.max(0, s.start + i * period));
      phase = -first;
    }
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

/** Doubles (2) or halves (0.5) a section's tempo, keeping its bar start on a beat. */
export function scaleTempo(map: TempoMap, index: number, factor: 2 | 0.5): TempoMap {
  const s = map.sections[index]!;
  const bpm = s.bpm * factor;
  if (bpm < MIN_BPM || bpm > MAX_BPM) return map;
  const tracked = !s.tracked ? map.tracked : changeTracked(map, index, (t) => {
    if (factor === 2) return t.flatMap((b, i) => (i + 1 < t.length ? [b, (b + t[i + 1]!) / 2] : [b]));
    const parity = Math.max(0, nearestIndex(t, s.start)) % 2;
    return t.filter((_, i) => i % 2 === parity);
  });
  return { ...replace(map, index, { bpm }), tracked };
}

/** Moves a section's start, keeping it between its neighbours. */
export function moveStart(map: TempoMap, index: number, start: number): TempoMap {
  const low = index ? map.sections[index - 1]!.start + 0.25 : 0;
  const high = (map.sections[index + 1]?.start ?? Infinity) - 0.25;
  return replace(map, index, { start: Math.min(high, Math.max(low, start)) });
}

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
  const at = s.tracked ? nearestIndex(map.tracked, s.start) : 0;
  const target = (n: number) => (s.tracked ? map.tracked[at + n] : s.start + (n * 60) / s.bpm);
  let start = target(count);
  // The first section repeats every bar, so before the beginning the same place in the next bar will do.
  if (index === 0 && (start === undefined || start < 0)) start = target(count + s.beatsPerBar);
  if (start === undefined) return map;
  const moved = moveStart(map, index, start);
  // Squeezed against a neighbour, it would no longer sit on a beat.
  return Math.abs(moved.sections[index]!.start - start) < 1e-6 ? moved : map;
}

/** Starts a new section, or returns the one already starting there. */
export function addChange(map: TempoMap, time: number): { map: TempoMap; index: number } {
  const near = map.sections.findIndex((s) => Math.abs(s.start - time) < 0.25);
  if (near >= 0) return { map, index: near };
  const at = map.sections.findLastIndex((s) => s.start < time);
  if (at < 0) return { map, index: 0 };
  const sections = map.sections.toSpliced(at + 1, 0, { ...map.sections[at]!, start: time });
  return { map: { ...map, sections, edited: true }, index: at + 1 };
}

export function removeChange(map: TempoMap, index: number): TempoMap {
  return index ? { ...map, edited: true, sections: map.sections.toSpliced(index, 1) } : map;
}
