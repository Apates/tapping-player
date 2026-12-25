/** Encoding of stems as Ogg Opus, which decodeAudioData can read back. */
const RATE = 48000, FRAME = 960, BITRATE = 128000;
const HALF = 16, UP = 160, DOWN = 147;

/** Filter for each of the positions an output sample can have between two input samples. */
const phases = Array.from({ length: UP }, (_, p) => {
  const taps = Float32Array.from({ length: 2 * HALF }, (_, i) => {
    const x = i - HALF + 1 - p / UP;
    return x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x) * Math.cos(Math.PI * x / (2 * HALF)) ** 2;
  });
  const sum = taps.reduce((a, b) => a + b);
  return taps.map((v) => v / sum);
});

/** Converts 44.1 kHz 16-bit samples from `start` (counted at 48 kHz) to 48 kHz floats. `input` begins at sample `origin`. */
export function resample(input: Int16Array, start: number, out: Float32Array, origin = 0) {
  for (let n = 0; n < out.length; n++) {
    const position = (start + n) * DOWN, base = Math.floor(position / UP) - HALF + 1 - origin;
    const taps = phases[position % UP]!;
    let sum = 0;
    for (let i = 0; i < 2 * HALF; i++) sum += (input[base + i] ?? 0) * taps[i]!;
    out[n] = sum / 32768;
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r;
});

function page(packets: Uint8Array[], sequence: number, granule: number, flags: number) {
  const lacing = packets.flatMap((p) => [...new Array<number>(Math.floor(p.length / 255)).fill(255), p.length % 255]);
  const head = 27 + lacing.length;
  const out = new Uint8Array(head + packets.reduce((n, p) => n + p.length, 0));
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);
  view.setBigUint64(6, BigInt(granule), true);
  view.setUint32(14, 1, true);
  view.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let at = head;
  for (const p of packets) { out.set(p, at); at += p.length; }
  let crc = 0;
  for (const byte of out) crc = (crc << 8) ^ crcTable[((crc >>> 24) ^ byte) & 255]!;
  view.setUint32(22, crc, true);
  return out;
}

/** Wraps 20 ms Opus packets. `skip` samples at the start are the encoder's delay, not music. */
export function ogg(packets: Uint8Array[], skip: number, length: number): Uint8Array<ArrayBuffer> {
  const text = new TextEncoder();
  const head = new Uint8Array(19);
  head.set(text.encode('OpusHead'));
  head.set([1, 2, skip & 255, skip >> 8], 8);
  new DataView(head.buffer).setUint32(12, RATE, true);
  const vendor = text.encode('Tapping Player');
  const tags = new Uint8Array(16 + vendor.length);
  tags.set(text.encode('OpusTags'));
  tags[8] = vendor.length;
  tags.set(vendor, 12);
  const pages = [page([head], 0, 0, 2), page([tags], 1, 0, 0)];
  // A page holds at most 255 pieces of 255 bytes; 40 packets of up to 1275 bytes stay below.
  for (let i = 0; i < packets.length; i += 40) {
    const last = i + 40 >= packets.length;
    const granule = last ? skip + length : (i + 40) * FRAME;
    pages.push(page(packets.slice(i, i + 40), pages.length, granule, last ? 4 : 0));
  }
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pages) { out.set(p, at); at += p.length; }
  return out;
}

const config = { codec: 'opus', sampleRate: RATE, numberOfChannels: 2, bitrate: BITRATE };
export const canEncode = async () => typeof AudioEncoder !== 'undefined' && !!(await AudioEncoder.isConfigSupported(config).catch(() => null))?.supported;

/** Encodes 44.1 kHz stereo that arrives in pieces. */
export class StemEncoder {
  #packets: Uint8Array[] = [];
  #skip = 312;
  #failure: Error | null = null;
  /** Input still needed, and which sample of the track it begins with. */
  #pending: [Int16Array, Int16Array] = [new Int16Array(0), new Int16Array(0)];
  #origin = 0;
  /** Next output sample. */
  #next = 0;
  #encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      this.#packets.push(data);
      const d = meta?.decoderConfig?.description;
      if (d) this.#skip = (ArrayBuffer.isView(d) ? new DataView(d.buffer, d.byteOffset) : new DataView(d)).getUint16(10, true);
    },
    error: (e) => { this.#failure = e; },
  });

  constructor() { this.#encoder.configure(config); }

  async add(left: Int16Array, right: Int16Array) {
    // Keep what the filter still reaches back to.
    const from = Math.max(0, Math.floor(this.#next * DOWN / UP) - HALF + 1) - this.#origin;
    this.#pending = [left, right].map((added, c) => {
      const kept = this.#pending[c]!.subarray(from);
      const joined = new Int16Array(kept.length + added.length);
      joined.set(kept);
      joined.set(added, kept.length);
      return joined;
    }) as [Int16Array, Int16Array];
    this.#origin += from;
    const end = this.#origin + this.#pending[0].length;
    while (Math.floor((this.#next + FRAME - 1) * DOWN / UP) + HALF < end) await this.#frame();
  }

  async finish(): Promise<ArrayBuffer> {
    const length = Math.floor((this.#origin + this.#pending[0].length) * UP / DOWN);
    // One second more than needed, so the encoder's delay does not cut off the end.
    while (this.#next < length + RATE) await this.#frame();
    await this.#encoder.flush();
    this.#encoder.close();
    if (this.#failure) throw this.#failure;
    return ogg(this.#packets.slice(0, Math.ceil((this.#skip + length) / FRAME)), this.#skip, length).buffer;
  }

  async #frame() {
    const data = new Float32Array(2 * FRAME);
    this.#pending.forEach((p, c) => resample(p, this.#next, data.subarray(c * FRAME, (c + 1) * FRAME), this.#origin));
    const audio = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: FRAME, numberOfChannels: 2, timestamp: this.#next / RATE * 1e6, data });
    this.#encoder.encode(audio);
    audio.close();
    this.#next += FRAME;
    while (this.#encoder.encodeQueueSize > 100 && !this.#failure) await new Promise((ok) => setTimeout(ok, 5));
    if (this.#failure) throw this.#failure;
  }
}
