import type { ChordsInput, ChordsMessage } from './chords.worker.ts';
import type { Loop } from './transport.ts';

/** A chord lasts until the next one starts. An empty name means that none is played. */
export interface Chord { start: number; name: string }
export interface Key { root: number; minor: boolean }

export const CHORD_RATE = 22050;
export const HOP = 512, BINS = 252;
const FRAME = HOP / CHORD_RATE;

/**
 * Chord types the network was trained for: how they are written, their notes above the root, and
 * the classes that stand for them: triad, seventh, ninth, eleventh and thirteenth.
 */
const TYPES: [suffix: string, notes: number[], classes: number[]][] = [
  ['', [0, 4, 7], [0, 0, 0, 0, 0]], ['m', [0, 3, 7], [1, 0, 0, 0, 0]],
  ['7', [0, 4, 7, 10], [0, 2, 0, 0, 0]], ['maj7', [0, 4, 7, 11], [0, 1, 0, 0, 0]], ['m7', [0, 3, 7, 10], [1, 2, 0, 0, 0]],
  ['sus4', [0, 5, 7], [2, 0, 0, 0, 0]], ['7sus4', [0, 5, 7, 10], [2, 2, 0, 0, 0]], ['sus2', [0, 2, 7], [3, 0, 0, 0, 0]],
  ['dim', [0, 3, 6], [4, 0, 0, 0, 0]], ['dim7', [0, 3, 6, 9], [4, 3, 0, 0, 0]], ['m7b5', [0, 3, 6, 10], [4, 2, 0, 0, 0]],
  ['aug', [0, 4, 8], [5, 0, 0, 0, 0]],
  ['9', [0, 2, 4, 7, 10], [0, 2, 1, 0, 0]], ['maj9', [0, 2, 4, 7, 11], [0, 1, 1, 0, 0]], ['m9', [0, 2, 3, 7, 10], [1, 2, 1, 0, 0]],
  ['11', [0, 2, 4, 5, 7, 10], [0, 2, 1, 1, 0]], ['13', [0, 2, 4, 7, 9, 10], [0, 2, 1, 1, 1]],
];
/** Other notes in the bass, for major and minor chords only, in semitones above the root. */
const BASSES: Record<string, number[]> = { '': [2, 4, 7, 10], m: [2, 3, 7, 10] };

interface State { root: number; type: number; bass: number }
/** Everything that can be recognised; the first state is silence. */
const STATES: (State | null)[] = [null, ...TYPES.flatMap(([suffix], type) =>
  [0, ...BASSES[suffix] ?? []].flatMap((bass) => Array.from({ length: 12 }, (_, root) => ({ root, type, bass: (root + bass) % 12 }))))];

/** Sizes of the network's outputs: triad, bass, seventh, ninth, eleventh, thirteenth. */
export const HEADS = [73, 13, 4, 4, 3, 3] as const;
export type Scores = Float32Array[];

/** Frames the network hears at once, and how many of them at each end only serve as context. */
const CHUNK = 1500;
export const CONTEXT = 150;
/** Runs the network on this many frames of the spectrogram, which gives probabilities. */
export type Network = (frames: Float32Array, count: number) => Promise<Scores>;

/** Log probabilities for the whole spectrogram. It is heard in overlapping parts, as a whole song would take too much memory. */
export async function listen(spectrogram: Float32Array, run: Network, progress: (done: number) => void, chunk = CHUNK): Promise<Scores> {
  const frames = spectrogram.length / BINS;
  const out = HEADS.map((size) => new Float32Array(frames * size));
  for (let at = 0; at < frames;) {
    // The last part reaches back, so that it is as long as the others.
    const from = Math.max(0, Math.min(at - CONTEXT, frames - chunk)), to = Math.min(frames, from + chunk);
    const until = to === frames ? frames : to - CONTEXT;
    const scores = await run(spectrogram.slice(from * BINS, to * BINS), to - from);
    HEADS.forEach((size, h) => {
      out[h]!.set(scores[h]!.subarray((at - from) * size, (until - from) * size).map((p) => Math.log(Math.max(p, 1e-12))), at * size);
    });
    at = until;
    progress(at / frames);
  }
  return out;
}

/** What the network heard, summed up from one beat to the next, so that chords can be chosen from it again at any time. */
export interface Heard {
  /** When each stretch begins. */
  times: number[];
  /** Log probabilities of all outputs, one after another, for each stretch. Zeros stand for what was not listened to. */
  sums: Float32Array<ArrayBuffer>;
}
const OFFSETS = HEADS.map((_, h) => HEADS.slice(0, h).reduce((a, b) => a + b, 0));
export const ROW = HEADS.reduce((a, b) => a + b, 0);
/** Frames per stretch where nothing is known of the beats. */
const LOOSE = 4;

export function summarise(scores: Scores, beats: readonly number[]): Heard {
  const frames = scores[0]!.length / HEADS[0];
  const starts = new Map([[0, 0]]);
  if (beats.length) for (const time of beats) { const t = Math.round(time / FRAME); if (t > 0 && t < frames) starts.set(t, time); }
  else for (let t = LOOSE; t < frames; t += LOOSE) starts.set(t, t * FRAME);
  const from = [...starts.keys()], sums = new Float32Array(from.length * ROW);
  from.forEach((first, i) => HEADS.forEach((size, h) => {
    for (let t = first; t < (from[i + 1] ?? frames); t++) for (let c = 0; c < size; c++) sums[i * ROW + OFFSETS[h]! + c]! += scores[h]![t * size + c]!;
  }));
  return { times: [...starts.values()], sums };
}

const listened = ({ sums }: Heard, row: number) => sums.subarray(row * ROW, (row + 1) * ROW).some((v) => v !== 0);

/** The parts that were listened to. */
export function known(heard: Heard, duration: number): Loop[] {
  const out: Loop[] = [];
  heard.times.forEach((start, i) => {
    if (!listened(heard, i)) return;
    const end = heard.times[i + 1] ?? duration;
    if (out.length && listened(heard, i - 1)) out.at(-1)!.end = end; else out.push({ start, end });
  });
  return out;
}

/** Keeps only what was heard in a loop, to the nearest beat. */
export function only({ times, sums }: Heard, loop: Loop, duration: number): Heard {
  const out = new Float32Array(sums.length);
  const rows = times.flatMap((start, i) => {
    const middle = (start + (times[i + 1] ?? duration)) / 2;
    return middle >= loop.start && middle < loop.end ? [i] : [];
  });
  // A loop may be shorter than a beat.
  if (!rows.length) rows.push(Math.max(0, times.findLastIndex((t) => t <= loop.start)));
  for (const i of rows) out.set(sums.subarray(i * ROW, (i + 1) * ROW), i * ROW);
  return { times, sums: out };
}

/** Adds what was heard later to what was heard before, which is of no use if the beats have changed since. */
export function combine(before: Heard | null, added: Heard): Heard {
  if (before?.times.length !== added.times.length || before.times.some((t, i) => Math.abs(t - added.times[i]!) > 0.06)) return added;
  const sums = before.sums.slice();
  added.times.forEach((_, i) => { if (listened(added, i)) sums.set(added.sums.subarray(i * ROW, (i + 1) * ROW), i * ROW); });
  return { times: added.times, sums };
}

/** Whether these are still the beats it was summed up by. Shifting them slightly does no harm. */
export function fits(heard: Heard, beats: readonly number[]): boolean {
  // The recording's start and the first beat may be the same; beats past the end of the recording were left out.
  const later = beats.filter((b) => Math.round(b / FRAME) > 0), own = heard.times.slice(1);
  return own.length > 0 && later.length >= own.length && later.length - own.length < 2 && own.every((t, i) => Math.abs(t - later[i]!) < 0.06);
}

/** How unlikely a change is: where nothing is known of the beats, at the start of a bar, and within it. */
export interface Costs { free: number; bar: number; beat: number }
/** From few chords to many. */
export const LEVELS: Costs[] = [{ free: 90, bar: 45, beat: 120 }, { free: 50, bar: 25, beat: 65 }, { free: 30, bar: 15, beat: 40 }, { free: 16, bar: 8, beat: 20 }, { free: 8, bar: 4, beat: 10 }];
export const USUAL = 2;

/**
 * The most likely sequence of chords. They only change on beats, preferably at the start of a bar;
 * without beats, they may change anywhere.
 */
export function decode(heard: Heard, beats: readonly number[], accents: ReadonlySet<number>, costs = LEVELS[USUAL]!): { start: number; state: number }[] {
  const { times, sums } = heard, count = STATES.length;
  const deaf = times.map((_, i) => !listened(heard, i));
  const bars = [...accents].map((i) => beats[i]!).sort((a, b) => a - b);
  const cost = times.map((t) => (!beats.length ? costs.free : bars.some((b) => Math.abs(b - t) < 0.06) ? costs.bar : costs.beat));
  const likely = (row: number, state: State | null) => {
    const at = row * ROW;
    // Nothing is claimed about what was not listened to.
    if (deaf[row]) return state ? -1e4 : 0;
    if (!state) return sums[at]! + sums[at + OFFSETS[1]!]!;
    const [, , classes] = TYPES[state.type]!;
    let sum = sums[at + 1 + classes[0]! * 12 + state.root]! + sums[at + OFFSETS[1]! + 1 + state.bass]!;
    for (let h = 1; h < 5; h++) sum += sums[at + OFFSETS[h + 1]! + classes[h]!]!;
    return sum;
  };
  const best = new Float64Array(count);
  const from: Int16Array[] = [];
  let top = 0;
  for (let t = 0; t < times.length; t++) {
    // Only the best state so far is worth changing from.
    const change = t ? best[top]! - cost[t]! : -Infinity, previous = top;
    const row = new Int16Array(count);
    from.push(row);
    top = 0;
    for (let s = 0; s < count; s++) {
      const stay = best[s]! >= change;
      row[s] = stay ? s : previous;
      if (!stay) best[s] = change;
      best[s]! += likely(t, STATES[s]!);
      if (best[s]! > best[top]!) top = s;
    }
  }
  const out: { start: number; state: number }[] = [];
  for (let t = times.length - 1, state = top; t >= 0; t--) {
    const before = from[t]![state]!;
    if (t === 0 || before !== state) out.unshift({ start: times[t]!, state });
    state = before;
  }
  return out;
}

// --- Corrections -------------------------------------------------------------

/** A stretch whose chord was settled by hand, whatever is detected there. */
export interface Fixed { start: number; end: number; name: string }
const SAME = 0.05;

/** Drops corrections within a loop. */
export const unfix = (all: Fixed[], loop: Loop): Fixed[] =>
  all.flatMap((f) => [{ ...f, end: Math.min(f.end, loop.start) }, { ...f, start: Math.max(f.start, loop.end) }]).filter((f) => f.end - f.start > SAME);

/** Adds a correction, which replaces earlier ones where they overlap. */
export function fix(all: Fixed[], added: Fixed): Fixed[] {
  return [...unfix(all, added), added].sort((a, b) => a.start - b.start);
}

/** Puts the chords `found` in a loop in the place of those there. After it, the chord from before continues, or none if there was none. */
export function replaceChords(chords: Chord[], found: Chord[], { start, end }: Loop, duration: number): Chord[] {
  const first = found.findLast((c) => c.start <= start + SAME), after = chords.findLast((c) => c.start <= end + SAME);
  const out = [
    ...chords.filter((c) => c.start < start - SAME),
    ...(first ? [{ ...first, start }] : []), ...found.filter((c) => c.start > start + SAME && c.start < end - SAME),
    ...(end < duration - SAME ? [{ start: end, name: after?.name ?? '' }] : []),
    ...chords.filter((c) => c.start > end + SAME),
  ];
  return out.filter((c, i) => !i || c.name !== out[i - 1]!.name);
}

/** Puts corrections in the place of what was detected. */
export function correct(chords: Chord[], fixed: Fixed[], duration: number): Chord[] {
  let out = chords;
  for (const { start, end, name } of fixed) {
    const after = out.findLast((c) => c.start <= end + SAME);
    const rest = out.filter((c) => c.start > end + SAME);
    out = [...out.filter((c) => c.start < start - SAME), { start, name }, ...(after && end < duration - SAME ? [{ ...after, start: end }] : []), ...rest];
  }
  return out.filter((c, i) => !i || c.name !== out[i - 1]!.name);
}

// --- Names and keys ----------------------------------------------------------

const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
/** Major keys written with flats; F# major is preferred to Gb major. */
const FLAT_KEYS = new Set([5, 10, 3, 8, 1]);
const relativeMajor = (key: Key) => (key.root + (key.minor ? 3 : 0)) % 12;
/** Name of a note as it is written in this key. */
export const noteName = (note: number, key: Key | null) => (key && !FLAT_KEYS.has(relativeMajor(key)) ? SHARPS : FLATS)[((note % 12) + 12) % 12]!;
export const pretty = (name: string) => name.replaceAll('#', '♯').replace(/(?<=[A-G]|m7|\d)b/g, '♭');
export const keyName = (key: Key) => `${noteName(key.root, key)} ${key.minor ? 'minor' : 'major'}`;
const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };

const LETTERS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** The notes of a key. Each letter is used once, as in written music. */
export function scale(key: Key): string[] {
  const letters = Object.keys(LETTERS), first = letters.indexOf(noteName(key.root, key)[0]!);
  return SCALES[key.minor ? 'minor' : 'major'].map((step, i) => {
    const letter = letters[(first + i) % 7]!, off = (key.root + step - LETTERS[letter]! + 18) % 12 - 6;
    return letter + (off < 0 ? 'b' : '#').repeat(Math.abs(off));
  });
}
const readNote = (text: string) => (LETTERS[text[0]!]! + (text[1] === '#' ? 1 : text[1] === 'b' ? 11 : 0)) % 12;

/** Reads a chord such as "F#m7/A". Its notes are unknown if the type is not one of those above. */
export function parse(name: string): { root: number; bass: number; suffix: string; notes: number[] | null } | null {
  const match = /^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?$/.exec(name);
  if (!match) return null;
  const root = readNote(match[1]!), suffix = match[2]!;
  return { root, suffix, bass: match[3] ? readNote(match[3]) : root, notes: TYPES.find(([s]) => s === suffix)?.[1] ?? null };
}

/** Tidies up a chord typed by hand; null if it is not one. */
export function clean(text: string): string | null {
  const name = text.trim().replaceAll('♯', '#').replaceAll('♭', 'b').replace(/^[a-g]/, (c) => c.toUpperCase()).replace(/\/([a-g])/, (_, c: string) => `/${c.toUpperCase()}`)
    .replace(/^([A-G][#b]?)(?:min|-)/, '$1m').replace(/^([A-G][#b]?)M7/, '$1maj7').replace(/ø7?/, 'm7b5').replace(/[°o](7?)$/, 'dim$1').replace(/\+$/, 'aug');
  return parse(name) && !/\s/.test(name) ? name : null;
}

const write = (root: number, suffix: string, bass: number, key: Key | null) => noteName(root, key) + suffix + (bass === root ? '' : `/${noteName(bass, key)}`);
/** The same chord, with notes named as usual in this key. */
export function respell(name: string, key: Key | null): string {
  const chord = parse(name);
  return chord ? write(chord.root, chord.suffix, chord.bass, key) : name;
}

/** Most semitones the music can be moved by; beyond that, it no longer sounds like itself. */
export const MAX_TRANSPOSE = 12;
export const transposeKey = (key: Key, semitones: number): Key => ({ ...key, root: (key.root + semitones + 12) % 12 });
/** The chord some semitones higher, with notes named as usual in `key`, which is that of the result. */
export function transpose(name: string, semitones: number, key: Key | null): string {
  const chord = parse(name);
  return chord && semitones ? write((chord.root + semitones + 12) % 12, chord.suffix, (chord.bass + semitones + 12) % 12, key) : name;
}

/** Written for the absence of a chord. */
export const NO_CHORD = 'N.C.';
export const label = (chord: Chord) => (chord.name ? pretty(chord.name) : NO_CHORD);

/** How well each note fits a major and a minor key, as measured by Krumhansl and Kessler. */
const PROFILES = {
  major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor: [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
};

/** The key that fits the chords best, judged by how long their notes sound. */
export function findKey(chords: Chord[], duration: number): Key | null {
  const heard = new Array<number>(12).fill(0), total = new Array<number>(12).fill(0);
  chords.forEach((c, i) => {
    const chord = parse(c.name), length = (chords[i + 1]?.start ?? duration) - c.start;
    if (!chord || !(length > 0)) return;
    // The root counts twice, as it carries the harmony.
    for (const note of [0, ...chord.notes ?? [0, 7]]) heard[(chord.root + note) % 12]! += length;
    total[chord.root]! += length;
  });
  if (!heard.some((v) => v > 0)) return null;
  const centred = (v: number[]) => { const mean = v.reduce((a, b) => a + b) / 12; const d = v.map((x) => x - mean); const size = Math.hypot(...d) || 1; return d.map((x) => x / size); };
  const notes = centred(heard);
  let best: Key | null = null, most = -Infinity;
  for (const minor of [false, true]) {
    const profile = centred(PROFILES[minor ? 'minor' : 'major']);
    for (let root = 0; root < 12; root++) {
      const fit = notes.reduce((sum, v, i) => sum + v * profile[(i - root + 12) % 12]!, 0);
      if (fit > most) { most = fit; best = { root, minor }; }
    }
  }
  return best;
}

/** Names what was recognised, in the spelling of the key it is in. */
export function toChords(found: { start: number; state: number }[], duration: number): { chords: Chord[]; key: Key | null } {
  const chords = found.map(({ start, state }) => {
    const s = STATES[state];
    return { start, name: s ? write(s.root, TYPES[s.type]![0], s.bass, null) : '' };
  });
  const key = findKey(chords, duration);
  return { chords: chords.map((c) => ({ ...c, name: respell(c.name, key) })), key };
}

export const chordAt = (chords: Chord[], position: number) => chords.findLastIndex((c) => c.start <= position + 0.02);

/** Fixed to one version of the file, so it cannot change unnoticed. */
const MODEL = 'https://huggingface.co/d0d0d9/prisjam-models/resolve/14b8f423144594e62d1a6c422321a8775f1b3db1/chords_lvc.onnx';

/** Listens to a recording, or a loop in it, given its beats. */
export async function hearChords(audio: ArrayBuffer, beats: number[], loop: Loop | null, progress: (stage: 'download' | 'listen', done: number) => void, signal: AbortSignal): Promise<Heard> {
  // Decoding with this context also converts to the rate the network needs.
  const decoded = await new OfflineAudioContext(1, 1, CHORD_RATE).decodeAudioData(audio);
  const samples = decoded.getChannelData(0).slice();
  if (decoded.numberOfChannels > 1) {
    const right = decoded.getChannelData(1);
    for (let i = 0; i < samples.length; i++) samples[i] = (samples[i]! + right[i]!) / 2;
  }
  signal.throwIfAborted();
  const worker = new Worker(new URL('./chords.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise((ok, fail) => {
      signal.addEventListener('abort', () => fail(signal.reason), { once: true });
      worker.onerror = (e) => fail(new Error(e.message || 'The chord detection could not be started.'));
      worker.onmessage = ({ data }: MessageEvent<ChordsMessage>) => {
        if (data.stage === 'done') ok(data.heard);
        else if (data.stage === 'error') fail(new Error(data.message));
        else progress(data.stage, data.done);
      };
      worker.postMessage({ samples, beats, loop, model: MODEL } satisfies ChordsInput, [samples.buffer]);
    });
  } finally {
    worker.terminate();
  }
}
