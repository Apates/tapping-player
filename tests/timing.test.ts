import test from 'node:test';
import assert from 'node:assert/strict';
import { addRange, clicksBetween, covers, positionAt, type Segment } from '../src/transport.ts';
import { addChange, gridFor, layOut, moveStart, nudge, removeChange, scaleTempo, sectionAt, setBpm, setMetre, shiftBeats, withTempo, type TempoMap } from '../src/beats.ts';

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
  // A change stays where the music changes; only its accents move.
  const shifted = shiftBeats(map, 1, -1);
  near(shifted.sections[1]!.start, 5.1);
  assert.deepEqual(layOut(shifted, 12).times, layOut(map, 12).times);
  assert.deepEqual(accented(shifted, 12), [1.1, 3.1, 7.1, 10.1]);
  assert.deepEqual(accented(shiftBeats(shifted, 1, 1), 12), accented(map, 12));
});

test('a section can start within a bar', () => {
  const cut: TempoMap = { ...map, sections: [section(1.1, 120, 4), { ...section(5.1, 60, 4), pickup: 3 }] };
  assert.deepEqual(accented(cut, 14), [1.1, 3.1, 8.1, 12.1]);
  // At half the tempo, the beat at 5.1 no longer belongs to the section.
  assert.deepEqual(accented(scaleTempo(cut, 1, 0.5), 20), [1.1, 3.1, 5.1, 8.1, 16.1]);
  assert.ok(accented(scaleTempo(cut, 1, 2), 14).includes(8.1));
});

test('after deleting a change, the previous tempo goes on until the next one', () => {
  const live = { ...section(0, 60, 4), tracked: true };
  const found = [0, 1, 2.1, 3, 4, 20, 21.5, 23];
  // Followed by a constant tempo, and by one that also follows the recording.
  for (const middle of [section(5, 150, 4), { ...section(5, 150, 4), tracked: true }]) {
    const m: TempoMap = { sections: [live, middle, { ...section(20, 40, 4), tracked: true }], tracked: middle.tracked ? [...found.slice(0, 5), 5, 5.4, 5.8, 6.2, ...found.slice(5)] : found, edited: false };
    const { times } = layOut(removeChange(m, 1), 24);
    assert.deepEqual(times, [0, 1, 2.1, ...Array.from({ length: 17 }, (_, i) => i + 3), 20, 21.5, 23]);
  }
  // Beats left over from before a section was set to a constant tempo do not come back.
  const stale: TempoMap = { sections: [live, section(5, 150, 4)], tracked: [0, 1, 2, 3, 4, 5, 5.4, 5.8], edited: true };
  assert.deepEqual(layOut(removeChange(stale, 1), 8).times, [0, 1, 2, 3, 4, 5, 6, 7]);
  // Dividing a section and undoing that changes nothing.
  const one: TempoMap = { sections: [live], tracked: [0, 1, 2.1, 3, 4.2, 5], edited: false };
  assert.deepEqual(removeChange(addChange(one, 3).map, 1).tracked, one.tracked);
});

test('shifting the bar follows tracked beats', () => {
  const tracked = [0.4, 1, 1.7, 2.3, 3, 3.6];
  const live: TempoMap = { sections: [{ ...section(1, 95, 3), tracked: true }], tracked, edited: false };
  near(shiftBeats(live, 0, 1).sections[0]!.start, 1.7);
  near(shiftBeats(live, 0, -1).sections[0]!.start, 0.4);
  near(shiftBeats(shiftBeats(live, 0, -1), 0, -1).sections[0]!.start, 1.7);
  assert.deepEqual(shiftBeats(live, 0, 1).tracked, tracked);
});

test('a moved tempo change snaps to the beats before it, or to those of the recording', () => {
  const grid = gridFor(map, 1, 8);
  near(grid.find((t) => t > 5.2)!, 5.6);
  const recorded = { ...map, tracked: beats, sections: [map.sections[0]!, { ...map.sections[1]!, start: 5, tracked: true }] };
  assert.ok(gridFor(recorded, 1, 8).includes(6.5));
});

const single = (start: number, bpm: number): TempoMap => ({ sections: [section(start, bpm, 4)], tracked: [], edited: false });
/** Beats that slow down a little, with the third one starting a bar. */
const swaying: TempoMap = { sections: [{ ...section(1.02, 120, 4), tracked: true }], tracked: [0, 0.5, 1.02, 1.54, 2.08, 2.62, 3.18, 3.74, 4.32], edited: false };

test('the tempo given by the listener always wins', () => {
  assert.equal(withTempo(single(1, 90), 91).sections[0]!.bpm, 90);
  assert.equal(withTempo(single(1, 180), 91).sections[0]!.bpm, 90);
  assert.equal(withTempo(single(1, 90), 131).sections[0]!.bpm, 131);
  assert.equal(withTempo(swaying, 60).sections[0]!.tracked, true);
  assert.equal(withTempo(map, 200), map);
});

test('stretches are joined where they touch', () => {
  const ranges = addRange(addRange([{ start: 0, end: 5 }], { start: 10, end: 15 }), { start: 20, end: 25 });
  assert.equal(ranges.length, 3);
  assert.deepEqual(addRange(ranges, { start: 5, end: 12 }), [{ start: 0, end: 15 }, { start: 20, end: 25 }]);
  assert.ok(covers(ranges, { start: 11, end: 15 }) && !covers(ranges, { start: 4, end: 11 }) && !covers([], { start: 0, end: 1 }));
});
