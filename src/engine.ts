import createStretch from 'signalsmith-stretch';
// Loaded as an untouched file: minifying the worklet source would break it.
import stretchUrl from '../node_modules/signalsmith-stretch/SignalsmithStretch.mjs?url';
import stemsUrl from './stems.worklet.js?url&no-inline';
import { clicksBetween, positionAt, type Loop, type Segment } from './transport.ts';

createStretch.moduleUrl = stretchUrl;

/** Head start that lets the stretcher absorb its own latency before a change. */
const LEAD = 0.12;
/** How far ahead clicks are scheduled. Generous, as timers in hidden tabs run once per second. */
const LOOKAHEAD = 1.5;

interface Pending { segment: Segment; jump: boolean }

export class Engine {
  readonly ctx = new AudioContext({ latencyHint: 'interactive' });
  duration = 0;
  playing = false;
  onEnded = () => {};

  #node: StretchNode | null = null;
  #music = this.ctx.createGain();
  #clicks = this.ctx.createGain();
  #sounds = [this.#tick(1100), this.#tick(1700)] as const;
  #segment: Segment = { time: 0, position: 0, rate: 1, loop: null };
  #pending: Pending | null = null;
  /** Still being heard just after a change of speed or loop. */
  #outgoing: Segment | null = null;
  #semitones = 0;
  #beats: number[] = [];
  #accents = new Set<number>();
  #scheduledTo = 0;
  #clockOffset = 0;
  #clockRead = 0;
  #live: { source: AudioBufferSourceNode; time: number }[] = [];

  constructor() {
    this.#music.connect(this.ctx.destination);
    this.#clicks.connect(this.ctx.destination);
    setInterval(() => this.#pump(), 100);
  }

  /** Loads a recording, to be played from its stems if there are any. */
  async load(audio: AudioBuffer, stems: Int16Array<ArrayBuffer>[] | null) {
    this.pause();
    this.#node ??= await this.#createNode();
    await this.setSource(audio, stems);
    this.duration = audio.duration;
    this.#segment = { time: 0, position: 0, rate: this.#segment.rate, loop: null };
    this.#beats = [];
  }

  /** Switches between recording and stems, also while playing. */
  async setSource(audio: AudioBuffer | null, stems: Int16Array<ArrayBuffer>[] | null) {
    const node = this.#node!;
    const channels = stems ?? Array.from({ length: Math.min(2, audio!.numberOfChannels) }, (_, c) => audio!.getChannelData(c).slice());
    // Sent together, so there is no audible gap.
    await Promise.all([node.dropBuffers(), node.addBuffers(channels, channels.map((c) => c.buffer))]);
  }

  setStemGains(gains: number[]) {
    gains.forEach((v, i) => this.#node?.parameters.get(`stem${i}`)?.setTargetAtTime(v, this.ctx.currentTime, 0.01));
  }

  async #createNode() {
    await this.ctx.audioWorklet.addModule(stemsUrl);
    // The unused input is required: without one the library's processor crashes while idle.
    const node = await createStretch(this.ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    node.connect(this.#music);
    return node;
  }

  get rate() { return (this.#pending?.segment ?? this.#segment).rate; }
  get loop() { return (this.#pending?.segment ?? this.#segment).loop; }

  /** Position currently heard, allowing for the output device's delay. */
  get position() {
    if (!this.playing) return this.#segment.position;
    const now = this.#displayTime();
    const p = this.#pending;
    // Show a jump at once rather than after the scheduling delay.
    let s = p && (p.jump || now >= p.segment.time) ? p.segment : this.#segment;
    if (s === this.#segment && now < s.time && this.#outgoing) s = this.#outgoing;
    return Math.min(this.duration, positionAt(s, now));
  }

  /**
   * Audio-clock time being heard now. The browser advances its audio clock and latency
   * estimate in uneven steps, so this runs on the system clock and drifts gently towards them.
   */
  #displayTime() {
    const now = performance.now() / 1000;
    const error = this.ctx.currentTime - (this.ctx.outputLatency || 0) - (now + this.#clockOffset);
    const elapsed = now - this.#clockRead;
    this.#clockRead = now;
    this.#clockOffset += Math.abs(error) > 0.08 ? error : error * (1 - Math.exp(-elapsed));
    return now + this.#clockOffset;
  }

  async play() {
    if (this.playing || !this.#node) return;
    await this.ctx.resume();
    if (this.playing) return;
    this.playing = true;
    if (this.#segment.position >= this.duration - 0.05) this.#segment.position = 0;
    this.#change({ position: this.#segment.position });
  }

  pause() {
    if (!this.playing) return;
    const position = this.position;
    this.#segment = { ...(this.#pending?.segment ?? this.#segment), position };
    this.#pending = this.#outgoing = null;
    this.playing = false;
    this.#cancelClicks(0);
    void this.#node?.schedule({ active: false, output: this.ctx.currentTime, input: position, rate: 1, loopStart: 0, loopEnd: 0, semitones: this.#semitones });
  }

  seek(position: number) { this.#change({ position: Math.min(this.duration, Math.max(0, position)) }); }
  setRate(rate: number) { this.#change({ rate }); }
  /** Raises the pitch of the music, but not of the click. */
  setSemitones(semitones: number) { this.#semitones = semitones; this.#change({}); }
  setLoop(loop: Loop | null) { this.#change({ loop }); }

  setMusicVolume(v: number) { this.#music.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.01); }
  setClickVolume(v: number) { this.#clicks.gain.setTargetAtTime(v * v, this.ctx.currentTime, 0.01); }

  setBeats(beats: number[], accents: Set<number>) {
    this.#beats = beats;
    this.#accents = accents;
    const from = this.ctx.currentTime + 0.02;
    this.#cancelClicks(from);
    this.#scheduledTo = Math.min(this.#scheduledTo, from);
    this.#pump();
  }

  /** Applies a change slightly in the future, for music and clicks alike. */
  #change(update: { position?: number; rate?: number; loop?: Loop | null }) {
    const now = this.ctx.currentTime;
    const time = now + LEAD;
    this.#settle(now);
    const base = this.#pending?.segment ?? this.#segment;
    let position = update.position;
    let jump = position !== undefined;
    if (position === undefined) {
      if (!this.playing) position = this.#segment.position;
      else if (this.#pending?.jump) { position = positionAt(base, now); jump = true; }
      else position = positionAt(this.#segment, time);
    }
    const loop = update.loop !== undefined ? update.loop : base.loop;
    // Leaving the loop's right edge always means going back to its start.
    if (loop && position >= loop.end) { position = loop.start; jump = true; }
    const segment: Segment = { time, position, rate: update.rate ?? base.rate, loop };

    if (!this.playing) {
      this.#segment = segment;
      return;
    }
    this.#pending = { segment, jump };
    this.#cancelClicks(time);
    this.#scheduledTo = Math.min(this.#scheduledTo, time);
    void this.#node!.schedule({
      active: true, output: time, input: position, rate: segment.rate,
      loopStart: loop?.start ?? 0, loopEnd: loop?.end ?? 0, semitones: this.#semitones,
    });
    this.#pump();
  }

  /** Promotes a pending segment once its time has come. */
  #settle(now: number) {
    if (this.#pending && now >= this.#pending.segment.time) {
      this.#outgoing = this.#pending.jump ? null : this.#segment;
      this.#segment = this.#pending.segment;
      this.#pending = null;
    }
  }

  #pump() {
    if (!this.playing) return;
    const now = this.ctx.currentTime;
    // Keep the old segment while its tail is still audible or being displayed.
    this.#live = this.#live.filter((l) => l.time > now - 0.2);
    const next = this.#pending?.segment ?? this.#segment;
    const from = Math.max(this.#scheduledTo, now, next.time);
    const to = now + LOOKAHEAD;
    if (to > from) {
      for (const c of clicksBetween(next, from, to, this.#beats)) {
        const source = this.ctx.createBufferSource();
        source.buffer = this.#sounds[this.#accents.has(c.beat) ? 1 : 0];
        source.connect(this.#clicks);
        source.start(c.time);
        this.#live.push({ source, time: c.time });
      }
      this.#scheduledTo = to;
    }
    this.#settle(now - (this.ctx.outputLatency || 0));
    if (this.position >= this.duration) {
      this.pause();
      this.onEnded();
    }
  }

  #cancelClicks(from: number) {
    this.#live = this.#live.filter(({ source, time }) => {
      if (time < from) return true;
      source.stop();
      source.disconnect();
      return false;
    });
    if (from === 0) this.#scheduledTo = 0;
  }

  #tick(frequency: number) {
    const { sampleRate } = this.ctx;
    const buffer = this.ctx.createBuffer(1, Math.round(sampleRate * 0.05), sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      data[i] = Math.sin(2 * Math.PI * frequency * t) * Math.exp(-t * 110) * Math.min(1, t * 4000);
    }
    return buffer;
  }
}
