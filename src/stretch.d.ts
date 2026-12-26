interface StretchSchedule {
  active: boolean; output: number; input: number; rate: number; loopStart: number; loopEnd: number; semitones: number;
}
interface StretchNode extends AudioWorkletNode {
  schedule(s: StretchSchedule): Promise<unknown>;
  addBuffers(channels: (Float32Array | Int16Array)[], transfer?: Transferable[]): Promise<number>;
  dropBuffers(): Promise<unknown>;
}
declare module 'signalsmith-stretch' {
  const create: {
    (ctx: BaseAudioContext, options?: AudioWorkletNodeOptions): Promise<StretchNode>;
    moduleUrl?: string;
  };
  export default create;
}
