import type { Beats } from './beats.ts';
import { lowerBound, type Loop } from './transport.ts';
import type { LyricsInput, LyricsMessage } from './lyrics.worker.ts';

export interface Word { text: string; start: number; end: number }
/** `words` add up to `text`, each with the space before it. Lines written by hand have none. */
export interface LyricLine { start: number; end: number; text: string; words?: Word[] }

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

/**
 * Words heard in a passage, placed in the recording. `heard` counts from the start of the passage.
 * The model is always given 30 s, filled up with silence, for which it may invent words. Those come after the end.
 */
export function placed(heard: { text: string; timestamp: [number, number | null] }[], [from, to]: [number, number]): Word[] {
  const length = to - from;
  const words = heard.filter((w) => w.timestamp[0] < length);
  // If inventing began just before the end, its first word reaches beyond it. A last word merely held is kept.
  if (words.length < heard.length && (words.at(-1)?.timestamp[1] ?? 0) > length) words.pop();
  return words.map(({ text, timestamp: [start, end] }) => ({ text, start: from + start, end: Math.min(to, from + (end ?? start)) }));
}

/** Length in characters up to which a line is comfortable to read, and below which it looks lost. */
const FULL = 48, SHORT = 14;
/** Chinese and Japanese put no spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Puts words together that come in pieces, and repairs timestamps, which now and then run backwards or are missing. */
function wholeWords(pieces: Word[]): Word[] {
  const words: Word[] = [];
  let earliest = 0;
  for (const { text, ...time } of pieces) {
    // For music without singing, the model writes notes.
    if (!text.trim() || (/\p{So}/u.test(text) && !/[\p{L}\p{N}]/u.test(text))) continue;
    const start = Math.max(time.start, earliest), end = Math.max(start, Number.isFinite(time.end) ? time.end : start);
    earliest = start;
    const last = words.at(-1);
    if (last && !/^\s/.test(text) && !(UNSPACED.test(text) || UNSPACED.test(last.text) && /[\p{L}\p{N}]/u.test(text))) {
      last.text += text;
      last.end = Math.max(last.end, end);
    } else words.push({ text, start, end });
  }
  return words;
}

/** How far a line starting at `time` is from where phrases usually start: around the first beat of a bar, or a little before it. From 0 to 1. */
function offBar(bars: number[], time: number): number {
  const i = Math.min(bars.length - 1, Math.max(1, lowerBound(bars, time)));
  const from = bars[i - 1], to = bars[i];
  if (from === undefined || to === undefined || time < from || time > to) return 0;
  const at = (time - from) / (to - from);
  return Math.min(1, 2 * Math.min(at, (1 - at) * 0.6));
}

function lineOf(words: Word[]): LyricLine {
  const line = [...words];
  line[0] = { ...line[0]!, text: line[0]!.text.trimStart() };
  const last = line.pop()!;
  line.push({ ...last, text: last.text.trimEnd().replace(/[,;]$/, '') });
  return { start: line[0]!.start, end: Math.max(...line.map((w) => w.end)), text: line.map((w) => w.text).join(''), words: line };
}

/** Words on the first beat of a loop belong to it, those on the first beat after it do not. As words are timed late, both are later than the beat. */
const EDGE = 0.05;
export const within = (time: number, { start, end }: Loop) => time >= start + (start ? EDGE : 0) && time < end + EDGE;

/** Puts newly detected lines in the place of what was sung in a loop. A line reaching beyond it keeps its other words. */
export function replaceLines(lines: LyricLine[], added: LyricLine[], loop: Loop): LyricLine[] {
  const rest = lines.flatMap((line) => {
    if (!line.words) return within((line.start + line.end) / 2, loop) ? [] : [line];
    if (!line.words.some((w) => within(w.start, loop))) return [line];
    const kept = line.words.filter((w) => !within(w.start, loop));
    return [kept.filter((w) => w.start < loop.end), kept.filter((w) => w.start >= loop.end)].filter((w) => w.length).map(lineOf);
  });
  return [...rest, ...added].sort((a, b) => a.start - b.start);
}

/**
 * Arranges words in lines, broken at pauses, long notes, punctuation and, if `beats` are given, near the start of bars.
 * The model often starts a sung line with a capital instead of ending the one before with a full stop,
 * which `capitals` makes use of. German nouns would be mistaken for that.
 */
export function toLines(pieces: Word[], capitals = false, beats?: Beats): LyricLine[] {
  const words = wholeWords(pieces);
  const bars = beats ? [...beats.accents].sort((a, b) => a - b).map((i) => beats.times[i]!) : [];
  const beatAt = (time: number) => {
    const times = beats?.times ?? [], i = Math.min(times.length - 1, Math.max(1, lowerBound(times, time)));
    return i > 0 ? times[i]! - times[i - 1]! : 0.5;
  };
  const steps = words.slice(1).map((w, i) => w.start - words[i]!.start).sort((a, b) => a - b);
  const usual = Math.max(0.1, steps[steps.length >> 1] ?? 0);

  /** What speaks against a new line before a word; -Infinity if there must be one. */
  const breaks = words.map((word, i) => {
    const last = words[i - 1];
    if (!last) return 0;
    const beat = beatAt(word.start), pause = word.start - last.end;
    // In slow songs, a rest within a phrase can be long.
    if (pause > Math.max(0.8, 1.5 * beat) || /[.!?…。！？]["'”»]?$/.test(last.text)) return -Infinity;
    // Of several in a row, as in names, only the first counts.
    const upper = (text: string) => /^\s\p{Lu}/u.test(text) && !/^\sI\b/.test(text);
    const capital = capitals && upper(word.text) && !upper(last.text);
    // The model often lets a word last until the next one, so a long note may well be a pause.
    const held = Math.min(1, Math.max(0, (word.start - last.start) / usual - 1.5) / 2);
    return 1.5 - 1.5 * Math.min(1, pause / beat) - held - (/[,;:、，]$/.test(last.text) ? 1 : 0) - (capital ? 2.5 : 0) + 1.5 * offBar(bars, word.start);
  });

  // Finds the division that costs least. `best[i]` is that of all words before `i`, whose last line starts at `from[i]`.
  const best = [0], from = [0];
  for (let end = 1; end <= words.length; end++) {
    best[end] = Infinity;
    let length = 0;
    for (let start = end - 1; start >= 0; start--) {
      length += words[start]!.text.length;
      const size = length - 1, over = Math.max(0, size - FULL) / 8, under = Math.max(0, SHORT - size) / SHORT;
      const must = breaks[start] === -Infinity;
      const cost = best[start]! + (must ? 0 : breaks[start]!) + over ** 2 + 2 * under + (size / FULL) ** 2;
      if (cost < best[end]!) { best[end] = cost; from[end] = start; }
      if (must || over > 4) break;
    }
  }
  const lines: LyricLine[] = [];
  for (let end = words.length; end > 0; end = from[end]!) {
    lines.unshift(lineOf(words.slice(from[end], end)));
  }
  return lines.filter((l) => /[\p{L}\p{N}]/u.test(l.text));
}

/** Changes the text of a line. Words that stay keep their time, and new ones share what is left between them. */
export function rewrite(line: LyricLine, text: string): LyricLine {
  if (!line.words) return { ...line, text };
  const old = line.words;
  const texts = text.match(new RegExp(`\\s*(?:${UNSPACED.source}|(?:(?!${UNSPACED.source})\\S)+)`, 'gu')) ?? [];
  const same = (a: string | undefined, b: string | undefined) => a?.trim() === b?.trim();
  const most = Math.min(old.length, texts.length);
  let before = 0, after = 0;
  while (before < most && same(old[before]!.text, texts[before])) before++;
  while (after < most - before && same(old.at(-1 - after)!.text, texts.at(-1 - after))) after++;
  const count = texts.length - before - after, removed = old.slice(before, old.length - after);
  const start = removed[0]?.start ?? old[before - 1]?.end ?? line.start;
  const end = Math.max(start, removed.at(-1)?.end ?? old[old.length - after]?.start ?? line.end);
  const words = texts.map((text, i): Word => {
    if (i < before) return { ...old[i]!, text };
    if (i >= before + count) return { ...old[i - texts.length + old.length]!, text };
    // As many words as before are most likely corrections, one by one.
    if (count === removed.length) return { ...removed[i - before]!, text };
    const each = (end - start) / count;
    return { text, start: start + (i - before) * each, end: start + (i - before + 1) * each };
  });
  return { ...line, text, words };
}

/**
 * How much earlier than their timestamps words and lines light up, in seconds. The model puts words about 0.2 s
 * after they are heard to begin (measured on three songs); the rest is for reading them in time.
 */
const LEAD = 0.3;
/** Whether something starting at `start` should light up. What comes after a loop is not going to be heard. */
const due = (start: number, position: number, loop: Loop | null) => start <= position + LEAD && !(loop && position < loop.end && start >= loop.end);

/** The line being sung, or -1 during longer breaks. */
export function lineAt(lines: LyricLine[], position: number, loop: Loop | null = null): number {
  const index = lines.findLastIndex((l) => due(l.start, position, loop));
  return index >= 0 && position <= lines[index]!.end + 2 ? index : -1;
}

/** The last word of a line that has begun or is about to, or -1. */
export const wordAt = (line: LyricLine | undefined, position: number, loop: Loop | null = null) => line?.words?.findLastIndex((w) => due(w.start, position, loop)) ?? -1;

/** Music around a loop that the model hears as well, in seconds. */
const AROUND = 2;

/** Writes down what is sung, in all of the recording or a loop. `language` is a code such as "de", or empty to detect it. */
export async function detectLyrics(audio: ArrayBuffer, language: string, loop: Loop | null, progress: (stage: 'download' | 'listen', done: number) => void, signal: AbortSignal): Promise<{ words: Word[]; language: string }> {
  // Decoding with this context also converts to the rate the model needs.
  const decoded = await new OfflineAudioContext(1, 1, LYRICS_RATE).decodeAudioData(audio);
  const offset = loop ? Math.max(0, Math.round((loop.start - AROUND) * LYRICS_RATE)) : 0, until = loop ? Math.round((loop.end + AROUND) * LYRICS_RATE) : undefined;
  const samples = decoded.getChannelData(0).slice(offset, until);
  if (decoded.numberOfChannels > 1) {
    const right = decoded.getChannelData(1).subarray(offset, until);
    for (let i = 0; i < samples.length; i++) samples[i] = (samples[i]! + right[i]!) / 2;
  }
  signal.throwIfAborted();
  const worker = new Worker(new URL('./lyrics.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise((ok, fail) => {
      signal.addEventListener('abort', () => fail(signal.reason), { once: true });
      worker.onerror = (e) => fail(new Error(e.message || 'The lyrics detection could not be started.'));
      worker.onmessage = ({ data }: MessageEvent<LyricsMessage>) => {
        if (data.stage === 'done') {
          const words = data.words.map((w) => ({ ...w, start: w.start + offset / LYRICS_RATE, end: w.end + offset / LYRICS_RATE }));
          ok({ words: loop ? words.filter((w) => within(w.start, loop)) : words, language: data.language });
        } else if (data.stage === 'error') fail(new Error(data.message));
        else progress(data.stage, data.done);
      };
      worker.postMessage({ samples, language } satisfies LyricsInput, [samples.buffer]);
    });
  } finally {
    worker.terminate();
  }
}
