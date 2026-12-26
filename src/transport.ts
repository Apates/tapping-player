/** Pure timing maths: maps audio-clock time to position in the original recording. */

export interface Loop { start: number; end: number }

/** Adds a stretch to others, joining those that touch. */
export function addRange(ranges: readonly Loop[], added: Loop): Loop[] {
  const out: Loop[] = [];
  for (const r of [...ranges, added].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && r.start <= last.end + 0.05) last.end = Math.max(last.end, r.end); else out.push({ ...r });
  }
  return out;
}
/** Whether a stretch lies within one of `ranges`. */
export const covers = (ranges: readonly Loop[], { start, end }: Loop) => ranges.some((r) => r.start <= start + 0.05 && r.end >= end - 0.05);

/** From `time` on, playback runs at `rate` starting from `position`. */
export interface Segment {
  time: number;
  position: number;
  rate: number;
  loop: Loop | null;
}

export interface Click { time: number; beat: number }

/** Position ignoring loop wraps, so it only ever increases. */
const unwrapped = (s: Segment, time: number) => s.position + (time - s.time) * s.rate;

export function positionAt(s: Segment, time: number): number {
  const p = unwrapped(s, Math.max(time, s.time));
  if (!s.loop || p < s.loop.end) return p;
  return s.loop.start + ((p - s.loop.end) % (s.loop.end - s.loop.start));
}

/** Index of the first value >= target in a sorted array. */
export function lowerBound(values: readonly number[], target: number): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! < target) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Beats heard in the half-open audio-clock interval [from, to). */
export function clicksBetween(s: Segment, from: number, to: number, beats: readonly number[]): Click[] {
  const u1 = unwrapped(s, Math.max(from, s.time));
  const u2 = unwrapped(s, to);
  const out: Click[] = [];
  // `shift` = unwrapped position minus real position during one pass of the loop.
  const collect = (lo: number, hi: number, shift: number) => {
    const end = Math.min(hi, u2);
    for (let i = lowerBound(beats, Math.max(lo, u1) - shift); i < beats.length && beats[i]! + shift < end; i++) {
      out.push({ time: s.time + (beats[i]! + shift - s.position) / s.rate, beat: i });
    }
  };
  if (!s.loop) {
    collect(-Infinity, Infinity, 0);
    return out;
  }
  const { start, end } = s.loop;
  const length = end - start;
  if (u1 < end) collect(-Infinity, end, 0);
  for (let lap = Math.max(1, Math.floor((u1 - end) / length) + 1); end + (lap - 1) * length < u2; lap++) {
    collect(end + (lap - 1) * length, end + lap * length, lap * length);
  }
  return out;
}
