import { BINS, HOP, listen, summarise, type Heard } from './chords.ts';
import { download } from './download.ts';
import dspUrl from './generated/dsp.wasm?url';
import ortModule from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url&no-inline';
import ortWasm from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url';

export interface ChordsInput { samples: Float32Array<ArrayBuffer>; beats: number[]; model: string }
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
    const heard = await spectrogram(data.samples);
    const ort = await import('onnxruntime-web/wasm');
    ort.env.wasm.wasmPaths = { mjs: ortModule, wasm: ortWasm };
    // Several threads need a cross-origin isolated page. One core is left for playback.
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, navigator.hardwareConcurrency - 1)) : 1;
    const session = await ort.InferenceSession.create(model!, { executionProviders: ['wasm'] });
    const scores = await listen(heard, async (frames, count) => {
      const result = await session.run({ cqt: new ort.Tensor('float32', frames, [1, count, BINS]) });
      return ['triad', 'bass', 'seventh', 'ninth', 'eleventh', 'thirteenth'].map((name) => result[name]!.data as Float32Array);
    }, (done) => send({ stage: 'listen', done }));
    send({ stage: 'done', heard: summarise(scores, data.beats) });
  } catch (e) {
    send({ stage: 'error', message: (e as Error).message || String(e) });
  }
};
