import test from 'node:test';
import assert from 'node:assert/strict';
import { BINS, chordAt, clean, CHORD_RATE, combine, correct, decode, findKey, fits, fix, HEADS, HOP, keyName, known, LEVELS, listen, only, parse, pretty, replaceChords, respell, scale, summarise, toChords, transpose, transposeKey, unfix, type Scores } from '../src/chords.ts';

const frame = (time: number) => Math.round(time * CHORD_RATE / HOP);
/** Log probabilities that favour the given classes (triad, bass, seventh) from the given times on. */
function scores(length: number, ...parts: [time: number, triad: number, bass: number, seventh?: number][]): Scores {
  const frames = frame(length);
  return HEADS.map((size, h) => Float32Array.from({ length: frames * size }, (_, i) => {
    const part = parts.findLast(([time]) => frame(time) <= Math.floor(i / size))!;
    return Math.log(i % size === (h < 3 ? part[h + 1] ?? 0 : 0) ? 0.9 : 0.1 / size);
  }));
}
const times = Array.from({ length: 16 }, (_, i) => i * 0.5), bars = new Set([0, 4, 8, 12]);
const named = (s: Scores, beats = times, accents = bars) => toChords(decode(summarise(s, beats), beats, accents), 8).chords;

test('chords change on beats, preferably on the first of a bar', () => {
  // C, then A minor slightly late, then G7 (major triad and minor seventh).
  const s = scores(8, [0, 1, 1], [2.1, 22, 10], [4, 8, 8, 2]);
  assert.deepEqual(named(s), [{ start: 0, name: 'C' }, { start: 2, name: 'Am' }, { start: 4, name: 'G7' }]);
  const free = named(s, [], new Set());
  assert.deepEqual(free.map((c) => c.name), ['C', 'Am', 'G7']);
  assert.ok(Math.abs(free[1]!.start - 2.1) < 0.06);
});

test('a short disturbance is not a chord, silence is not one either', () => {
  assert.deepEqual(named(scores(8, [0, 1, 1], [3, 5, 5], [3.05, 1, 1])).map((c) => c.name), ['C']);
  assert.deepEqual(named(scores(8, [0, 0, 0], [4, 1, 1])), [{ start: 0, name: '' }, { start: 4, name: 'C' }]);
});

test('bass notes are written behind a slash', () => assert.deepEqual(named(scores(8, [0, 1, 5])).map((c) => c.name), ['C/E']));

test('the spectrogram is heard in overlapping parts, and every frame counts once', async () => {
  for (const frames of [1, 99, 100, 101, 250, 777, 1000]) {
    const spectrogram = Float32Array.from({ length: frames * BINS }, (_, i) => Math.floor(i / BINS));
    // Gives back the number of each frame, which is what the first bin holds.
    const run = async (x: Float32Array, count: number) => {
      assert.ok(count <= 400 && x.length === count * BINS);
      return HEADS.map((size) => Float32Array.from({ length: count * size }, (_, i) => Math.exp(-x[Math.floor(i / size) * BINS]! / 100)));
    };
    let last = 0;
    const out = await listen(spectrogram, run, (done) => { assert.ok(done > last); last = done; }, 400);
    assert.equal(last, 1);
    HEADS.forEach((size, h) => out[h]!.forEach((v, i) => assert.ok(Math.abs(-v * 100 - Math.floor(i / size)) < 0.01)));
  }
});

const song = (...names: string[]) => names.map((name, i) => ({ start: i * 2, name }));
const key = (...names: string[]) => { const k = findKey(song(...names), names.length * 2); return k && keyName(k); };

test('the key follows from the chords', () => {
  assert.equal(key('C', 'G', 'Am', 'F'), 'C major');
  assert.equal(key('Am', 'Dm', 'E7', 'Am'), 'A minor');
  assert.equal(key('Eb', 'Bb', 'Cm', 'Ab'), 'Eb major');
  assert.equal(key('', ''), null);
});

test('notes are named as usual in the key', () => {
  assert.equal(respell('Gbm7/Db', { root: 9, minor: false }), 'F#m7/C#');
  assert.equal(respell('A#7', { root: 5, minor: false }), 'Bb7');
  assert.deepEqual(scale({ root: 5, minor: false }), ['F', 'G', 'A', 'Bb', 'C', 'D', 'E']);
  assert.deepEqual(scale({ root: 6, minor: false }), ['F#', 'G#', 'A#', 'B', 'C#', 'D#', 'E#']);
  assert.deepEqual(scale({ root: 0, minor: true }), ['C', 'D', 'Eb', 'F', 'G', 'Ab', 'Bb']);
  // Every key uses each letter once, and at most one sign per note.
  for (let root = 0; root < 12; root++) for (const minor of [false, true]) {
    const notes = scale({ root, minor });
    assert.equal(new Set(notes.map((n) => n[0])).size, 7);
    assert.ok(notes.every((n) => n.length <= 2), notes.join(' '));
  }
  assert.equal(pretty('Bbm7b5/F#'), 'B♭m7♭5/F♯');
});

test('chords typed by hand are tidied up or refused', () => {
  const typed = { 'f#m7': 'F#m7', 'bb/d': 'Bb/D', 'Amin': 'Am', 'C-7': 'Cm7', 'GM7': 'Gmaj7', 'B°': 'Bdim', 'E♭': 'Eb', 'C7#9': 'C7#9', ' Am ': 'Am' };
  for (const [text, name] of Object.entries(typed)) assert.equal(clean(text), name);
  for (const text of ['', 'hello', 'H', 'C E', 'C/x']) assert.equal(clean(text), null, text);
  assert.equal(parse('C7#9')!.notes, null);
});

test('the current chord is known', () => {
  assert.deepEqual([0, 1.9, 2, 9].map((t) => chordAt(song('C', 'G'), t)), [0, 0, 1, 1]);
});

test('fewer or more chords can be chosen from the same sounds', () => {
  // Less certain than in the other tests, or every change would be beyond doubt.
  const heard = summarise(scores(8, [0, 1, 1], [3, 22, 10], [3.5, 1, 1], [4, 8, 8]).map((h) => h.map((v) => v / 10)), times);
  const counts = LEVELS.map((costs) => decode(heard, times, bars, costs).length);
  assert.ok(counts.every((n, i) => !i || n >= counts[i - 1]!), String(counts));
  assert.ok(counts[4]! > counts[0]!, String(counts));
});

test('it is noticed when the beats no longer fit', () => {
  const heard = summarise(scores(8, [0, 1, 1]), times);
  assert.ok(fits(heard, times));
  assert.ok(fits(heard, times.map((t) => t + 0.01)));
  assert.ok(!fits(heard, times.map((t) => t + 0.2)));
  assert.ok(!fits(heard, times.filter((_, i) => i % 2 === 0)));
  assert.ok(!fits(heard, []));
});

test('corrections stay when chords are chosen again', () => {
  const chords = [{ start: 0, name: 'C' }, { start: 2, name: 'Am' }, { start: 4, name: 'F' }, { start: 6, name: 'G' }];
  const names = (c: { start: number; name: string }[]) => c.map((x) => `${x.start}${x.name}`).join(' ');
  assert.equal(names(correct(chords, [{ start: 2, end: 4, name: 'Am7' }], 8)), '0C 2Am7 4F 6G');
  // Within a chord, which goes on afterwards; across several; and up to the end.
  assert.equal(names(correct(chords, [{ start: 0.5, end: 1, name: 'E' }], 8)), '0C 0.5E 1C 2Am 4F 6G');
  assert.equal(names(correct(chords, [{ start: 1, end: 5, name: 'E' }], 8)), '0C 1E 5F 6G');
  assert.equal(names(correct(chords, [{ start: 6, end: 8, name: 'E' }], 8)), '0C 2Am 4F 6E');
  // A removed chord is taken over by the one before it.
  assert.equal(names(correct(chords, [{ start: 2, end: 4, name: 'C' }], 8)), '0C 4F 6G');
  const all = fix(fix([], { start: 0, end: 4, name: 'C' }), { start: 1, end: 2, name: 'D' });
  assert.deepEqual(all.map((f) => [f.start, f.end, f.name]), [[0, 1, 'C'], [1, 2, 'D'], [2, 4, 'C']]);
});

test('transposed chords are named in the key they end up in', () => {
  const g = { root: 7, minor: false }, up = transposeKey(g, 1), down = transposeKey(g, -2);
  assert.deepEqual([keyName(up), keyName(down), keyName(transposeKey(g, -12))], ['Ab major', 'F major', 'G major']);
  assert.deepEqual(['G', 'D/F#', 'Em7', ''].map((c) => transpose(c, 1, up)), ['Ab', 'Eb/G', 'Fm7', '']);
  assert.equal(transpose('Cadd9', -1, null), 'Badd9');
  assert.equal(transpose('A#', 0, up), 'A#');
  // What is typed while transposed is kept as in the recording.
  for (let n = -12; n <= 12; n++) assert.equal(transpose(transpose('F#m7/C#', n, transposeKey(g, n)), -n, g), 'F#m7/C#');
});

test('chords of a loop are found on their own and join the others', () => {
  const heard = summarise(scores(8, [0, 1, 1], [2, 22, 10], [4, 8, 8], [6, 1, 1]), times);
  const choose = (h: typeof heard) => toChords(decode(h, times, bars), 8).chords;
  const all = choose(heard), loop = { start: 2.1, end: 5.9 }, part = only(heard, loop, 8);
  assert.deepEqual(known(heard, 8), [{ start: 0, end: 8 }]);
  // To the nearest beat.
  const [range] = known(part, 8);
  assert.deepEqual(known(part, 8), [{ start: 2, end: 6 }]);
  assert.deepEqual(choose(part).map((c) => [c.start, c.name]), [[0, ''], [2, 'Am'], [4, 'G'], [6, '']]);
  assert.deepEqual(replaceChords([], choose(part), range!, 8), [{ start: 2, name: 'Am' }, { start: 4, name: 'G' }, { start: 6, name: '' }]);
  assert.deepEqual(replaceChords([{ start: 0, name: 'F' }, { start: 5, name: 'D' }, { start: 7, name: 'E' }], choose(part), range!, 8).map((c) => [c.start, c.name]),
    [[0, 'F'], [2, 'Am'], [4, 'G'], [6, 'D'], [7, 'E']]);
  assert.deepEqual(replaceChords([{ start: 0, name: 'F' }], all, { start: 0, end: 8 }, 8), all);
  // Listening to the rest later gives the same as listening to everything at once.
  const both = combine(part, only(heard, { start: 0, end: 2 }, 8));
  assert.deepEqual(known(both, 8), [{ start: 0, end: 6 }]);
  assert.deepEqual(combine(both, only(heard, { start: 6, end: 8 }, 8)).sums, heard.sums);
  assert.equal(combine({ times: [0, 1], sums: heard.sums }, part), part);
  assert.deepEqual(known(only(heard, { start: 3.05, end: 3.15 }, 8), 8), [{ start: 3, end: 3.5 }]);
  assert.deepEqual(unfix([{ start: 0, end: 3, name: 'C' }, { start: 5, end: 7, name: 'D' }], range!), [{ start: 0, end: 2, name: 'C' }, { start: 6, end: 7, name: 'D' }]);
});
