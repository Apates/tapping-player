import type { SeparationInput, SeparationMessage } from './separate.worker.ts';
import { MODEL_RATE } from './demucs.ts';
import { canEncode } from './ogg.ts';
import type { Loop } from './transport.ts';

export interface Stem { name: string; volume: number; muted: boolean; solo: boolean }
export interface StemFile { name: string; data: ArrayBuffer }

/** As many as the worklet can mix. */
export const MAX_STEMS = 8;
/** Longer recordings would need more memory than browsers grant. */
export const MAX_MINUTES = 15;

/** Fixed to one version of the files, so they cannot change unnoticed. */
const MODEL = 'https://huggingface.co/webnn/stem-separator/resolve/b56f9e66ceffca2401f83d2469dadaddd06e4994/onnx/';

export const newStem = (name: string): Stem => ({ name, volume: 1, muted: false, solo: false });

/** How loud each stem is heard. Any solo silences the others. */
export function gains(stems: Stem[]): number[] {
  const solo = stems.some((s) => s.solo);
  return stems.map((s) => ((solo ? s.solo : !s.muted) ? s.volume ** 2 : 0));
}

const KNOWN = ['Vocals', 'Drums', 'Bass', 'Guitar', 'Piano', 'Other'];
/** "My Song (vocals).wav" becomes "Vocals"; anything else keeps its file name. */
export function nameFromFile(file: string): string {
  const name = file.replace(/\.[^.]+$/, '');
  // The last word counts, as titles come first.
  const words = name.toLowerCase().split(/[^\p{L}]+/u);
  for (const word of words.reverse()) {
    const known = KNOWN.find((k) => k.toLowerCase() === word || k.toLowerCase() === `${word}s`);
    if (known) return known;
  }
  return name;
}

/** Decodes stems into 16-bit left/right pairs, all as long as the recording. */
export async function decodeStems(ctx: BaseAudioContext, files: ArrayBuffer[], length: number): Promise<Int16Array<ArrayBuffer>[]> {
  const out: Int16Array<ArrayBuffer>[] = [];
  // One after the other: decoded audio takes far more memory than the result.
  for (const file of files) {
    const audio = await ctx.decodeAudioData(file.slice(0));
    for (const c of [0, Math.min(1, audio.numberOfChannels - 1)]) {
      const from = audio.getChannelData(c), to = new Int16Array(length);
      for (let i = Math.min(length, from.length) - 1; i >= 0; i--) to[i] = Math.max(-32768, Math.min(32767, Math.round(from[i]! * 32768)));
      out.push(to);
    }
  }
  return out;
}

interface AdapterInfo { vendor?: string; architecture?: string; description?: string; isFallbackAdapter?: boolean }

/** Whether the "graphics card" is only imitated by the processor, which is slower than using the processor directly. */
export const imitated = (info: AdapterInfo | undefined) => !!info?.isFallbackAdapter || /swiftshader|llvmpipe/i.test(`${info?.architecture} ${info?.description}`);

/** What to call a graphics card. Browsers tell little about it, and some nothing at all. */
export const cardName = (info: AdapterInfo | undefined) => info?.description || [info?.vendor, info?.architecture].filter(Boolean).join(' ');

/** Why the graphics card cannot be used, or nothing if it can. Without it, separation takes several times longer. */
export async function gpuProblem(): Promise<string> {
  const { gpu } = navigator as { gpu?: { requestAdapter(): Promise<{ info?: AdapterInfo } | null> } };
  const firefox = /Firefox/.test(navigator.userAgent), linux = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
  const hint = firefox ? (gpu ? '' : ' Setting "dom.webgpu.enabled" to true in about:config may help.')
    : linux ? ' Enabling "Unsafe WebGPU Support" and "Vulkan" in chrome://flags may help.'
    : ' Check that hardware acceleration is switched on in the browser\'s settings.';
  if (!gpu) return `This browser does not give access to the graphics card (WebGPU).${firefox || linux ? hint : ' A current version of Chrome or Edge may.'}`;
  const adapter = await gpu.requestAdapter().catch(() => null);
  if (!adapter) return `The browser found no graphics card it can use.${hint}`;
  return imitated(adapter.info) ? `The browser only imitates a graphics card instead of using the real one.${hint}` : '';
}

export type Progress = (stage: 'download' | 'separate' | 'save', done: number) => void;
/** Tells which graphics card is used, or, with a problem, that the processor has to do without. */
export type Device = (name: string, problem: string) => void;

/** `problem` is what `gpuProblem` found. With `part`, only this loop is separated and added to the stems there are, if any. */
export async function separateStems(audio: AudioBuffer, part: { loop: Loop; stems: ArrayBuffer[] | null } | null, problem: string, progress: Progress, device: Device, signal: AbortSignal): Promise<StemFile[]> {
  if (!await canEncode()) throw new Error('This browser cannot save stems. Please update it or use another one.');
  const offline = new OfflineAudioContext(2, Math.ceil(audio.duration * MODEL_RATE), MODEL_RATE);
  const source = offline.createBufferSource();
  source.buffer = audio;
  source.connect(offline.destination);
  source.start();
  const mix = await offline.startRendering();
  const before = part?.stems ? await decodeStems(new OfflineAudioContext(2, 1, MODEL_RATE), part.stems, mix.length) : null;
  const at = (time: number) => Math.max(0, Math.min(mix.length, Math.round(time * MODEL_RATE)));
  const attempt = async (gpu: boolean) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./separate.worker.ts', import.meta.url), { type: 'module' });
    try {
      return await new Promise<StemFile[]>((ok, fail) => {
        signal.addEventListener('abort', () => fail(signal.reason), { once: true });
        worker.onerror = (e) => fail(new Error(e.message || 'The separation could not be started.'));
        worker.onmessage = ({ data }: MessageEvent<SeparationMessage>) => {
          if (data.stage === 'done') ok(data.stems);
          else if (data.stage === 'error') fail(Object.assign(new Error(data.message), { gpu: data.gpu }));
          else if (data.stage === 'device') device(data.name, '');
          else progress(data.stage, data.done);
        };
        const input: SeparationInput = { left: mix.getChannelData(0).slice(), right: mix.getChannelData(1).slice(), model: MODEL, gpu, ...(part && { part: [at(part.loop.start), at(part.loop.end)], before }) };
        worker.postMessage(input, [input.left.buffer, input.right.buffer]);
      });
    } finally {
      worker.terminate();
    }
  };
  if (problem) { device('', problem); return attempt(false); }
  try {
    return await attempt(true);
  } catch (e) {
    // Graphics drivers fail in many ways; the processor is slow but dependable.
    if (signal.aborted || !(e as { gpu?: boolean }).gpu) throw e;
    device('', `The graphics card failed: ${(e as Error).message.trim().split('\n')[0]!.slice(0, 200).replace(/\.?$/, '.')}`);
    return attempt(false);
  }
}
