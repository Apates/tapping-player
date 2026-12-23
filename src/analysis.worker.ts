import wasmUrl from './generated/dsp.wasm?url';

export interface DetectedSection {
  start: number;
  /** Beats before the first full bar. */
  pickup: number;
  bpm: number; beatsPerBar: number; steady: boolean;
  /** False if another bar length fits nearly as well. */
  clear: boolean;
  /** How much better this bar start fits than the next best beat. */
  lead: number;
  /** Another tempo at which the same music might be counted, or 0. */
  otherBpm: number;
}
/** What the listener knows about the music. */
export interface Hints { constant?: boolean; bpm?: number; beatsPerBar?: number }
export interface AnalysisResult { sections: DetectedSection[]; beats: number[] }

interface Dsp {
  memory: WebAssembly.Memory;
  dsp_alloc(length: number): number;
  dsp_analyze(pointer: number, length: number, sampleRate: number, constant: number, bpm: number, bar: number): number;
}

self.onmessage = async (event: MessageEvent<{ samples: Float32Array; sampleRate: number; hints: Hints }>) => {
  const { samples, sampleRate, hints } = event.data;
  const bytes = await (await fetch(wasmUrl)).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes);
  const dsp = instance.exports as unknown as Dsp;
  const input = dsp.dsp_alloc(samples.length);
  new Float32Array(dsp.memory.buffer, input, samples.length).set(samples);
  const output = dsp.dsp_analyze(input, samples.length, sampleRate, +!!hints.constant, hints.bpm ?? 0, hints.beatsPerBar ?? 0);
  // Read through a fresh view, as the memory may have grown.
  // Layout is documented at dsp_analyze.
  const read = (index: number, length: number) => [...new Float64Array(dsp.memory.buffer, output + index * 8, length)];
  const count = read(0, 1)[0]!;
  const sections = Array.from({ length: count }, (_, i) => {
    const [start, pickup, bpm, beatsPerBar, steady, clear, lead, otherBpm] = read(1 + i * 8, 8) as [number, number, number, number, number, number, number, number];
    return { start, pickup, bpm, beatsPerBar, steady: steady === 1, clear: clear === 1, lead, otherBpm };
  });
  const at = 1 + count * 8;
  self.postMessage({ sections, beats: read(at + 1, read(at, 1)[0]!) } satisfies AnalysisResult);
};
