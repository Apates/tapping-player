import test from 'node:test';
import assert from 'node:assert/strict';
import { lineAt, passages, placed, replaceLines, rewrite, toLines, within, wordAt, type Word } from '../src/lyrics.ts';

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
  assert.deepEqual(lines.map((l) => l.text), ['Hello there.', 'How are you', 'after a pause', 'short comma and then a longer one, next']);
  assert.equal(lines[2]!.start, 5);
  assert.ok(toLines(words('word '.repeat(40).trim())).every((l) => l.text.length > 30 && l.text.length <= 52));
  const joined = toLines([{ text: ' un', start: 0, end: 1 }, { text: 'believable', start: 1, end: 2 }]);
  assert.deepEqual(joined.map((l) => [l.start, l.end, l.text, l.words!.length]), [[0, 2, 'unbelievable', 1]]);
});

test('capitals start a line, but for "I" and in German', () => {
  const sung = words('please don\'t stand over here Act like you care when I know So do I');
  assert.deepEqual(toLines(sung, true).map((l) => l.text), ['please don\'t stand over here', 'Act like you care when I know', 'So do I']);
  assert.equal(toLines(words('ich sehe den Mond und Sterne'))[0]!.text, 'ich sehe den Mond und Sterne');
});

test('odd timestamps and sounds without words do no harm', () => {
  const lines = toLines([{ text: ' One.', start: 5, end: NaN }, { text: ' Two.', start: 3, end: 4 }, { text: ' ♪', start: 8, end: 9 }, { text: ' 🎵', start: 10, end: 20 }]);
  assert.deepEqual(lines.map((l) => [l.start, l.end, l.text]), [[5, 5, 'One.'], [5, 5, 'Two.']]);
});

test('the current line is known, except in long breaks', () => {
  const lines = [{ start: 1, end: 3, text: 'a' }, { start: 3.5, end: 5, text: 'b' }];
  assert.deepEqual([0, 0.9, 3.1, 3.4, 6, 9].map((t) => lineAt(lines, t)), [-1, 0, 0, 1, 1, -1]);
});

/** Beats at 120 BPM in 4/4, with the first bar at `first`. */
const beatsFrom = (first: number) => {
  const times = Array.from({ length: 80 }, (_, i) => first + i / 2);
  return { times, accents: new Set(times.flatMap((_, i) => (i % 4 ? [] : [i]))) };
};

test('lines follow the bars', () => {
  // Evenly sung without any pause, so only the bars tell where phrases start.
  const sung = words('one two three four five six seven eight '.repeat(4).trim(), 0, 0.25);
  for (const shift of [0, 0.5, 1]) {
    const lines = toLines(sung, false, beatsFrom(shift));
    assert.ok(lines.length > 2);
    for (const l of lines.slice(1)) {
      const at = ((l.start - shift) % 2 + 2) % 2;
      assert.ok(at < 0.01 || at >= 1.5, `bars from ${shift}, line at ${l.start}`);
    }
  }
});

test('words add up to their line', () => {
  for (const l of toLines([...words('Hello there, how are you today, my friend,'), ...words('and so on', 9)])) {
    assert.equal(l.words!.map((w) => w.text).join(''), l.text);
    assert.deepEqual([l.words![0]!.start, l.words!.at(-1)!.end], [l.start, l.end]);
  }
});

test('Chinese and Japanese can be divided, too', () => {
  const lines = toLines([...'春夏秋冬'.repeat(20)].map((text, i) => ({ text, start: i * 0.3, end: (i + 1) * 0.3 })));
  assert.ok(lines.length > 1 && lines.every((l) => l.text.length < 60));
});

test('the current word is known', () => {
  const line = toLines(words('one two three', 2, 1))[0]!;
  assert.deepEqual([1, 1.8, 2, 2.8, 3.5, 9].map((t) => wordAt(line, t)), [-1, 0, 0, 1, 1, 2]);
  assert.equal(wordAt({ start: 0, end: 1, text: 'by hand' }, 0.5), -1);
});

test('corrected lines keep the time of their words', () => {
  const line = toLines(words('one two three four', 0, 1))[0]!;
  const times = (text: string) => {
    const changed = rewrite(line, text);
    assert.equal(changed.words!.map((w) => w.text).join(''), text);
    return changed.words!.map((w) => w.start);
  };
  assert.deepEqual(times('one too three four'), [0, 1, 2, 3]);
  assert.deepEqual(times('one a b three four'), [0, 1, 1.5, 2, 3]);
  assert.deepEqual(times('one four'), [0, 3]);
  assert.deepEqual(times('one two three four more'), [0, 1, 2, 3, 4]);
  assert.deepEqual(times('new one two three four'), [0, 0, 1, 2, 3]);
  assert.ok(!('words' in rewrite({ start: 0, end: 1, text: 'a' }, 'b')));
});

test('nothing after a loop lights up', () => {
  const lines = toLines([...words('one two three.', 0, 1), ...words('four five six.', 3, 1)]);
  const loop = { start: 0, end: 3 };
  assert.deepEqual([lineAt(lines, 2.9), lineAt(lines, 2.9, loop), lineAt(lines, 0, loop)], [1, 0, 0]);
  // A loop may also end within a line.
  assert.deepEqual([wordAt(lines[0], 1.9), wordAt(lines[0], 1.9, { start: 0, end: 2 })], [2, 1]);
  // Paused behind the loop, it does not matter.
  assert.equal(lineAt(lines, 3.5, loop), 1);
});

test('words invented for the silence after a passage are left out', () => {
  const heard = (...w: [string, number, number | null][]) => w.map(([text, start, end]) => ({ text, timestamp: [start, end] as [number, number | null] }));
  const texts = (words: Word[]) => words.map((w) => w.text);
  assert.deepEqual(placed(heard([' real', 1, 2], [' end', 9, 30]), [100, 110]), [{ text: ' real', start: 101, end: 102 }, { text: ' end', start: 109, end: 110 }]);
  assert.deepEqual(texts(placed(heard([' real', 1, 2], [' Thank', 9.8, 14], [' you', 14, 20]), [100, 110])), [' real']);
  assert.deepEqual(texts(placed(heard([' real', 1, 9], [' Thank', 12, 14], [' you', 14, null]), [100, 110])), [' real']);
  assert.deepEqual(placed([], [0, 5]), []);
});

test('lyrics of a loop replace only what is sung there', () => {
  const line = (text: string, start: number) => toLines(words(text, start, 1))[0]!;
  const lines = [line('one two three four', 0.2), line('five six', 5), { start: 8, end: 9, text: 'by hand' }, line('ten eleven', 12)];
  const replaced = replaceLines(lines, [line('new words', 2.2), line('more', 8)], { start: 2, end: 10 });
  assert.deepEqual(replaced.map((l) => [l.start, l.text]), [[0.2, 'one two'], [2.2, 'new words'], [8, 'more'], [12, 'ten eleven']]);
  // A loop within a line leaves both ends.
  assert.deepEqual(replaceLines(lines.slice(0, 1), [line('X', 1.1)], { start: 1, end: 3 }).map((l) => l.text), ['one', 'X', 'four']);
  assert.equal(replaceLines(lines, [], { start: 10, end: 11 })[0], lines[0]);
  // Words on a beat are timed slightly late, on either edge.
  assert.deepEqual([2, 2.2, 10, 10.2].map((t) => within(t, { start: 2, end: 10 })), [false, true, true, false]);
});
