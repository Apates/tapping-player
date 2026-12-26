/** Practice files carry a track with its stems and settings to another device. They are plain, uncompressed ZIP archives. */
import type { Track } from './store.ts';
import type { LyricLine, Word } from './lyrics.ts';
import { clean, LEVELS, MAX_TRANSPOSE, ROW, type Chord, type Fixed, type Heard, type Key } from './chords.ts';
import { MAX_STEMS, type Stem } from './stems.ts';
import type { Loop } from './transport.ts';

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let k = 0; k < 8; k++) i = i & 1 ? (i >>> 1) ^ 0xedb88320 : i >>> 1;
  return i;
});
function crc32(data: Uint8Array) {
  let crc = -1;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return ~crc >>> 0;
}

export interface Entry { name: string; data: Uint8Array<ArrayBuffer> }

export function zip(entries: Entry[]): Blob {
  const parts: Uint8Array<ArrayBuffer>[] = [], directory: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const label = new TextEncoder().encode(name);
    const local = new Uint8Array(30 + label.length), central = new Uint8Array(46 + label.length);
    const l = new DataView(local.buffer), c = new DataView(central.buffer);
    l.setUint32(0, 0x04034b50, true);
    // Version, UTF-8 names, no compression, and 1 January 1980 as the date.
    [20, 0x800, 0, 0, 33].forEach((v, i) => l.setUint16(4 + 2 * i, v, true));
    l.setUint32(14, crc32(data), true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, data.length, true);
    l.setUint16(26, label.length, true);
    local.set(label, 30);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    central.set(local.subarray(4, 30), 6);
    c.setUint32(42, offset, true);
    central.set(label, 46);
    parts.push(local, data);
    directory.push(central);
    offset += local.length + data.length;
  }
  const end = new Uint8Array(22), e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, entries.length, true);
  e.setUint16(10, entries.length, true);
  e.setUint32(12, directory.reduce((n, d) => n + d.length, 0), true);
  e.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end], { type: 'application/zip' });
}

export function unzip(buffer: ArrayBuffer): Map<string, ArrayBuffer> {
  const view = new DataView(buffer), out = new Map<string, ArrayBuffer>();
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('The archive is incomplete.');
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    const size = view.getUint32(at + 24, true), label = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true);
    if (view.getUint16(at + 10, true) !== 0) throw new Error('The archive is compressed.');
    const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (from + size > buffer.byteLength) throw new Error('The archive is incomplete.');
    out.set(new TextDecoder().decode(new Uint8Array(buffer, at + 46, label)), buffer.slice(from, from + size));
    at += 46 + label + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return out;
}

export const isZip = (data: ArrayBuffer) => data.byteLength > 22 && new DataView(data).getUint32(0, true) === 0x04034b50;

export function pack(track: Track, audio: ArrayBuffer, stems: ArrayBuffer[], heard: Heard | null = null): Blob {
  const { id: _, added: __, ...settings } = track;
  return zip([
    { name: 'track.json', data: new TextEncoder().encode(JSON.stringify({ practiceFile: 1, ...settings, ...(heard && { heardTimes: heard.times }) }, null, 1)) },
    { name: 'original', data: new Uint8Array(audio) },
    ...stems.map((data, i) => ({ name: `stem-${i + 1}`, data: new Uint8Array(data) })),
    ...(heard ? [{ name: 'heard', data: new Uint8Array(heard.sums.buffer, heard.sums.byteOffset, heard.sums.byteLength) }] : []),
  ]);
}

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const list = <T>(v: unknown, fits: (x: Record<string, unknown>) => boolean) => (Array.isArray(v) && v.every((x) => record(x) && fits(x)) ? v as T[] : null);

/** Reads a practice file. Settings that make no sense are left out, as they would break the track for good. */
export function unpack(buffer: ArrayBuffer): { settings: Omit<Track, 'id' | 'added'>; audio: ArrayBuffer; stems: ArrayBuffer[]; heard: Heard | null } {
  const files = unzip(buffer);
  const json = files.get('track.json'), audio = files.get('original');
  const raw: unknown = json && JSON.parse(new TextDecoder().decode(json));
  if (!record(raw) || raw.practiceFile !== 1 || !audio) throw new Error('This is not a practice file.');
  const checkpoints = list<Track['checkpoints'][number]>(raw.checkpoints, (c) => typeof c.id === 'string' && typeof c.name === 'string' && number(c.time)) ?? [];
  const { tempo, loop, loopFrom } = raw;
  const goodTempo = record(tempo) && Array.isArray(tempo.tracked) && tempo.tracked.every(number) && (tempo.sections as unknown[])?.length > 0
    && !!list(tempo.sections, (s) => number(s.start) && number(s.bpm) && s.bpm > 0 && number(s.beatsPerBar) && s.beatsPerBar > 0 && number(s.unit));
  const goodLoop = record(loop) && number(loop.start) && number(loop.end) && loop.end > loop.start && checkpoints.some((c) => c.id === loopFrom);
  const stems = list<Stem>(raw.stems, (s) => typeof s.name === 'string' && number(s.volume) && s.volume >= 0 && s.volume <= 1) ?? [];
  const lyrics = list<LyricLine>(raw.lyrics, (l) => typeof l.text === 'string' && number(l.start) && number(l.end))?.map(({ start, end, text, words }) => {
    const timed = list<Word>(words, (w) => typeof w.text === 'string' && number(w.start) && number(w.end))?.map(({ text, start, end }) => ({ text, start, end }));
    return { start, end, text, ...(timed?.length && timed.map((w) => w.text).join('') === text && { words: timed }) };
  });
  const chordName = (name: unknown) => name === '' || (typeof name === 'string' && clean(name) === name);
  const chords = list<Chord>(raw.chords, (c) => number(c.start) && chordName(c.name))?.map(({ start, name }) => ({ start, name }));
  const fixed = list<Fixed>(raw.fixed, (f) => number(f.start) && number(f.end) && f.end > f.start && chordName(f.name))?.map(({ start, end, name }) => ({ start, end, name }));
  const { key, chordLevel, heardTimes } = raw, sums = files.get('heard');
  const goodHeard = !!sums && Array.isArray(heardTimes) && heardTimes.length > 0 && heardTimes.every(number) && sums.byteLength === heardTimes.length * ROW * 4
    && new Float32Array(sums).every(Number.isFinite);
  const goodKey = record(key) && Number.isInteger(key.root) && (key.root as number) >= 0 && (key.root as number) < 12;
  const sounds = stems.map((_, i) => files.get(`stem-${i + 1}`));
  const separated = list<Loop>(raw.separated, (r) => number(r.start) && number(r.end) && r.end > r.start)?.map(({ start, end }) => ({ start, end }));
  const complete = stems.length > 0 && stems.length <= MAX_STEMS && sounds.every((s) => !!s);
  return {
    settings: {
      name: typeof raw.name === 'string' ? raw.name : 'Practice file',
      tempo: goodTempo ? tempo as unknown as Track['tempo'] : null,
      checkpoints,
      loop: goodLoop ? loop as unknown as Track['loop'] : null,
      loopFrom: goodLoop ? loopFrom as string : null,
      rate: number(raw.rate) && raw.rate >= 0.3 && raw.rate <= 1.5 ? raw.rate : 1,
      ...(Number.isInteger(raw.transpose) && raw.transpose !== 0 && Math.abs(raw.transpose as number) <= MAX_TRANSPOSE && { transpose: raw.transpose as number }),
      ...(lyrics?.length && { lyrics: lyrics.sort((a, b) => a.start - b.start) }),
      ...(chords?.length && { chords: chords.sort((a, b) => a.start - b.start) }),
      ...(goodKey && { key: { root: key.root as number, minor: !!key.minor } satisfies Key }),
      ...(fixed?.length && { fixed: fixed.sort((a, b) => a.start - b.start) }),
      ...(number(chordLevel) && LEVELS[chordLevel] && { chordLevel }),
      ...(complete && { stems: stems.map(({ name, volume, muted, solo }) => ({ name, volume, muted: !!muted, solo: !!solo })) }),
      ...(complete && separated?.length && { separated }),
    },
    audio,
    stems: complete ? sounds as ArrayBuffer[] : [],
    heard: goodHeard ? { times: heardTimes as number[], sums: new Float32Array(sums) } : null,
  };
}
