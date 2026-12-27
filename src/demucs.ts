/**
 * What surrounds the HTDemucs network: spectrograms, normalisation and overlapping segments.
 * Follows the original PyTorch code (demucs/htdemucs.py, spec.py and apply.py).
 */
export const MODEL_RATE = 44100;
export const STEMS = ['Drums', 'Bass', 'Other', 'Vocals'] as const;

/** Samples the network handles at once. */
const SEGMENT = 343980;
const STRIDE = SEGMENT * 0.75;
const FFT = 4096, HOP = 1024, BINS = FFT / 2, FRAMES = Math.ceil(SEGMENT / HOP);
/** The spectrogram has two extra frames on both sides, which the network does not see. */
const EDGE = 2, ALL_FRAMES = FRAMES + 2 * EDGE;
/** Padding before the segment: by the spectrogram itself, and by Demucs on top. */
const LEAD = FFT / 2 + HOP / 2 * 3;
const PADDED = (ALL_FRAMES - 1) * HOP + FFT;

const window = Float64Array.from({ length: FFT }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / FFT));
const cos = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos(2 * Math.PI * i / FFT));
const sin = Float64Array.from({ length: FFT / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / FFT));
const reversed = Uint16Array.from({ length: FFT }, (_, i) => {
  let r = 0;
  for (let bit = 1; bit < FFT; bit <<= 1) r = (r << 1) | (i & bit ? 1 : 0);
  return r;
});

/** Forward transform in place. Swapping the arguments gives the unscaled inverse. */
function fft(re: Float64Array, im: Float64Array) {
  for (let i = 0; i < FFT; i++) {
    const j = reversed[i]!;
    if (j <= i) continue;
    const a = re[i]!, b = im[i]!;
    re[i] = re[j]!; im[i] = im[j]!;
    re[j] = a; im[j] = b;
  }
  for (let half = 1, step = FFT / 2; half < FFT; half *= 2, step /= 2) {
    for (let start = 0; start < FFT; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step]!, s = sin[k * step]!;
        const i = start + k, j = i + half;
        const x = re[j]! * c - im[j]! * s, y = re[j]! * s + im[j]! * c;
        re[j] = re[i]! - x; im[j] = im[i]! - y;
        re[i]! += x; im[i]! += y;
      }
    }
  }
}

const re = new Float64Array(FFT), im = new Float64Array(FFT);

/** Spectrogram laid out as the network wants it: left real, left imaginary, right real, right imaginary. */
export function spectrogram(left: Float32Array, right: Float32Array): Float32Array {
  const out = new Float32Array(4 * BINS * FRAMES);
  const scale = 1 / Math.sqrt(FFT) / 2;
  const size = BINS * FRAMES;
  // Demucs mirrors the signal at its ends; the spectrogram does so again, but only in frames that are dropped.
  const at = (i: number) => (i < 0 ? -i : i >= SEGMENT ? 2 * (SEGMENT - 1) - i : i);
  for (let t = 0; t < FRAMES; t++) {
    const from = (t + EDGE) * HOP - LEAD;
    // Two real signals fit into one complex transform.
    for (let i = 0; i < FFT; i++) {
      const j = at(from + i);
      re[i] = left[j]! * window[i]!;
      im[i] = right[j]! * window[i]!;
    }
    fft(re, im);
    for (let f = 0; f < BINS; f++) {
      const g = (FFT - f) % FFT, o = f * FRAMES + t;
      out[o] = (re[f]! + re[g]!) * scale;
      out[size + o] = (im[f]! - im[g]!) * scale;
      out[2 * size + o] = (im[f]! + im[g]!) * scale;
      out[3 * size + o] = (re[g]! - re[f]!) * scale;
    }
  }
  return out;
}

const weight = new Float64Array(PADDED);
for (let t = 0; t < ALL_FRAMES; t++) for (let i = 0; i < FFT; i++) weight[t * HOP + i]! += window[i]! ** 2;

/** Turns a spectrogram back into sound and adds it to `left` and `right`. */
export function addSound(spec: Float32Array, left: Float32Array, right: Float32Array) {
  const size = BINS * FRAMES, scale = 1 / Math.sqrt(FFT);
  const l = new Float64Array(PADDED), r = new Float64Array(PADDED);
  for (let t = 0; t < FRAMES; t++) {
    re.fill(0); im.fill(0);
    for (let f = 0; f < BINS; f++) {
      const o = f * FRAMES + t;
      const a = spec[o]!, b = f ? spec[size + o]! : 0, c = spec[2 * size + o]!, d = f ? spec[3 * size + o]! : 0;
      re[f] = a - d; im[f] = b + c;
      if (f) { re[FFT - f] = a + d; im[FFT - f] = c - b; }
    }
    fft(im, re);
    const from = (t + EDGE) * HOP;
    for (let i = 0; i < FFT; i++) {
      l[from + i]! += re[i]! * window[i]!;
      r[from + i]! += im[i]! * window[i]!;
    }
  }
  for (let i = 0; i < left.length; i++) {
    const w = scale / weight[LEAD + i]!;
    left[i]! += l[LEAD + i]! * w;
    right[i]! += r[LEAD + i]! * w;
  }
}

function normalise(data: Float32Array) {
  let sum = 0, squares = 0;
  for (const v of data) sum += v;
  const mean = sum / data.length;
  for (const v of data) squares += (v - mean) ** 2;
  const deviation = Math.sqrt(squares / data.length);
  for (let i = 0; i < data.length; i++) data[i] = (data[i]! - mean) / (1e-5 + deviation);
  return { mean, deviation };
}

/** Runs the network on a normalised spectrogram and waveform. */
export type Network = (spec: Float32Array, wave: Float32Array) => Promise<{ spec: Float32Array; wave: Float32Array }>;

export const toInt16 = (v: number) => Math.max(-32768, Math.min(32767, Math.round(v * 32768)));

/**
 * Splits 44.1 kHz stereo into stems. Each part is handed over as soon as it is finished,
 * with left and right of each stem in turn.
 */
export async function separate(left: Float32Array, right: Float32Array, run: Network, finish: (part: Int16Array<ArrayBuffer>[], done: number) => void) {
  const { length } = left;
  const channels = STEMS.length * 2;
  let sum = 0, squares = 0;
  for (let i = 0; i < length; i++) sum += (left[i]! + right[i]!) / 2;
  const mean = sum / length;
  for (let i = 0; i < length; i++) squares += ((left[i]! + right[i]!) / 2 - mean) ** 2;
  const deviation = Math.sqrt(squares / length);
  // Silence would be divided by zero.
  if (!(deviation > 1e-6)) { finish(Array.from({ length: channels }, () => new Int16Array(length)), 1); return; }

  // Overlapping segments are faded into each other. Only the unfinished part is kept as floats.
  const mixed = Array.from({ length: channels }, () => new Float32Array(SEGMENT));
  const weights = new Float32Array(SEGMENT);
  // The last segment is the first one that reaches the end.
  const count = Math.max(1, Math.ceil((length - SEGMENT) / STRIDE) + 1);
  for (let n = 0; n < count; n++) {
    const start = n * STRIDE, used = Math.min(SEGMENT, length - start);
    // A short last segment is centred, with the music before it instead of silence.
    const shift = Math.floor((SEGMENT - used) / 2);
    const wave = new Float32Array(2 * SEGMENT);
    for (let i = 0; i < SEGMENT; i++) {
      const j = start - shift + i;
      if (j < 0 || j >= length) continue;
      wave[i] = (left[j]! - mean) / deviation;
      wave[SEGMENT + i] = (right[j]! - mean) / deviation;
    }
    const spec = spectrogram(wave.subarray(0, SEGMENT), wave.subarray(SEGMENT));
    const s = normalise(spec), w = normalise(wave);
    const result = await run(spec, wave);

    const part = 4 * BINS * FRAMES;
    for (let i = 0; i < used; i++) weights[i]! += Math.min(i + 1, SEGMENT - i);
    for (let stem = 0; stem < STEMS.length; stem++) {
      const own = result.spec.subarray(stem * part, (stem + 1) * part);
      for (let i = 0; i < part; i++) own[i] = own[i]! * s.deviation + s.mean;
      const pair = [0, 1].map((c) => {
        const from = (stem * 2 + c) * SEGMENT;
        const channel = result.wave.subarray(from, from + SEGMENT);
        for (let i = 0; i < SEGMENT; i++) channel[i] = channel[i]! * w.deviation + w.mean;
        return channel;
      });
      addSound(own, pair[0]!, pair[1]!);
      pair.forEach((channel, c) => {
        const target = mixed[stem * 2 + c]!;
        for (let i = 0; i < used; i++) target[i]! += channel[shift + i]! * Math.min(i + 1, SEGMENT - i);
      });
    }

    const finished = n === count - 1 ? used : STRIDE;
    const ready = mixed.map((m) => {
      const target = new Int16Array(finished);
      for (let i = 0; i < finished; i++) target[i] = toInt16(m[i]! / weights[i]! * deviation + mean);
      m.copyWithin(0, finished).fill(0, SEGMENT - finished);
      return target;
    });
    weights.copyWithin(0, finished).fill(0, SEGMENT - finished);
    finish(ready, (n + 1) / count);
  }
}

/** Fade between what was separated and what surrounds it, and the least music around it the network hears, in samples. */
const FADE = 882, AROUND = MODEL_RATE;

/**
 * Separates only the samples from `from` to `to`, but hands over the whole track. The rest is taken from `before`,
 * which are stems of the same kind. Without any, it is left whole in the stem called "Other".
 */
export async function separatePart(
  left: Float32Array, right: Float32Array, [from, to]: [number, number], before: Int16Array[] | null, run: Network,
  finish: (part: Int16Array<ArrayBuffer>[], done: number) => void,
) {
  const { length } = left, other = STEMS.indexOf('Other') * 2;
  const rest = (channel: number, i: number) => (before ? before[channel]![i] ?? 0 : channel === other ? toInt16(left[i]!) : channel === other + 1 ? toInt16(right[i]!) : 0);
  const copy = (start: number, end: number, done: number) => {
    // In pieces, as they are also saved in pieces.
    for (let at = start; at < end; at += STRIDE) {
      const size = Math.min(STRIDE, end - at);
      finish(Array.from({ length: STEMS.length * 2 }, (_, c) => Int16Array.from({ length: size }, (_, i) => rest(c, at + i))), done);
    }
  };
  // Even the shortest loop fills one segment, so it may as well be music.
  const around = Math.max(AROUND, Math.floor((SEGMENT - (to - from)) / 2));
  const start = Math.max(0, from - around), end = Math.min(length, to + around);
  copy(0, start, 0);
  let at = start;
  await separate(left.subarray(start, end), right.subarray(start, end), run, (part, done) => {
    part.forEach((channel, c) => {
      for (let i = 0; i < channel.length; i++) {
        const n = at + i;
        // At the ends of the track there is nothing to fade to.
        const share = Math.max(0, Math.min(1, from ? (n - from) / FADE : 1, to < length ? (to - n) / FADE : 1));
        if (share < 1) channel[i] = Math.round(channel[i]! * share + rest(c, n) * (1 - share));
      }
    });
    at += part[0]!.length;
    finish(part, done);
  });
  copy(end, length, 1);
}
