import test from 'node:test';
import assert from 'node:assert/strict';
import { Waveform, type Scene } from '../src/waveform.ts';

test('scrolling moves the waveform as one rigid picture, without changing any bar', () => {
  for (const ratio of [1, 1.25, 2, 3]) {
    (globalThis as any).devicePixelRatio = ratio;
    let bars: { x: number; h: number }[] = [];
    let fill = '';
    const context = {
      clearRect() { bars = []; }, fillText() {}, measureText: () => ({ width: 0 }), font: '', globalAlpha: 1,
      set fillStyle(v: string) { fill = v; },
      fillRect(x: number, _y: number, _w: number, h: number) { if (fill === 'A' || fill === 'W') bars.push({ x, h }); },
    };
    const canvas = { clientWidth: 390, clientHeight: 170, width: 0, height: 0, getContext: () => context };
    const wave = new Waveform(canvas as any, true);
    const peaks = Float32Array.from({ length: 3000 }, (_, i) => Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1);
    const colors = { accent: 'A', wave: 'W', text: 'T', muted: 'M', loop: 'L', mark: 'K', change: 'C' };
    let previous: typeof bars | null = null;
    for (let f = 0; f < 200; f++) {
      const scene: Scene = { duration: 30, position: 10 + f * 0.0117, peaks, beats: [], sections: [], accents: new Set(), loop: null, chords: [], checkpoints: [] };
      wave.draw(scene, colors);
      if (previous) {
        const before = previous, now = bars;
        // The left-most bar may have scrolled out; everything else must match after one common shift.
        const skip = [0, 1].find((k) => before.slice(k, k + 40).every((b, i) => b.h === now[i]!.h));
        assert.notEqual(skip, undefined, `bars changed height at frame ${f}, ratio ${ratio}`);
        const shifts = new Set(before.slice(skip!, skip! + 40).map((b, i) => b.x - now[i]!.x));
        assert.equal(shifts.size, 1);
      }
      previous = bars;
    }
  }
});

test('checkpoints and tempo changes are grabbed at the top to snap and at the bottom to move freely', () => {
  (globalThis as any).devicePixelRatio = 1;
  const box = { left: 0, top: 100, width: 400, height: 200, bottom: 300 };
  const canvas = { clientWidth: 400, getBoundingClientRect: () => box };
  const a = { id: 'a', name: 'A', time: 10 }, b = { id: 'b', name: 'B', time: 10.2 };
  const scene: Scene = { duration: 30, position: 10, peaks: new Float32Array(), beats: [], sections: [], accents: new Set(), loop: null, chords: [], checkpoints: [a, b] };
  const wave = new Waveform(canvas as any, true);
  assert.deepEqual(wave.handleAt(scene, 203, 105), { target: a, time: 10, free: false });
  assert.deepEqual(wave.handleAt(scene, 203, 295), { target: a, time: 10, free: true });
  assert.equal(wave.handleAt(scene, 214, 105)?.target, b);
  assert.equal(wave.handleAt(scene, 200, 200), null);
  assert.equal(wave.handleAt(scene, 150, 105), null);
  // In the same place, both can still be grabbed: tempo changes sit below checkpoints at either end.
  const section = { bpm: 120, beatsPerBar: 4, unit: 4, tracked: false };
  const both = { ...scene, sections: [{ ...section, start: 0 }, { ...section, start: 10 }] };
  assert.deepEqual([108, 129, 274, 294].map((y) => wave.handleAt(both, 200, y)).map((h) => [h!.target, h!.free]), [[a, false], [1, false], [a, true], [1, true]]);
  // Chords take up the space below the waveform, so the checkpoint's lower handle moves up.
  const sung = { ...scene, chords: [{ start: 0, name: 'C' }] };
  assert.deepEqual([wave.handleAt(sung, 200, 268)?.free, wave.handleAt(sung, 200, 295)], [true, null]);
  assert.equal(new Waveform(canvas as any, false).handleAt(scene, 200, 105), null);
});
