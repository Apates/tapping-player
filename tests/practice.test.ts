import test from 'node:test';
import assert from 'node:assert/strict';
import { isZip, pack, unpack, zip } from '../src/practice.ts';
import { newStem } from '../src/stems.ts';
import type { Track } from '../src/store.ts';

const bytes = (...v: number[]) => new Uint8Array(v).buffer;
const track: Track = {
  id: 'x', added: 1, name: 'Süßer Song', rate: 0.7, checkpoints: [{ id: 'a', name: 'Intro', time: 2 }], loop: { start: 2, end: 4 }, loopFrom: 'a',
  tempo: { sections: [{ start: 0, bpm: 100, beatsPerBar: 4, unit: 4, tracked: false }], tracked: [], edited: true },
  lyrics: [{ start: 1, end: 2, text: 'Grüße' }],
  stems: [{ ...newStem('Vocals'), muted: true }, newStem('Rest')],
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
  const bad = { ...track, lyrics: [{ text: 5 }], rate: 90, loop: { start: 5, end: 1 }, checkpoints: [{ time: 'x' }], tempo: { sections: [], tracked: [] } } as unknown as Track;
  const { settings, stems } = unpack(await pack(bad, bytes(1), [bytes(4)]).arrayBuffer());
  assert.deepEqual(settings, { name: 'Süßer Song', rate: 1, loop: null, loopFrom: null, checkpoints: [], tempo: null });
  assert.equal(stems.length, 0);
});

test('other archives are refused', async () => {
  const other = await zip([{ name: 'a.txt', data: new Uint8Array(3) }]).arrayBuffer();
  assert.throws(() => unpack(other), /not a practice file/);
  assert.throws(() => unpack(other.slice(0, 40)), /incomplete/);
});
