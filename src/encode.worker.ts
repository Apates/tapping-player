/** Saves stems while the next part is still being separated. */
import { StemEncoder } from './ogg.ts';

/** A finished part with left and right of each stem in turn, or null at the end. */
export type EncodeInput = Int16Array<ArrayBuffer>[] | null;
export type EncodeOutput = { files: ArrayBuffer[] } | { error: string };

let encoders: StemEncoder[] = [];
/** Parts must be encoded in order, though each takes a while. */
let queue = Promise.resolve();

self.onmessage = ({ data }: MessageEvent<EncodeInput>) => {
  queue = queue.then(async () => {
    if (data) {
      if (!encoders.length) encoders = Array.from({ length: data.length / 2 }, () => new StemEncoder());
      for (const [i, encoder] of encoders.entries()) await encoder.add(data[2 * i]!, data[2 * i + 1]!);
      return;
    }
    const files: ArrayBuffer[] = [];
    for (const encoder of encoders) files.push(await encoder.finish());
    self.postMessage({ files } satisfies EncodeOutput, { transfer: files });
  });
  queue.catch((e) => self.postMessage({ error: (e as Error).message || String(e) } satisfies EncodeOutput));
};
