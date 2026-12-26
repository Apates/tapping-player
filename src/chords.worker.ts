import { BINS, CHORD_RATE, CONTEXT, HEADS, HOP, listen, only, summarise, type Heard } from './chords.ts';
import type { Loop } from './transport.ts';
import { download } from './download.ts';
import dspUrl from './generated/dsp.wasm?url';
import ortModule from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url&no-inline';
import ortWasm from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url';

export interface ChordsInput { samples: Float32Array<ArrayBuffer>; beats: number[]; loop: Loop | null; model: string }
export type ChordsMessage =
  | { stage: 'download' | 'listen'; done: number }
  | { stage: 'done'; heard: Heard }
  | { stage: 'error'; message: string };

interface Dsp { memory: WebAssembly.Memory; dsp_alloc(length: number): number; dsp_cqt(pointer: number, length: number): number }
const send = (message: ChordsMessage) => self.postMessage(message);

async function spectrogram(samples: Float32Array): Promise<Float32Array> {
  const { instance } = await WebAssembly.instantiate(await (await fetch(dspUrl)).arrayBuffer());
  const dsp = instance.exports as unknown as Dsp;
  const input = dsp.dsp_alloc(samples.length);
  new Float32Array(dsp.memory.buffer, input, samples.length).set(samples);
  const output = dsp.dsp_cqt(input, samples.length);
  // Copied through a fresh view, as the memory may have grown.
  return new Float32Array(dsp.memory.buffer, output, (1 + Math.floor(samples.length / HOP)) * BINS).slice();
}

self.onmessage = async ({ data }: MessageEvent<ChordsInput>) => {
  try {
    send({ stage: 'download', done: 0 });
    const [model] = await download('chord-model', [data.model], (done) => send({ stage: 'download', done }));
    send({ stage: 'listen', done: 0 });
    const { samples, loop } = data;
    // Only the loop and some music around it, from frame `first` on.
    const frame = (time: number) => Math.round(time * CHORD_RATE / HOP);
    const first = loop ? Math.max(0, frame(loop.start) - CONTEXT) : 0;
    const heard = await spectrogram(loop ? samples.subarray(first * HOP, (frame(loop.end) + CONTEXT) * HOP) : samples);
    const ort = await import('onnxruntime-web/wasm');
    ort.env.wasm.wasmPaths = { mjs: ortModule, wasm: ortWasm };
    // Several threads need a cross-origin isolated page. One core is left for playback.
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, navigator.hardwareConcurrency - 1)) : 1;
    const session = await ort.InferenceSession.create(model!, { executionProviders: ['wasm'] });
    const scores = await listen(heard, async (frames, count) => {
      const result = await session.run({ cqt: new ort.Tensor('float32', frames, [1, count, BINS]) });
      return ['triad', 'bass', 'seventh', 'ninth', 'eleventh', 'thirteenth'].map((name) => result[name]!.data as Float32Array);
    }, (done) => send({ stage: 'listen', done }));
    if (!loop) { send({ stage: 'done', heard: summarise(scores, data.beats) }); return; }
    const total = 1 + Math.floor(samples.length / HOP);
    const all = scores.map((s, h) => {
      const out = new Float32Array(total * HEADS[h]!);
      out.set(s.subarray(0, (total - first) * HEADS[h]!), first * HEADS[h]!);
      return out;
    });
    send({ stage: 'done', heard: only(summarise(all, data.beats), loop, samples.length / CHORD_RATE) });
  } catch (e) {
    send({ stage: 'error', message: (e as Error).message || String(e) });
  }
};
