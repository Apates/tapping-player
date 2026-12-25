import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cardName, imitated, gains, nameFromFile, newStem } from '../src/stems.ts';

const RATE = 48000;
const g = globalThis as any;

test('solo overrules mute, and volume is quadratic', () => {
  const stems = [newStem('Vocals'), { ...newStem('Drums'), muted: true }, { ...newStem('Bass'), volume: 0.5 }];
  assert.deepEqual(gains(stems), [1, 0, 0.25]);
  stems[1]!.solo = true;
  assert.deepEqual(gains(stems), [0, 1, 0]);
});

test('stems are named after what their files contain', () => {
  assert.equal(nameFromFile('My Song (vocals).wav'), 'Vocals');
  assert.equal(nameFromFile('Bass Song_drum.mp3'), 'Drums');
  assert.equal(nameFromFile('02 Click.flac'), '02 Click');
});

/** Runs the real stretch worklet with our mixer and measures how much of each stem's tone comes out. */
test('the worklet mixes stems by their gains, and still plays plain recordings', async () => {
  let Processor: any;
  g.sampleRate = RATE;
  g.currentTime = 0;
  g.AudioWorkletProcessor = class { port = { onmessage: null as any, postMessage() {} }; };
  g.registerProcessor = (_: string, c: any) => { Processor = c; };
  // @ts-ignore: plain JavaScript, as the browser loads it untouched
  await import('../src/stems.worklet.js');
  const dir = mkdtempSync(join(tmpdir(), 'stretch-'));
  const file = join(dir, 'stretch.mjs');
  writeFileSync(file, readFileSync(new URL('../node_modules/signalsmith-stretch/SignalsmithStretch.mjs', import.meta.url)));
  await import(file);
  rmSync(dir, { recursive: true });
  assert.equal(Processor.parameterDescriptors[7].name, 'stem7');

  const p = new Processor({ numberOfOutputs: 1, outputChannelCount: [2] });
  while (!p.wasmReady) await new Promise((r) => setTimeout(r, 5));
  const call = (method: string, ...args: any[]) => p.port.onmessage({ data: [0, method, ...args] });
  const tone = (hz: number) => Int16Array.from({ length: RATE * 8 }, (_, i) => 8000 * Math.sin(2 * Math.PI * hz * i / RATE));
  const silence = new Int16Array(RATE * 8);
  let n = 0;
  /** Plays for half a second and returns the level of both tones left and right. */
  const levels = (parameters: Record<string, number[]>) => {
    const out = [new Float32Array(RATE / 2), new Float32Array(RATE / 2)];
    for (let i = 0; i + 128 <= RATE / 2; i += 128, n += 128) {
      g.currentTime = n / RATE;
      p.process([], [out.map((o) => o.subarray(i, i + 128))], parameters);
    }
    return out.flatMap((o) => [440, 1000].map((hz) => {
      let re = 0, im = 0;
      for (let i = RATE / 4; i < RATE / 2; i++) { re += o[i]! * Math.cos(2 * Math.PI * hz * i / RATE); im += o[i]! * Math.sin(2 * Math.PI * hz * i / RATE); }
      return +(Math.hypot(re, im) / (RATE / 8) / (8000 / 32768)).toFixed(1);
    }));
  };
  // The first stem sounds on the left only, the second on both sides.
  call('addBuffers', [tone(440), silence, tone(1000), tone(1000)]);
  call('schedule', { active: true, output: 0, input: 1, rate: 1 });
  assert.deepEqual(levels({ stem0: [1], stem1: [1] }), [1, 1, 0, 1]);
  assert.deepEqual(levels({ stem0: [0], stem1: [1] }), [0, 1, 0, 1]);
  assert.deepEqual(levels({ stem0: [1], stem1: [0.5] }), [1, 0.5, 0, 0.5]);
  call('dropBuffers');
  const plain = Float32Array.from(tone(440), (v) => v / 32768);
  call('addBuffers', [plain, plain.slice()]);
  assert.deepEqual(levels({ stem0: [0], stem1: [0] }), [1, 0, 1, 0]);
});

test('imitated graphics cards are recognised, real and unnamed ones are not', () => {
  assert.ok(imitated({ vendor: 'google', architecture: 'swiftshader' }));
  assert.ok(imitated({ vendor: 'x', isFallbackAdapter: true }));
  assert.ok(!imitated({ vendor: 'nvidia', architecture: 'ampere' }) && !imitated({ vendor: '', architecture: '' }) && !imitated(undefined));
  assert.deepEqual([cardName({ vendor: 'nvidia', architecture: 'ampere' }), cardName({ vendor: '' }), cardName(undefined)], ['nvidia ampere', '', '']);
});
