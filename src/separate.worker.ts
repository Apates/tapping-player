import { separate, STEMS } from './demucs.ts';
import type { EncodeInput, EncodeOutput } from './encode.worker.ts';
import gpuModule from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs?url&no-inline';
import gpuWasm from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm?url';
import cpuModule from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url&no-inline';
import cpuWasm from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url';

export interface SeparationInput { left: Float32Array; right: Float32Array; model: string; gpu: boolean }
export type SeparationMessage =
  | { stage: 'download' | 'separate' | 'save'; done: number }
  | { stage: 'done'; stems: { name: string; data: ArrayBuffer }[] }
  | { stage: 'error'; message: string; gpu: boolean };

const send = (message: SeparationMessage, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

/** Not named like the app's own caches, which are deleted with each release. */
const CACHE = 'stem-model';

/** Downloads the network once and keeps it. */
async function download(base: string, names: string[]) {
  const cache = await caches.open(CACHE).catch(() => null);
  const wanted = names.map((n) => base + n);
  // An earlier version of the network would only take up space.
  for (const old of await cache?.keys() ?? []) if (!wanted.includes(old.url)) await cache!.delete(old);
  const files: Uint8Array[] = [];
  for (const [i, url] of wanted.entries()) {
    const kept = await cache?.match(url);
    if (kept) { files.push(new Uint8Array(await kept.arrayBuffer())); continue; }
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`The download failed (${response.status}).`);
    const total = Number(response.headers.get('content-length'));
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (const reader = response.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      // The last file is by far the largest.
      if (total && i === wanted.length - 1) send({ stage: 'download', done: Math.min(1, size / total) });
    }
    const blob = new Blob(parts);
    // Without room to keep it, it is downloaded again next time.
    await cache?.put(url, new Response(blob)).catch(() => {});
    files.push(new Uint8Array(await blob.arrayBuffer()));
  }
  return files;
}

/** Whether two results are the same but for rounding. */
function agree(a: Float32Array, b: Float32Array) {
  let difference = 0, power = 0;
  for (let i = 0; i < a.length; i++) { difference += (a[i]! - b[i]!) ** 2; power += a[i]! ** 2; }
  return difference <= power * 1e-6;
}

self.onmessage = async ({ data }: MessageEvent<SeparationInput>) => {
  // Only failures of the graphics processor are worth another try without it.
  let computing = false, saveError: Error | null = null;
  try {
    send({ stage: 'download', done: 0 });
    const [graph, weights] = await download(data.model, ['htdemucs_fwd.onnx', 'htdemucs_fwd.onnx.data']);
    send({ stage: 'separate', done: 0 });
    computing = data.gpu;
    const ort = data.gpu ? await import('onnxruntime-web/webgpu') : await import('onnxruntime-web/wasm');
    ort.env.wasm.wasmPaths = data.gpu ? { mjs: gpuModule, wasm: gpuWasm } : { mjs: cpuModule, wasm: cpuWasm };
    // Several threads need a cross-origin isolated page. One core is left for playback.
    ort.env.wasm.numThreads = self.crossOriginIsolated && !data.gpu ? Math.max(1, Math.min(8, navigator.hardwareConcurrency - 1)) : 1;
    const session = await ort.InferenceSession.create(graph!, {
      executionProviders: [data.gpu ? 'webgpu' : 'wasm'],
      externalData: [{ path: 'htdemucs_fwd.onnx.data', data: weights! }],
    });
    const run = async (spec: Float32Array, wave: Float32Array) => {
      const x = new ort.Tensor('float32', spec, [1, 4, 2048, 336]), xt = new ort.Tensor('float32', wave, [1, 2, wave.length / 2]);
      const result = await session.run({ x, xt });
      return { spec: result.x_out!.data as Float32Array, wave: result.xt_out!.data as Float32Array };
    };
    // Right after the shaders were compiled, the first result can be wrong without any error
    // (seen with Intel graphics on Linux). Repeat it until it is confirmed.
    let trusted = !data.gpu;
    const checked = async (spec: Float32Array, wave: Float32Array) => {
      let result = await run(spec, wave);
      for (let tries = 0; !trusted; tries++) {
        if (tries === 4) throw new Error('The graphics processor gives unreliable results.');
        const again = await run(spec, wave);
        trusted = agree(result.spec, again.spec) && agree(result.wave, again.wave);
        result = again;
      }
      return result;
    };
    const saver = new Worker(new URL('./encode.worker.ts', import.meta.url), { type: 'module' });
    const saved = new Promise<ArrayBuffer[]>((ok, fail) => {
      const failed = (message: string) => fail(saveError = new Error(message));
      saver.onerror = (e) => failed(e.message || 'The stems could not be saved.');
      saver.onmessage = ({ data }: MessageEvent<EncodeOutput>) => ('files' in data ? ok(data.files) : failed(data.error));
    });
    // Reported at the next part, or at the end.
    saved.catch(() => {});
    const save = (part: EncodeInput) => saver.postMessage(part, part?.map((p) => p.buffer) ?? []);
    await separate(data.left, data.right, checked, (part, done) => {
      if (saveError) throw saveError;
      save(part);
      send({ stage: 'separate', done });
    });
    computing = false;
    send({ stage: 'save', done: 0 });
    save(null);
    await session.release();
    const files = await saved;
    send({ stage: 'done', stems: files.map((data, i) => ({ name: STEMS[i]!, data })) }, files);
  } catch (e) {
    send({ stage: 'error', message: (e as Error).message || String(e), gpu: computing && !saveError });
  }
};
