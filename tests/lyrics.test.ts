import test from 'node:test';
import assert from 'node:assert/strict';
import { lineAt, passages, toLines, type Word } from '../src/lyrics.ts';

const RATE = 1000;
/** Noise during the given seconds, near silence elsewhere. */
const sound = (length: number, ...sung: [number, number][]) => Float32Array.from({ length: length * RATE }, (_, i) =>
  (sung.some(([a, b]) => i >= a * RATE && i < b * RATE) ? 0.3 : 0.001) * Math.sin(i * 0.7));
const near = (got: [number, number][], want: [number, number][]) => {
  assert.equal(got.length, want.length, JSON.stringify(got));
  got.flat().forEach((v, i) => assert.ok(Math.abs(v - want.flat()[i]!) < 0.41, JSON.stringify(got)));
};

test('only sung passages are listened to', () => {
  near(passages(sound(60, [10, 14], [15, 20], [40, 45]), RATE), [[10, 20], [40, 45]]);
  assert.deepEqual(passages(new Float32Array(5000), RATE), []);
});

test('long passages are cut in the pause, none is longer than the model allows', () => {
  near(passages(sound(50, [0, 22], [23, 48]), RATE), [[0, 22], [23, 48]]);
  const parts = passages(sound(100, [0, 100]), RATE);
  assert.ok(parts.every(([a, b]) => b - a < 30));
  assert.ok(parts[0]![0] === 0 && parts.at(-1)![1] === 100);
});

const words = (text: string, start = 0, each = 0.3): Word[] => text.split(' ').map((w, i) => ({ text: ` ${w}`, start: start + i * each, end: start + (i + 1) * each }));

test('lines break at pauses, sentences and commas, but not within words', () => {
  const lines = toLines([...words('Hello there. How are you'), ...words('after a pause, short comma and then a longer one, next', 5)]);
  assert.deepEqual(lines.map((l) => l.text), ['Hello there.', 'How are you', 'after a pause, short comma', 'and then a longer one', 'next']);
  assert.equal(lines[2]!.start, 5);
  assert.ok(toLines(words('word '.repeat(40).trim())).every((l) => l.text.length > 30 && l.text.length <= 52));
  const joined = toLines([{ text: ' un', start: 0, end: 1 }, { text: 'believable', start: 1, end: 2 }]);
  assert.deepEqual(joined, [{ start: 0, end: 2, text: 'unbelievable' }]);
});

test('capitals start a line, but for "I" and in German', () => {
  const sung = words('please don\'t stand over here Act like you care when I know So do I');
  assert.deepEqual(toLines(sung, true).map((l) => l.text), ['please don\'t stand over here', 'Act like you care when I know', 'So do I']);
  assert.equal(toLines(words('ich sehe den Mond und Sterne'))[0]!.text, 'ich sehe den Mond und Sterne');
});

test('odd timestamps and sounds without words do no harm', () => {
  const lines = toLines([{ text: ' One.', start: 5, end: NaN }, { text: ' Two.', start: 3, end: 4 }, { text: ' ♪', start: 8, end: 9 }]);
  assert.deepEqual(lines, [{ start: 5, end: 5, text: 'One.' }, { start: 5, end: 5, text: 'Two.' }]);
});

test('the current line is known, except in long breaks', () => {
  const lines = [{ start: 1, end: 3, text: 'a' }, { start: 3.5, end: 5, text: 'b' }];
  assert.deepEqual([0, 0.9, 3.2, 3.4, 6, 9].map((t) => lineAt(lines, t)), [-1, 0, 0, 1, 1, -1]);
});
