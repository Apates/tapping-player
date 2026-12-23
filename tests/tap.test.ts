import test from 'node:test';
import assert from 'node:assert/strict';
import { readable, Taps } from '../src/tap.ts';

/** Repeatable unevenness of about ±25 ms. */
const uneven = (i: number) => 0.025 * Math.sin(i * 12.9898) ;
const tap = (taps: Taps, bpm: number, count: number, from = 0, skip: number[] = []) => {
  const results = [];
  for (let i = 0; i < count; i++) if (!skip.includes(i)) results.push(taps.add(from + (i * 60) / bpm + uneven(i)));
  return results;
};

test('the tempo settles the longer one taps', () => {
  const results = tap(new Taps(), 128, 60);
  assert.deepEqual(results.slice(0, 3), [null, null, null]);
  const off = results.slice(3).map((r) => Math.abs(60 / r!.period - 128));
  assert.ok(Math.max(...off.slice(12)) < 1);
  assert.ok(Math.max(...off.slice(36)) < 0.15, `${off.slice(36)}`);
  const shown = new Set(results.slice(40).map((r) => readable(60 / r!.period, r!.error)));
  assert.ok(shown.size <= 3, [...shown].join());
  assert.ok(Math.abs(results.at(-1)!.first) < 0.015);
});

test('missed taps do no harm', () => {
  const last = tap(new Taps(), 128, 40, 0, [7, 19, 20]).at(-1)!;
  assert.ok(Math.abs(60 / last.period - 128) < 0.3);
});

test('a pause or another tempo starts over', () => {
  const taps = new Taps();
  tap(taps, 120, 20);
  assert.equal(taps.add(30), null);
  tap(taps, 100, 20, 60);
  const last = tap(taps, 150, 12, 60 + 20 * 0.6).at(-1)!;
  assert.ok(Math.abs(60 / last.period - 150) < 2, `${60 / last.period}`);
});
