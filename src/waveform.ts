import { lowerBound, type Loop } from './transport.ts';
import type { Checkpoint } from './store.ts';
import { describe, type Section } from './beats.ts';
import { chordAt, label, type Chord } from './chords.ts';

const PEAKS_PER_SECOND = 100;

export interface Scene {
  duration: number; position: number; peaks: Float32Array;
  beats: number[]; accents: Set<number>; sections: Section[];
  loop: Loop | null; checkpoints: Checkpoint[]; chords: Chord[];
}

export function computePeaks(audio: AudioBuffer): Float32Array {
  const data = audio.getChannelData(0);
  const step = audio.sampleRate / PEAKS_PER_SECOND;
  const peaks = new Float32Array(Math.ceil(data.length / step));
  let max = 1e-6;
  for (let i = 0; i < peaks.length; i++) {
    const end = Math.min(data.length, Math.floor((i + 1) * step));
    let p = 0;
    for (let j = Math.floor(i * step); j < end; j++) p = Math.max(p, Math.abs(data[j]!));
    peaks[i] = p;
    max = Math.max(max, p);
  }
  return peaks.map((p) => p / max);
}

export type DragMode = 'start' | 'end' | 'scrub';

/** Peaks per bar and bar pitch (CSS pixels) of the scrolling view: about 83 pixels per second. */
const DETAIL_PEAKS = 6, DETAIL_PITCH = 5;
const LABELS = 20;
/** Height of the chords below the waveform. */
const LANE = 26;
/** Widths of the handles at the top, which snap, and at the bottom, which do not. */
const WIDE = 14, NARROW = 10;
const handleHeight = (width: number) => Math.round(width * 1.2);

/** What a handle moves: a checkpoint, or the tempo change with this index. */
export interface Handle { target: Checkpoint | number; time: number; free: boolean }

/** A square with a point at `tip`, facing the line. A negative height makes it point up. */
function drawHandle(g: CanvasRenderingContext2D, x: number, tip: number, width: number, height: number) {
  const base = tip - height, half = width / 2, shoulder = tip - Math.sign(height) * half;
  g.beginPath();
  g.moveTo(x - half, base);
  g.lineTo(x + half, base);
  g.lineTo(x + half, shoulder);
  g.lineTo(x, tip);
  g.lineTo(x - half, shoulder);
  g.fill();
}

/**
 * Height of bar `index`. Bars are tied to the recording, not the screen: a bar covers
 * the same audio in every frame, which is what keeps a scrolling waveform from flickering.
 */
export function barPeak(peaks: Float32Array, index: number, size: number): number {
  let p = 0;
  for (let i = Math.max(0, index * size), end = Math.min(peaks.length, (index + 1) * size); i < end; i++) p = Math.max(p, peaks[i]!);
  return p;
}

export class Waveform {
  canvas: HTMLCanvasElement;
  scrolling: boolean;
  constructor(canvas: HTMLCanvasElement, scrolling: boolean) {
    this.canvas = canvas;
    this.scrolling = scrolling;
  }

  /** CSS pixels per second. */
  scale(s: Scene) {
    if (!this.scrolling) return this.canvas.clientWidth / s.duration;
    const ratio = devicePixelRatio || 1;
    return (Math.round(DETAIL_PITCH * ratio) / ratio / DETAIL_PEAKS) * PEAKS_PER_SECOND;
  }

  timeAt(s: Scene, clientX: number) {
    const box = this.canvas.getBoundingClientRect();
    const x = clientX - box.left;
    return this.scrolling ? s.position + (x - box.width / 2) / this.scale(s) : x / this.scale(s);
  }

  hit(s: Scene, clientX: number): DragMode {
    if (!s.loop) return 'scrub';
    const t = this.timeAt(s, clientX), scale = this.scale(s);
    const ds = Math.abs(t - s.loop.start) * scale, de = Math.abs(t - s.loop.end) * scale;
    if (Math.min(ds, de) > (this.scrolling ? 22 : 12)) return 'scrub';
    return ds < de ? 'start' : 'end';
  }

  /** The handle closest to this point. Those at the bottom move freely, without snapping. */
  handleAt(s: Scene, clientX: number, clientY: number): Handle | null {
    if (!this.scrolling) return null;
    const box = this.canvas.getBoundingClientRect();
    const px = clientX - box.left, py = clientY - box.top, scale = this.scale(s);
    const labels = (s.sections.length > 1 ? LABELS : 0) + (s.chords.length ? LANE : 0);
    let best: Handle | null = null, nearest = Infinity;
    const consider = (target: Handle['target'], time: number, from: number, to: number) => {
      const dx = Math.abs(box.width / 2 + (time - s.position) * scale - px);
      if (dx > 18) return;
      for (const [y, free] of [[from + handleHeight(WIDE) / 2, false], [to - handleHeight(NARROW) / 2, true]] as const) {
        const distance = Math.hypot(dx, y - py);
        if (Math.abs(y - py) <= 18 && distance < nearest) { best = { target, time, free }; nearest = distance; }
      }
    };
    for (const c of s.checkpoints) consider(c, c.time, 0, box.height - labels);
    s.sections.forEach((c, i) => { if (i) consider(i, c.start, LABELS, box.height); });
    return best;
  }

  /** Index of the tempo change whose label is at this point, or -1. */
  changeAt(s: Scene, clientX: number, clientY: number): number {
    const fromBottom = this.canvas.getBoundingClientRect().bottom - clientY;
    if (!this.scrolling || s.sections.length < 2 || fromBottom > LABELS + 6) return -1;
    const time = this.timeAt(s, clientX), scale = this.scale(s);
    const index = s.sections.findLastIndex((c) => (c.start - time) * scale < 8);
    return index > 0 && (time - s.sections[index]!.start) * scale < 130 ? index : -1;
  }

  /** Draws in whole device pixels, so the picture moves as one rigid piece. */
  draw(s: Scene, colors: Record<string, string>) {
    const { canvas, scrolling } = this;
    const ratio = devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * ratio), full = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== w || canvas.height !== full) {
      canvas.width = w;
      canvas.height = full;
    }
    const g = canvas.getContext('2d')!;
    g.clearRect(0, 0, w, full);
    if (!s.duration || !w) return;
    const px = (css: number) => Math.round(css * ratio);
    // Chords and labels of tempo changes are below the waveform, those of checkpoints above it.
    const below = full - (scrolling && s.sections.length > 1 ? px(LABELS) : 0);
    const h = below - (scrolling && s.chords.length ? px(LANE) : 0);
    const scale = this.scale(s) * ratio;
    const origin = scrolling ? Math.round(s.position * scale) - Math.round(w / 2) : 0;
    const x = (t: number) => Math.round(t * scale) - origin;
    const head = x(s.position);
    const top = scrolling ? px(LABELS) : 0;
    const line = px(2);

    /** A line between its two handles, which point at each other. */
    const handles = (cx: number, from: number, to: number) => {
      const wide = px(handleHeight(WIDE)), narrow = px(handleHeight(NARROW));
      g.fillRect(cx - line / 2, from + wide / 2, line, to - narrow / 2 - from - wide / 2);
      drawHandle(g, cx, from + wide, px(WIDE), wide);
      drawHandle(g, cx, to - narrow, px(NARROW), -narrow);
    };

    if (s.loop) {
      g.globalAlpha = 0.24;
      g.fillStyle = colors.accent!;
      g.fillRect(x(s.loop.start), top, x(s.loop.end) - x(s.loop.start), h - top);
      g.globalAlpha = 1;
    }

    if (scrolling) {
      for (let i = lowerBound(s.beats, origin / scale); i < s.beats.length && x(s.beats[i]!) < w; i++) {
        const strong = s.accents.has(i);
        g.fillStyle = strong ? colors.text! : colors.muted!;
        g.globalAlpha = strong ? 0.5 : 0.22;
        g.fillRect(x(s.beats[i]!), top, px(1), h - top);
      }
      g.globalAlpha = 1;
    }

    const size = scrolling ? DETAIL_PEAKS : Math.max(1, Math.round((3 * ratio * PEAKS_PER_SECOND) / scale));
    const pitch = (size / PEAKS_PER_SECOND) * scale;
    const width = Math.max(1, Math.round(pitch * 0.6));
    const middle = top + Math.round((h - top) / 2), half = (h - top) / 2 - px(4);
    const last = Math.min(Math.ceil(s.peaks.length / size), Math.ceil((origin + w) / pitch));
    for (let i = Math.max(0, Math.floor(origin / pitch)); i < last; i++) {
      const bx = Math.round(i * pitch) - origin;
      const height = Math.max(px(1), Math.round(barPeak(s.peaks, i, size) * half));
      g.fillStyle = bx < head ? colors.accent! : colors.wave!;
      g.fillRect(bx, middle - height, width, height * 2);
    }

    if (s.loop) {
      g.fillStyle = colors.accent!;
      for (const [t, end] of [[s.loop.start, false], [s.loop.end, true]] as const) {
        g.fillRect(x(t) - line / 2, top, line, h - top);
        if (scrolling) {
          // At mid-height, clear of the checkpoint handles.
          const grip = px(14);
          g.fillRect(end ? x(t) - grip : x(t), middle - px(15), grip, px(30));
        }
      }
    }
    if (scrolling && s.chords.length) {
      const current = chordAt(s.chords, s.position);
      g.font = `600 ${px(15)}px system-ui, sans-serif`;
      for (let i = Math.max(0, chordAt(s.chords, origin / scale)); i < s.chords.length; i++) {
        const from = x(s.chords[i]!.start), to = i + 1 < s.chords.length ? x(s.chords[i + 1]!.start) : x(s.duration);
        if (from > w) break;
        const gap = px(1);
        g.fillStyle = i === current ? colors.accent! : colors.wave!;
        g.globalAlpha = i === current ? 0.3 : 0.25;
        g.fillRect(from + gap, h + px(3), to - from - 2 * gap, below - h - px(4));
        g.globalAlpha = 1;
        g.save();
        g.beginPath();
        g.rect(from, h, to - from - 2 * gap, below - h);
        g.clip();
        g.fillStyle = !s.chords[i]!.name ? colors.muted! : i === current ? colors.accent! : colors.text!;
        // The name of a long chord stays in view while it lasts.
        const text = label(s.chords[i]!), room = to - px(6) - g.measureText(text).width;
        g.fillText(text, Math.max(from + px(6), Math.min(px(6), room)), below - px(8));
        g.restore();
      }
    }
    g.font = `600 ${px(13)}px system-ui, sans-serif`;
    s.checkpoints.forEach((c, i) => {
      const cx = x(c.time);
      const room = (s.checkpoints[i + 1] ? x(s.checkpoints[i + 1]!.time) : Infinity) - cx - px(20);
      if (cx > w || cx + Math.min(room, px(300)) < 0) return;
      g.fillStyle = colors.mark!;
      if (!scrolling) { g.fillRect(cx - line / 2, 0, line, h); return; }
      handles(cx, 0, h);
      if (room < px(12)) return;
      let name = c.name;
      while (name.length > 1 && g.measureText(name).width > Math.min(room, px(280))) name = name.slice(0, -1);
      g.fillText(name, cx + px(10), px(14));
    });
    g.fillStyle = colors.change!;
    s.sections.forEach((section, i) => {
      const cx = x(section.start);
      if (!i || cx > w || cx < -px(200)) return;
      if (!scrolling) { g.fillRect(cx - line / 2, top, line, full - top); return; }
      handles(cx, top, full);
      const next = s.sections[i + 1];
      g.save();
      g.beginPath();
      g.rect(cx, below, next ? x(next.start) - cx - px(6) : w, full - below);
      g.clip();
      g.fillText(describe(section), cx + px(10), full - px(5));
      g.restore();
    });
    g.fillStyle = colors.text!;
    g.fillRect(head - line / 2, 0, line, h);
  }
}
