import test from 'node:test';
import assert from 'node:assert/strict';
import { clicksBetween, positionAt, type Segment } from '../src/transport.ts';
import { addChange, layOut, moveStart, nudge, removeChange, scaleTempo, sectionAt, setBpm, setMetre, shiftBeats, type TempoMap } from '../src/beats.ts';

const beats = Array.from({ length: 100 }, (_, i) => i * 0.5);
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const section = (start: number, bpm: number, beatsPerBar: number) => ({ start, bpm, beatsPerBar, unit: 4, tracked: false });
const map: TempoMap = { sections: [section(1.1, 120, 4), section(5.1, 60, 3)], tracked: [], edited: false };
const accented = (m: TempoMap, duration: number) => {
  const { times, accents } = layOut(m, duration);
  return [...accents].map((i) => +times[i]!.toFixed(3));
};

test('position without a loop scales with rate', () => {
  near(positionAt({ time: 10, position: 4, rate: 0.5, loop: null }, 14), 6);
});

test('position wraps over many laps, after a run-up', () => {
  const s: Segment = { time: 0, position: 1, rate: 1, loop: { start: 2, end: 4 } };
  near(positionAt(s, 2.9), 3.9);
  near(positionAt(s, 3), 2);
  near(positionAt(s, 3 + 2 * 50 + 0.25), 2.25);
});

test('clicks coincide with the beat positions heard at that moment', () => {
  const s: Segment = { time: 5, position: 1.2, rate: 0.7, loop: { start: 2, end: 4 } };
  const clicks = clicksBetween(s, 5, 40, beats);
  assert.ok(clicks.length > 40);
  for (const c of clicks) near(positionAt(s, c.time + 1e-7), beats[c.beat]!, 1e-6);
  const gaps = clicks.slice(1).map((c, i) => c.time - clicks[i]!.time);
  for (const g of gaps) near(g, 0.5 / 0.7, 1e-6);
});

test('scheduling in small windows neither drops nor repeats clicks', () => {
  const s: Segment = { time: 0.123, position: 0.3, rate: 0.83, loop: { start: 0.5, end: 3.7 } };
  const whole = clicksBetween(s, 0, 60, beats);
  const pieces = [];
  let from = 0;
  while (from < 60) {
    const to = Math.min(60, from + 0.0371);
    pieces.push(...clicksBetween(s, from, to, beats));
    from = to;
  }
  assert.deepEqual(pieces, whole);
});

test('beats follow each section, with bars counted from its start', () => {
  const { times } = layOut(map, 12);
  assert.deepEqual(times.slice(0, 4).map((t) => +t.toFixed(3)), [0.1, 0.6, 1.1, 1.6]);
  assert.deepEqual(accented(map, 12), [1.1, 3.1, 5.1, 8.1, 11.1]);
  const gaps = times.slice(1).map((t, i) => +(t - times[i]!).toFixed(3));
  assert.deepEqual(new Set(gaps.slice(0, 10)), new Set([0.5]));
  assert.deepEqual(new Set(gaps.slice(10)), new Set([1]));
});

test('changes can be added, moved, edited and removed', () => {
  assert.equal(sectionAt(map, 0), 0);
  assert.equal(sectionAt(map, 5.1), 1);
  const added = addChange(map, 3.1);
  assert.equal(added.index, 1);
  const faster = setMetre(setBpm(added.map, 1, 240), 1, '6/8');
  assert.deepEqual(accented(faster, 5.2), [1.1, 3.1, 4.6, 5.1]);
  assert.equal(addChange(map, 5.2).map, map, 'no second change at the same place');
  assert.deepEqual(removeChange(faster, 1).sections, map.sections);
  assert.equal(moveStart(map, 1, 0).sections[1]!.start, 1.35, 'stays behind its predecessor');
  assert.equal(removeChange(map, 0), map);
});

test('nudging and scaling keep bar starts on a beat', () => {
  for (const m of [nudge(map, 0, -0.01), nudge(map, 1, 0.01), scaleTempo(map, 0, 2), scaleTempo(map, 1, 0.5)]) {
    const { times } = layOut(m, 20);
    for (const s of m.sections) assert.ok(times.some((t) => Math.abs(t - s.start) < 1e-9));
  }
  const early: TempoMap = { ...map, sections: [section(0.005, 120, 4)] };
  near(nudge(early, 0, -0.01).sections[0]!.start, 1.995);
});

test('sections that follow the recording use its beats', () => {
  const m: TempoMap = { sections: [{ ...section(1, 60, 2), tracked: true }, section(5, 120, 4)], tracked: [0, 1, 2.1, 3, 4.1], edited: false };
  assert.deepEqual(layOut(m, 6).times, [0, 1, 2.1, 3, 4.1, 5, 5.5]);
  assert.deepEqual(accented(m, 6), [1, 3, 5]);
  assert.deepEqual(scaleTempo(m, 0, 0.5).tracked, [1, 3]);
});

test('shifting the bar moves accents by whole beats and keeps the beats', () => {
  const single: TempoMap = { ...map, sections: [section(1.1, 120, 4)] };
  const { times } = layOut(single, 6);
  const later = shiftBeats(single, 0, 1);
  assert.deepEqual(layOut(later, 6).times.map((t) => t.toFixed(6)), times.map((t) => t.toFixed(6)));
  assert.deepEqual(accented(later, 6), [1.6, 3.6, 5.6]);
  // Before the start of the recording, the bar wraps around.
  const early = shiftBeats(shiftBeats(shiftBeats(single, 0, -1), 0, -1), 0, -1);
  assert.deepEqual(accented(early, 6), [1.6, 3.6, 5.6]);
  // A change moves by its own beats, but never off the beat to squeeze past a neighbour.
  near(shiftBeats(map, 1, -1).sections[1]!.start, 4.1);
  const tight: TempoMap = { ...map, sections: [section(1.1, 120, 4), section(1.9, 60, 3)] };
  assert.equal(shiftBeats(tight, 1, -1), tight);
});

test('shifting the bar follows tracked beats', () => {
  const tracked = [0.4, 1, 1.7, 2.3, 3, 3.6];
  const live: TempoMap = { sections: [{ ...section(1, 95, 3), tracked: true }], tracked, edited: false };
  near(shiftBeats(live, 0, 1).sections[0]!.start, 1.7);
  near(shiftBeats(live, 0, -1).sections[0]!.start, 0.4);
  near(shiftBeats(shiftBeats(live, 0, -1), 0, -1).sections[0]!.start, 1.7);
  assert.deepEqual(shiftBeats(live, 0, 1).tracked, tracked);
});
