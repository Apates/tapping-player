import wasmUrl from './generated/dsp.wasm?url';

export interface DetectedSection {
  start: number; bpm: number; beatsPerBar: number; steady: boolean;
  /** False if another bar length fits nearly as well. */
  clear: boolean;
}
export interface AnalysisResult { sections: DetectedSection[]; beats: number[] }

interface Dsp {
  memory: WebAssembly.Memory;
  dsp_alloc(length: number): number;
  dsp_analyze(pointer: number, length: number, sampleRate: number): number;
}

self.onmessage = async (event: MessageEvent<{ samples: Float32Array; sampleRate: number }>) => {
  const { samples, sampleRate } = event.data;
  const bytes = await (await fetch(wasmUrl)).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes);
  const dsp = instance.exports as unknown as Dsp;
  const input = dsp.dsp_alloc(samples.length);
  new Float32Array(dsp.memory.buffer, input, samples.length).set(samples);
  const output = dsp.dsp_analyze(input, samples.length, sampleRate);
  // Read through a fresh view, as the memory may have grown.
  // Layout is documented at dsp_analyze.
  const read = (index: number, length: number) => [...new Float64Array(dsp.memory.buffer, output + index * 8, length)];
  const count = read(0, 1)[0]!;
  const sections = Array.from({ length: count }, (_, i) => {
    const [start, bpm, beatsPerBar, steady, clear] = read(1 + i * 5, 5) as [number, number, number, number, number];
    return { start, bpm, beatsPerBar, steady: steady === 1, clear: clear === 1 };
  });
  const at = 1 + count * 5;
  self.postMessage({ sections, beats: read(at + 1, read(at, 1)[0]!) } satisfies AnalysisResult);
};
