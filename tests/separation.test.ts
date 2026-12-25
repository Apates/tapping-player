import test from 'node:test';
import assert from 'node:assert/strict';
import { separate, type Network } from '../src/demucs.ts';
import { ogg, resample, StemEncoder } from '../src/ogg.ts';

/** Separates and joins the parts handed over. */
async function whole(left: Float32Array, right: Float32Array, run: Network) {
  const parts: Int16Array[][] = [];
  await separate(left, right, run, (part) => parts.push(part));
  return parts[0]!.map((_, c) => Int16Array.from(parts.flatMap((p) => [...p[c]!])));
}

test('segments are taken apart and joined without a trace', async () => {
  const length = 400000;
  const left = Float32Array.from({ length }, (_, i) => 0.4 * Math.sin(i / 20) + 0.2 * Math.sin(i / 3));
  const right = Float32Array.from({ length }, (_, i) => 0.3 * Math.sin(i / 50) + 0.05);
  // Stands in for the network: the first stem is the whole spectrogram, with nothing from the waveform.
  const out = await whole(left, right, async (spec, wave) => {
    const s = new Float32Array(spec.length * 4);
    s.set(spec);
    return { spec: s, wave: new Float32Array(wave.length * 4) };
  });
  assert.equal(out.length, 8);
  for (const [channel, want] of [[out[0]!, left], [out[1]!, right]] as const) {
    let worst = 0;
    // At the very ends of a track, the original drops part of the spectrogram too.
    for (let i = 1536; i < length - 1536; i++) worst = Math.max(worst, Math.abs(channel[i]! / 32768 - want[i]!));
    assert.ok(worst < 0.002, `error of ${worst}`);
  }
});

test('silence stays silent', async () => {
  const out = await whole(new Float32Array(1000), new Float32Array(1000), () => assert.fail('nothing to separate'));
  assert.ok(out.every((c) => c.length === 1000 && c.every((v) => v === 0)));
});

test('resampling keeps pitch, level and time', () => {
  const input = Int16Array.from({ length: 44100 }, (_, i) => 16000 * Math.sin(2 * Math.PI * 1000 * i / 44100));
  const out = new Float32Array(960);
  resample(input, 24000, out);
  out.forEach((v, i) => assert.ok(Math.abs(v - 16000 / 32768 * Math.sin(2 * Math.PI * 1000 * (24000 + i) / 48000)) < 0.002));
});

test('stems encoded in pieces equal those encoded at once', async () => {
  const seen: Float32Array[] = [];
  const g = globalThis as any;
  g.AudioData = class { data: Float32Array; constructor(init: any) { this.data = init.data; } close() {} };
  g.AudioEncoder = class { encodeQueueSize = 0; configure() {} encode(a: any) { seen.push(a.data); } async flush() {} close() {} };
  const input = Int16Array.from({ length: 50000 }, (_, i) => 9000 * Math.sin(i / 7) + (i % 13) * 100);
  const encode = async (sizes: number[]) => {
    seen.length = 0;
    const encoder = new StemEncoder();
    let at = 0;
    for (const size of sizes) { await encoder.add(input.slice(at, at + size), input.slice(at, at + size)); at += size; }
    await encoder.finish();
    return seen.flatMap((d) => [...d]);
  };
  assert.deepEqual(await encode([20000, 5, 700, 29295]), await encode([50000]));
});

test('Ogg pages state the exact length', () => {
  const file = ogg(Array.from({ length: 100 }, () => new Uint8Array(300)), 312, 95000);
  const view = new DataView(file.buffer), pages: { flags: number; granule: number }[] = [];
  for (let at = 0; at < file.length;) {
    assert.equal(String.fromCharCode(...file.subarray(at, at + 4)), 'OggS');
    pages.push({ flags: file[at + 5]!, granule: Number(view.getBigUint64(at + 6, true)) });
    const count = file[at + 26]!;
    at += 27 + count + file.subarray(at + 27, at + 27 + count).reduce((a, b) => a + b, 0);
  }
  assert.deepEqual(pages.map((p) => p.flags), [2, 0, 0, 0, 4]);
  assert.deepEqual(pages.map((p) => p.granule), [0, 0, 38400, 76800, 95312]);
});
