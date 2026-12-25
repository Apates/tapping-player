import type { LyricsInput, LyricsMessage } from './lyrics.worker.ts';

export interface LyricLine { start: number; end: number; text: string }
export interface Word { text: string; start: number; end: number }

export const LYRICS_RATE = 16000;
/** Longest passage the speech model takes at once, in seconds, with room for the margins. */
const LONGEST = 27, MARGIN = 0.3, FRAME = 0.1;

/** Languages offered besides automatic detection; the model knows more, but these are the ones it is good at. */
export const LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'sv', 'da', 'no', 'fi', 'cs', 'tr', 'ru', 'uk', 'ja', 'ko', 'zh'];

/**
 * Finds the sung passages, as start and end in seconds. Silence is left out, as the model invents words for it,
 * and cuts are made in pauses where possible.
 */
export function passages(samples: Float32Array, rate = LYRICS_RATE): [number, number][] {
  const size = Math.round(rate * FRAME), levels: number[] = [];
  for (let at = 0; at < samples.length; at += size) {
    const end = Math.min(samples.length, at + size);
    let sum = 0;
    for (let i = at; i < end; i++) sum += samples[i]! ** 2;
    levels.push(Math.sqrt(sum / (end - at)));
  }
  const loud = levels.toSorted((a, b) => a - b)[Math.floor(levels.length * 0.95)] ?? 0;
  if (loud < 1e-4) return [];
  const longest = LONGEST / FRAME;
  const sung: [number, number][] = [];
  levels.forEach((v, i) => {
    if (v <= loud * 0.06) return;
    const last = sung.at(-1);
    if (last && i - last[1] <= 5) last[1] = i + 1; else sung.push([i, i + 1]);
  });
  const joined: [number, number][] = [];
  for (let [from, to] of sung) {
    // Without a pause, cut at the quietest moment of the last seconds.
    while (to - from > longest) {
      let cut = from + longest;
      for (let i = from + longest - 100; i < from + longest; i++) if (levels[i]! < levels[cut]!) cut = i;
      joined.push([from, cut]);
      from = cut;
    }
    const last = joined.at(-1);
    // More context helps the model, so short passages go together.
    if (last && to - last[0] <= longest && from - last[1] < 20) last[1] = to; else joined.push([from, to]);
  }
  const length = samples.length / rate;
  return joined.filter(([a, b]) => b - a > 3).map(([a, b]) => [Math.max(0, a * FRAME - MARGIN), Math.min(length, b * FRAME + MARGIN)]);
}

/** Longest line in characters, and the length from which a comma ends it. */
const FULL = 48, ENOUGH = 20;

/**
 * Arranges words in lines, broken at pauses and punctuation. Words carry their own leading spaces.
 * The model often starts a sung line with a capital instead of ending the one before with a full stop,
 * which `capitals` makes use of. German nouns would be mistaken for that.
 */
export function toLines(words: Word[], capitals = false): LyricLine[] {
  const phrases: { text: string; words: Word[]; end: number }[] = [];
  let earliest = 0;
  for (const word of words) {
    if (!word.text.trim()) continue;
    // Timestamps now and then run backwards or are missing.
    const start = Math.max(word.start, earliest), end = Math.max(start, Number.isFinite(word.end) ? word.end : start);
    earliest = start;
    const last = phrases.at(-1);
    const opens = capitals && !!last && last.text.trim().length >= 12 && /^\s\p{Lu}/u.test(word.text) && !/^\sI\b/.test(word.text);
    if (!last || opens || start - last.end > 0.8 || /[.!?…。！？]["'”»]?$/.test(last.text) || (last.text.trim().length >= ENOUGH && /[,;:]$/.test(last.text))) {
      phrases.push({ text: word.text, words: [{ ...word, start, end }], end });
    } else {
      last.text += word.text;
      last.words.push({ ...word, start, end });
      last.end = Math.max(last.end, end);
    }
  }
  const lines = phrases.flatMap((phrase) => {
    // Long phrases are divided evenly, so that no single word is left over.
    const each = phrase.text.length / Math.ceil(phrase.text.length / FULL);
    const parts: LyricLine[] = [];
    let before = 0;
    for (const { text, start, end } of phrase.words) {
      const line = parts.at(-1);
      // A word belongs where its middle falls. Some words come in pieces, which must stay together.
      if (!line || (before + text.length / 2 > parts.length * each && /^\s/.test(text))) parts.push({ start, end, text });
      else { line.text += text; line.end = Math.max(line.end, end); }
      before += text.length;
    }
    return parts;
  });
  for (const l of lines) l.text = l.text.trim().replace(/[,;]$/, '');
  return lines.filter((l) => /[\p{L}\p{N}]/u.test(l.text));
}

/** The line being sung, or -1 during longer breaks. Lines light up slightly early, to be read in time. */
export function lineAt(lines: LyricLine[], position: number): number {
  const index = lines.findLastIndex((l) => l.start <= position + 0.15);
  return index >= 0 && position <= lines[index]!.end + 2 ? index : -1;
}

/** Writes down what is sung. `language` is a code such as "de", or empty to detect it. */
export async function detectLyrics(audio: ArrayBuffer, language: string, progress: (stage: 'download' | 'listen', done: number) => void, signal: AbortSignal): Promise<{ lines: LyricLine[]; language: string }> {
  // Decoding with this context also converts to the rate the model needs.
  const decoded = await new OfflineAudioContext(1, 1, LYRICS_RATE).decodeAudioData(audio);
  const samples = decoded.getChannelData(0).slice();
  if (decoded.numberOfChannels > 1) {
    const right = decoded.getChannelData(1);
    for (let i = 0; i < samples.length; i++) samples[i] = (samples[i]! + right[i]!) / 2;
  }
  signal.throwIfAborted();
  const worker = new Worker(new URL('./lyrics.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise((ok, fail) => {
      signal.addEventListener('abort', () => fail(signal.reason), { once: true });
      worker.onerror = (e) => fail(new Error(e.message || 'The lyrics detection could not be started.'));
      worker.onmessage = ({ data }: MessageEvent<LyricsMessage>) => {
        if (data.stage === 'done') ok({ lines: toLines(data.words, data.language !== 'de'), language: data.language });
        else if (data.stage === 'error') fail(new Error(data.message));
        else progress(data.stage, data.done);
      };
      worker.postMessage({ samples, language } satisfies LyricsInput, [samples.buffer]);
    });
  } finally {
    worker.terminate();
  }
}
