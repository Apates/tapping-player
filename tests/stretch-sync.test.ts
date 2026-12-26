/** Runs the real stretch worklet outside a browser and checks that what it plays lines up with our clicks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clicksBetween, type Segment } from '../src/transport.ts';

const RATE = 48000;
const g = globalThis as any;

async function makeProcessor() {
  let Processor: any;
  g.sampleRate = RATE;
  g.currentTime = 0;
  g.AudioWorkletProcessor = class {
    port = { onmessage: null as any, sent: [] as any[], postMessage(m: any) { this.sent.push(m); } };
  };
  g.registerProcessor = (_: string, c: any) => { Processor = c; };
  // Import a copy, since the module registers itself on load.
  const dir = mkdtempSync(join(tmpdir(), 'stretch-'));
  const file = join(dir, 'stretch.mjs');
  writeFileSync(file, readFileSync(new URL('../node_modules/signalsmith-stretch/SignalsmithStretch.mjs', import.meta.url)));
  await import(file);
  rmSync(dir, { recursive: true });
  const p = new Processor({ numberOfOutputs: 1, outputChannelCount: [1] });
  while (!p.wasmReady) await new Promise((r) => setTimeout(r, 5));
  return p;
}

test('stretched audio and clicks stay together through a slowed loop', async () => {
  const p = await makeProcessor();
  const call = (method: string, ...args: any[]) => p.port.onmessage({ data: [0, method, ...args] });
  const beats = Array.from({ length: 20 }, (_, i) => 0.25 + i * 0.5);
  const audio = new Float32Array(RATE * 10);
  for (const b of beats) {
    for (let i = 0; i < 2000; i++) audio[Math.round(b * RATE) + i] = Math.sin(i * 0.25) * Math.exp(-i / 300);
  }
  call('addBuffers', [audio]);
  const s: Segment = { time: 0.2, position: 1, rate: 0.7, loop: { start: 2, end: 4 } };
  call('schedule', { active: true, output: s.time, input: s.position, rate: s.rate, loopStart: 2, loopEnd: 4 });

  const seconds = 16;
  const out = new Float32Array(RATE * seconds);
  for (let n = 0; n + 128 <= out.length; n += 128) {
    g.currentTime = n / RATE;
    p.process([], [[out.subarray(n, n + 128)]], {});
  }
  const clicks = clicksBetween(s, 0, seconds - 0.3, beats);
  assert.ok(clicks.length > 18);
  const errors = clicks.map((c) => {
    // Energy centroid around the click, relative to that of the dry hit (~150 samples).
    let sum = 0, moment = 0;
    const from = Math.round((c.time - 0.12) * RATE);
    for (let i = from; i < from + 0.3 * RATE; i++) {
      const e = (out[i] ?? 0) ** 2;
      sum += e; moment += e * i;
    }
    assert.ok(sum > 0.1, `nothing audible at click ${c.time}`);
    return ((moment / sum - 150) / RATE - c.time) * 1000;
  });
  console.log('offset in ms:', errors.map((e) => e.toFixed(1)).join(' '));
  assert.ok(errors.every((e) => Math.abs(e) < 15));
});

test('transposing changes the pitch, but neither tempo nor position', async () => {
  const p = await makeProcessor();
  const call = (method: string, ...args: any[]) => p.port.onmessage({ data: [0, method, ...args] });
  // A tone that starts after two seconds.
  call('addBuffers', [Float32Array.from({ length: RATE * 6 }, (_, i) => (i < 2 * RATE ? 0 : Math.sin(2 * Math.PI * 440 * i / RATE)))]);
  for (const semitones of [0, 3, -5, 12]) {
    const start = g.currentTime + 0.2;
    call('schedule', { active: true, output: start, input: 1, rate: 1, loopStart: 0, loopEnd: 0, semitones });
    const out = new Float32Array(RATE * 4), from = g.currentTime;
    for (let n = 0; n + 128 <= out.length; n += 128) {
      g.currentTime = from + n / RATE;
      p.process([], [[out.subarray(n, n + 128)]], {});
    }
    const at = (time: number) => Math.round((time - from) * RATE);
    // The tone before may take a moment to end.
    const begins = out.findIndex((v, i) => i > at(start + 0.5) && Math.abs(v) > 0.3);
    assert.ok(Math.abs(begins - at(start + 1)) < 0.06 * RATE, `begins ${(begins - at(start + 1)) / RATE} s off`);
    let crossings = 0;
    for (let i = at(start + 1.5); i < at(start + 2.5); i++) if (out[i]! < 0 && out[i + 1]! >= 0) crossings++;
    const want = 440 * 2 ** (semitones / 12);
    assert.ok(Math.abs(crossings / want - 1) < 0.01, `${crossings} Hz instead of ${want}`);
  }
});
