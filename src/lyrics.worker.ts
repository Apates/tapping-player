import { env, pipeline, Tensor, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import ortModule from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs?url&no-inline';
import ortWasm from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm?url';
import { LYRICS_RATE, passages, type Word } from './lyrics.ts';

/** `models` replaces the server the model comes from, for tests. */
export interface LyricsInput { samples: Float32Array<ArrayBuffer>; language: string; models?: string }
export type LyricsMessage =
  | { stage: 'download' | 'listen'; done: number }
  | { stage: 'done'; words: Word[]; language: string }
  | { stage: 'error'; message: string };

/** Fixed to one version of the files, so they cannot change unnoticed. */
const MODEL = 'onnx-community/whisper-small_timestamped', REVISION = '65caa70f294b46e1c33ff820aae6b16d048ab818';

const send = (message: LyricsMessage) => self.postMessage(message);

/** Asks the model which language it hears; left alone, the library takes everything for English. */
async function detectLanguage(listen: AutomaticSpeechRecognitionPipeline, samples: Float32Array): Promise<string> {
  const { input_features } = await listen.processor!(samples);
  const { decoder_start_token_id, lang_to_id } = listen.model.generation_config as unknown as { decoder_start_token_id: number; lang_to_id: Record<string, number> };
  const { logits } = await listen.model({ input_features, decoder_input_ids: new Tensor('int64', [BigInt(decoder_start_token_id)], [1, 1]) });
  const scores = logits.data as Float32Array;
  const [best] = Object.entries(lang_to_id).reduce((a, b) => (scores[b[1]]! > scores[a[1]]! ? b : a));
  return best.replace(/[<|>]/g, '');
}

self.onmessage = async ({ data }: MessageEvent<LyricsInput>) => {
  try {
    const sung = passages(data.samples);
    if (!sung.length) { send({ stage: 'done', words: [], language: data.language }); return; }
    send({ stage: 'download', done: 0 });
    env.allowLocalModels = false;
    if (data.models) env.remoteHost = data.models;
    const wasm = env.backends.onnx.wasm!;
    wasm.wasmPaths = { mjs: ortModule, wasm: ortWasm };
    // One core is left for playback.
    wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, navigator.hardwareConcurrency - 1)) : 1;
    const sizes = new Map<string, [number, number]>();
    // The processor is used on purpose: graphics drivers are less dependable, and it is fast enough.
    const listen = await pipeline('automatic-speech-recognition', MODEL, {
      revision: REVISION, device: 'wasm', dtype: 'q8',
      progress_callback: (p) => {
        // Small files would make the bar jump.
        if (p.status !== 'progress' || !p.file.endsWith('.onnx')) return;
        sizes.set(p.file, [p.loaded, p.total]);
        const [loaded, total] = [...sizes.values()].reduce(([a, b], [c, d]) => [a + c, b + d], [0, 0]);
        if (sizes.size > 1 && total) send({ stage: 'download', done: loaded / total });
      },
    });
    send({ stage: 'listen', done: 0 });
    const part = ([from, to]: [number, number]) => data.samples.slice(Math.round(from * LYRICS_RATE), Math.round(to * LYRICS_RATE));
    const longest = sung.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a));
    const language = data.language || await detectLanguage(listen, part(longest));
    const words: Word[] = [];
    for (const [i, passage] of sung.entries()) {
      const result = await listen(part(passage), { return_timestamps: 'word', language, task: 'transcribe' });
      for (const { text, timestamp: [start, end] } of (Array.isArray(result) ? result[0]! : result).chunks ?? []) {
        words.push({ text, start: passage[0] + start, end: Math.min(passage[1], passage[0] + (end ?? start)) });
      }
      send({ stage: 'listen', done: (i + 1) / sung.length });
    }
    send({ stage: 'done', words, language });
  } catch (e) {
    send({ stage: 'error', message: (e as Error).message || String(e) });
  }
};
