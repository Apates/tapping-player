import test from 'node:test';
import assert from 'node:assert/strict';
import { isZip, pack, unpack, zip } from '../src/practice.ts';
import { newStem } from '../src/stems.ts';
import type { Track } from '../src/store.ts';

const bytes = (...v: number[]) => new Uint8Array(v).buffer;
const track: Track = {
  id: 'x', added: 1, name: 'Süßer Song', rate: 0.7, transpose: -3, checkpoints: [{ id: 'a', name: 'Intro', time: 2 }], loop: { start: 2, end: 4 }, loopFrom: 'a',
  tempo: { sections: [{ start: 0, bpm: 100, beatsPerBar: 4, unit: 4, tracked: false }], tracked: [], edited: true },
  lyrics: [{ start: 1, end: 2, text: 'Grüße' }, { start: 3, end: 5, text: 'an alle', words: [{ text: 'an', start: 3, end: 4 }, { text: ' alle', start: 4, end: 5 }] }],
  stems: [{ ...newStem('Vocals'), muted: true }, newStem('Rest')], separated: [{ start: 2, end: 4 }],
};

test('a practice file brings everything back', async () => {
  const file = await pack(track, bytes(1, 2, 3), [bytes(4), bytes(5, 6)]).arrayBuffer();
  assert.ok(isZip(file));
  const { settings, audio, stems } = unpack(file);
  const { id: _, added: __, ...want } = track;
  assert.deepEqual(settings, want);
  assert.deepEqual([audio, ...stems].map((b) => [...new Uint8Array(b)]), [[1, 2, 3], [4], [5, 6]]);
});

test('senseless settings are left out', async () => {
  const bad = { ...track, lyrics: [{ text: 5 }], rate: 90, transpose: 40, loop: { start: 5, end: 1 }, checkpoints: [{ time: 'x' }], tempo: { sections: [], tracked: [] } } as unknown as Track;
  const { settings, stems } = unpack(await pack(bad, bytes(1), [bytes(4)]).arrayBuffer());
  assert.deepEqual(settings, { name: 'Süßer Song', rate: 1, loop: null, loopFrom: null, checkpoints: [], tempo: null });
  assert.equal(stems.length, 0);
});

test('other archives are refused', async () => {
  const other = await zip([{ name: 'a.txt', data: new Uint8Array(3) }]).arrayBuffer();
  assert.throws(() => unpack(other), /not a practice file/);
  assert.throws(() => unpack(other.slice(0, 40)), /incomplete/);
});

test('chords and key are carried along, nonsense is not', () => {
  const read = async (extra: object) => unpack(await pack({ ...{ id: 'x', name: 'Song', added: 1, tempo: null, checkpoints: [], loop: null, loopFrom: null, rate: 1 }, ...extra } as Track, new ArrayBuffer(4), []).arrayBuffer()).settings;
  return (async () => {
    const chords = [{ start: 0, name: '' }, { start: 2, name: 'F#m7/A' }], key = { root: 6, minor: true };
    const good = await read({ chords, key });
    assert.deepEqual([good.chords, good.key], [chords, key]);
    const bad = await read({ chords: [{ start: 0, name: 'nonsense' }], key: { root: 12, minor: false } });
    assert.ok(!('chords' in bad) && !('key' in bad));
  })();
});

test('what chords are chosen from is carried along, unless it is damaged', async () => {
  const track = { id: 'x', name: 'Song', added: 1, tempo: null, checkpoints: [], loop: null, loopFrom: null, rate: 1, fixed: [{ start: 1, end: 2, name: 'Am' }], chordLevel: 3 } as Track;
  const read = async (times: number[], length: number) => unpack(await pack(track, new ArrayBuffer(4), [], { times, sums: new Float32Array(length).fill(-1.5) }).arrayBuffer());
  const good = await read([0, 0.5], 200);
  assert.deepEqual([good.heard!.times, good.heard!.sums.length, good.heard!.sums[199]], [[0, 0.5], 200, -1.5]);
  assert.deepEqual([good.settings.fixed, good.settings.chordLevel], [track.fixed, 3]);
  assert.equal((await read([0, 0.5], 150)).heard, null);
});
