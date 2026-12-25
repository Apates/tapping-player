import { Engine } from './engine.ts';
import {
  addChange, describe, firstBar, gridFor, layOut, METRES, metre, moveStart, nearestIndex, nudge, removeChange, scaleTempo, sectionAt, setBpm, setMetre,
  shiftBeats,
  type TempoMap,
} from './beats.ts';
import { ENOUGH_TAPS, PAUSE, readable, Taps } from './tap.ts';
import { closePopover, openPopover, trigger } from './popover.ts';
import { computePeaks, Waveform, type DragMode, type Handle, type Scene } from './waveform.ts';
import { addTrack, deleteTrack, listTracks, loadAudio, loadStems, saveStems, saveTrack, type Checkpoint, type Track } from './store.ts';
import { nextQuestion, type Question, type Topic } from './questions.ts';
import { decodeStems, gains, hasGpu, MAX_MINUTES, MAX_STEMS, nameFromFile, newStem, separateStems, type StemFile } from './stems.ts';
import { isZip, pack, unpack } from './practice.ts';
import type { AnalysisResult, Hints } from './analysis.worker.ts';

const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const MIN_LOOP = 0.2;
/** Checkpoints closer together than this count as the same. */
const MIN_PART = 0.05;

const engine = new Engine();
const detail = new Waveform($<HTMLCanvasElement>('detail'), true);
const overview = new Waveform($<HTMLCanvasElement>('overview'), false);
const css = getComputedStyle(document.documentElement);
const colors = Object.fromEntries(['text', 'muted', 'accent', 'wave', 'loop', 'mark', 'change'].map((n) => [n, css.getPropertyValue(`--${n}`).trim()]));

let track: Track | null = null;
let peaks: Float32Array = new Float32Array();
let mono: { samples: Float32Array; sampleRate: number } | null = null;
/** The recording as decoded, needed to separate it. Not kept along with stems, as both together take much memory. */
let recording: AudioBuffer | null = null;
let beats: number[] = [];
let accents = new Set<number>();
let clickOn = false;
/** Ignores results of a load that was overtaken by another one. */
let loadId = 0;

const format = (t: number) => `${Math.floor(t / 60)}:${(Math.floor((t % 60) * 10) / 10).toFixed(1).padStart(4, '0')}`;

let statusTimer = 0;
function status(text: string, error = false, undo?: () => void) {
  clearTimeout(statusTimer);
  const toast = $('toast'), button = toast.querySelector('button')!;
  toast.querySelector('span')!.textContent = text;
  toast.classList.toggle('error', error);
  toast.classList.toggle('shown', !!text);
  button.hidden = !undo;
  button.onclick = () => { undo?.(); status(''); };
  if (text && !text.endsWith('…')) statusTimer = window.setTimeout(() => status(''), error || undo ? 8000 : 5000);
}

let saveTimer = 0;
let unsaved: Track | null = null;
function save() {
  unsaved = track;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flush, 300);
}
function flush() {
  clearTimeout(saveTimer);
  if (unsaved) saveTrack(unsaved).catch((e) => status(`Could not save: ${e.message}`, true));
  unsaved = null;
}

// --- Library -------------------------------------------------------------

async function refreshLibrary() {
  const all = await listTracks();
  $('library-list').replaceChildren(...all.map((t) => {
    const pick = document.createElement('button');
    pick.className = 'pick';
    pick.textContent = t.name;
    if (t.id === track?.id) pick.setAttribute('aria-current', 'true');
    pick.onclick = () => { closePopover(); void choose(t.id); };
    const li = document.createElement('li');
    li.append(pick, iconButton('trash', `Delete ${t.name}`, () => void removeTrack(t)));
    return li;
  }));
  $('title').textContent = track?.name ?? 'Tapping Player';
  $('open-library').hidden = !all.length;
  $('empty').hidden = all.length > 0;
  $('export').hidden = !track;
  return all;
}

async function choose(id: string) {
  flush();
  const next = (await listTracks()).find((t) => t.id === id);
  if (next && next.id !== track?.id) await open(next);
  await refreshLibrary();
}

async function removeTrack(t: Track) {
  if (!confirm(`Delete "${t.name}" with its loop and checkpoints?`)) return;
  if (separation?.id === t.id) separation.abort.abort();
  if (t.id === track?.id) {
    engine.pause();
    updatePlay();
    clearTimeout(saveTimer);
    unsaved = null;
    track = recording = null;
    $('player').hidden = true;
  }
  await deleteTrack(t.id);
  const all = await refreshLibrary();
  if (!all.length) closePopover();
  if (!track && all[0]) { await open(all[0]); await refreshLibrary(); }
}

/** A list row: tapping it jumps to `time`; the pen sits beside the label, other buttons on the right. */
function row(time: number, label: string, pen: HTMLElement, buttons: HTMLElement[]) {
  const li = document.createElement('li');
  const jump = document.createElement('button');
  jump.className = 'jump';
  const at = document.createElement('small'), text = document.createElement('span');
  at.textContent = format(time);
  text.textContent = label;
  jump.append(at, text);
  pen.classList.add('pen');
  const space = document.createElement('i');
  li.append(jump, pen, space, ...buttons);
  jump.onclick = space.onclick = () => engine.seek(time);
  return li;
}

function iconButton(icon: string, label: string, run: () => void) {
  const b = document.createElement('button');
  b.className = 'icon';
  b.setAttribute('aria-label', label);
  b.innerHTML = `<svg aria-hidden="true"><use href="#i-${icon}"/></svg>`;
  b.onclick = run;
  return b;
}

async function importFiles(files: File[]) {
  let first: Track | null = null;
  const problems: string[] = [];
  for (const file of files) {
    let t: Track = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join(''),
      name: file.name.replace(/\.[^.]+$/, ''), added: Date.now(),
      tempo: null, checkpoints: [], loop: null, loopFrom: null, rate: 1,
    };
    try {
      status(`Adding ${file.name}…`);
      let data = await file.arrayBuffer(), stems: ArrayBuffer[] = [];
      if (isZip(data)) {
        const packed = unpack(data);
        t = { id: t.id, added: t.added, ...packed.settings };
        ({ audio: data, stems } = packed);
      }
      // Refuse unreadable files before they reach the library. Decoding consumes its input, hence the copy.
      const audio = await engine.ctx.decodeAudioData(data.slice(0));
      await addTrack(t, data, stems);
      if (!first) { first = t; await open(t, audio); }
    } catch (e) {
      problems.push(e instanceof DOMException && e.name === 'QuotaExceededError'
        ? `Not enough storage for ${file.name}.`
        : `${file.name} could not be opened. This browser may not support its format.`);
    }
  }
  // Reported at the end, as adding the next file would hide it.
  if (problems.length) status(problems.length > 1 ? `${problems.length} files could not be added. ${problems[0]}` : problems[0]!, true);
  else if (files.length > 1) status(`${files.length} tracks added.`);
  await refreshLibrary();
  void navigator.storage?.persist?.();
}

async function open(next: Track, decoded?: AudioBuffer) {
  flush();
  const id = ++loadId;
  ask(null);
  engine.pause();
  updatePlay();
  status(`Loading ${next.name}…`);
  try {
    const audio = decoded ?? await engine.ctx.decodeAudioData(await loadAudio(next.id));
    if (id !== loadId) return;
    const stems = next.stems && await decodeStems(engine.ctx, await loadStems(next.id), audio.length).catch(() => null);
    if (id !== loadId) return;
    // Settings without readable audio are of no use.
    const broken = !!next.stems && stems?.length !== next.stems.length * 2;
    if (broken) delete next.stems;
    await engine.load(audio, broken ? null : stems ?? null);
    if (id !== loadId) return;
    track = next;
    recording = track.stems ? null : audio;
    renderStems();
    peaks = computePeaks(audio);
    mono = { samples: mixDown(audio), sampleRate: audio.sampleRate };
    engine.setRate(track.rate);
    // Every loop needs a checkpoint to switch it off; earlier versions also allowed free ones.
    if (!track.checkpoints.some((c) => c.id === track!.loopFrom)) track.loop = track.loopFrom = null;
    engine.setLoop(track.loop);
    $('player').hidden = false;
    $('total').textContent = format(audio.duration);
    status(broken ? 'The stems could not be read, so the recording is played instead.' : '', broken);
    selected = 0;
    applyTempo();
    renderMarks();
    if (!track.tempo) await detect();
  } catch (e) {
    if (id === loadId) status(`Could not load ${next.name}: ${(e as Error).message}`, true);
  }
}

function mixDown(audio: AudioBuffer) {
  const out = audio.getChannelData(0).slice();
  if (audio.numberOfChannels > 1) {
    const right = audio.getChannelData(1);
    for (let i = 0; i < out.length; i++) out[i] = (out[i]! + right[i]!) / 2;
  }
  return out;
}

// --- Stems ---------------------------------------------------------------

/** The separation in progress. It goes on when another track is opened. */
let separation: { id: string; abort: AbortController; text: string; done: number } | null = null;

function renderStems() {
  const stems = track?.stems ?? [], busy = !!separation && separation.id === track?.id;
  $('stem-list').replaceChildren(...stems.map((stem, i) => {
    const li = document.createElement('li');
    const button = (className: string, text: string, label: string, run: () => void) => {
      const b = document.createElement('button'), span = document.createElement('span');
      b.className = className;
      span.textContent = text;
      b.append(span);
      b.setAttribute('aria-label', label);
      b.title = label;
      b.onclick = () => { run(); applyStems(); save(); };
      return b;
    };
    const slider = document.createElement('input');
    Object.assign(slider, { type: 'range', min: '0', max: '100', value: String(stem.volume * 100) });
    slider.setAttribute('aria-label', `Volume of ${stem.name}`);
    slider.oninput = () => { stem.volume = slider.valueAsNumber / 100; applyStems(); save(); };
    li.append(
      button('mute', stem.name, `Mute ${stem.name}`, () => { stem.muted = !stem.muted; }),
      slider,
      button('solo', 'Solo', `Solo ${stem.name}`, () => { stem.solo = !stem.solo; }),
    );
    li.dataset.index = String(i);
    return li;
  }));
  $('no-stems').hidden = stems.length > 0 || busy;
  $('remove-stems').hidden = !stems.length;
  $('separating').hidden = !busy;
  if (busy) renderSeparation();
  applyStems();
}

function renderSeparation() {
  if (!separation || separation.id !== track?.id) return;
  $('separating-text').textContent = separation.text;
  $<HTMLProgressElement>('separating-bar').value = separation.done;
}

/** Makes the stems sound and look as they are set. */
function applyStems() {
  const stems = track?.stems ?? [], levels = gains(stems);
  engine.setStemGains(levels);
  [...$('stem-list').children].forEach((li, i) => {
    li.classList.toggle('silent', !levels[i]);
    li.querySelector('.mute')!.setAttribute('aria-pressed', String(stems[i]!.muted));
    li.querySelector('.solo')!.setAttribute('aria-pressed', String(stems[i]!.solo));
  });
}

/** Gives a track its stems, whether or not it is still open. Without any, the recording is played again. */
async function setStems(id: string, files: StemFile[] | null) {
  flush();
  const target = track?.id === id ? track : (await listTracks()).find((t) => t.id === id);
  if (!target) return;
  const { stems: _, ...rest } = target;
  await saveStems(files ? { ...rest, stems: files.map((f) => newStem(f.name)) } : rest, files && files.map((f) => f.data));
  if (track !== target) return;
  const audio = files ? null : await engine.ctx.decodeAudioData(await loadAudio(id));
  const samples = files && await decodeStems(engine.ctx, files.map((f) => f.data), Math.round(engine.duration * engine.ctx.sampleRate));
  if (track !== target) return;
  await engine.setSource(audio, samples);
  if (track !== target) return;
  recording = audio;
  if (files) target.stems = files.map((f) => newStem(f.name)); else delete target.stems;
  // Anything changed meanwhile was saved without the stems.
  save();
  renderStems();
}

async function separateTrack() {
  const t = track, audio = recording;
  if (!t || !audio) return;
  if (separation) { status('Another track is being separated. Please wait for it to finish.'); return; }
  if (audio.duration > MAX_MINUTES * 60) { status(`Only recordings of up to ${MAX_MINUTES} minutes can be separated.`); return; }
  const gpu = await hasGpu();
  // The service worker isolates the page, but only from the second visit on.
  if (!gpu && !crossOriginIsolated && navigator.serviceWorker?.controller) {
    status('Please reload the app once first. Separating is much faster after that.');
    return;
  }
  const phone = matchMedia('(pointer: coarse) and (hover: none)').matches;
  if (!confirm([
    gpu ? 'Separating takes a few minutes.' : 'This browser offers no graphics acceleration, so separating takes longer than the track itself.',
    'The first time, about 170 MB are downloaded. Your recording stays on this device.',
    ...(phone ? ['Phones may run out of memory. If so, separate on a computer and use "Export current track" there.'] : []),
  ].join('\n\n'))) return;
  if (separation || track !== t) return;
  const job = separation = { id: t.id, abort: new AbortController(), text: 'Preparing…', done: 0 };
  renderStems();
  try {
    const files = await separateStems(audio, (stage, done) => {
      job.text = `${{ download: 'Loading the separator', separate: 'Separating', save: 'Saving' }[stage]}… ${Math.round(done * 100)}%`;
      job.done = done;
      renderSeparation();
    }, job.abort.signal);
    await setStems(t.id, files);
    status(`${t.name} is separated. The stems are in the volume window.`);
  } catch (e) {
    if (!job.abort.signal.aborted) status(`Separating failed: ${(e as Error).message}`, true);
  } finally {
    separation = null;
    renderStems();
  }
}

async function useStemFiles(files: File[]) {
  const t = track, audio = recording;
  if (!t || !audio || !files.length) return;
  if (files.length > MAX_STEMS) { status(`At most ${MAX_STEMS} stems can be used.`, true); return; }
  status('Adding stems…');
  try {
    const stems: StemFile[] = [];
    let differs = false;
    for (const file of files) {
      const data = await file.arrayBuffer();
      const decoded = await engine.ctx.decodeAudioData(data.slice(0)).catch(() => { throw new Error(`${file.name} could not be opened.`); });
      differs ||= Math.abs(decoded.duration - audio.duration) > 0.5;
      stems.push({ name: nameFromFile(file.name), data });
    }
    await setStems(t.id, stems);
    status(differs ? 'Stems added, but their length differs from the recording. They may not line up with the beats.' : 'Stems added.', differs);
  } catch (e) {
    status((e as Error).message, true);
  }
}

async function exportTrack() {
  const t = track;
  if (!t) return;
  flush();
  status('Exporting…');
  try {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(pack(t, await loadAudio(t.id), t.stems ? await loadStems(t.id) : []));
    link.download = `${t.name.replace(/[\\/:*?"<>|]/g, '_')}.practice.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    status('Exported. Add this file on another device to practise there.');
  } catch (e) {
    status(`Could not export: ${(e as Error).message}`, true);
  }
}

// --- Beats ---------------------------------------------------------------

/** What the user told the detection about the current track so far. */
let hints: Hints = {};
const asked = new Set<Topic>();

/** Detects from scratch, or again with the answers given so far. */
async function detect(answered = false) {
  if (!mono || !track) return;
  if (!answered) { hints = {}; asked.clear(); }
  ask(null);
  const target = track;
  status('Detecting tempo…');
  $('detect').disabled = true;
  const worker = new Worker(new URL('./analysis.worker.ts', import.meta.url), { type: 'module' });
  try {
    const result = await new Promise<AnalysisResult>((ok, fail) => {
      worker.onmessage = (e) => ok(e.data);
      worker.onerror = (e) => fail(new Error(e.message));
      worker.postMessage({ ...mono, hints });
    });
    const { sections } = result;
    target.tempo = {
      sections: sections.length
        ? sections.map(({ start, pickup, bpm, beatsPerBar, steady }) => ({ start, pickup, bpm, beatsPerBar, unit: 4, tracked: !steady }))
        : [{ start: 0, bpm: 120, beatsPerBar: 4, unit: 4, tracked: false }],
      tracked: result.beats,
      edited: false,
    };
    if (target !== track) { await saveTrack(target); return; }
    selected = 0;
    status(sections.length ? '' : 'No clear beat found. Set the tempo by hand or tap along.');
    applyTempo();
    save();
    ask(nextQuestion(result, asked), result);
  } catch (e) {
    if (target === track) status(`Tempo detection failed: ${(e as Error).message}`, true);
  } finally {
    worker.terminate();
    $('detect').disabled = false;
  }
}

/** Shows a question about something the detection is unsure of, or none. */
function ask(question: Question | null, result?: AnalysisResult) {
  $('ask').hidden = !question;
  if (!question || !result) return;
  const button = (label: string, run: () => void) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = run;
    return b;
  };
  const next = () => { asked.add(question.topic); ask(nextQuestion(result, asked), result); };
  $('ask-text').textContent = question.text;
  $('ask-skip').hidden = question.topic === 'one';
  $('ask-skip').onclick = next;
  $('answers').replaceChildren(...(question.topic === 'one'
    ? [
      button('− 1 beat', () => shiftBar(0, -1)),
      button('+ 1 beat', () => shiftBar(0, 1)),
      button('Yes, it fits', next),
    ]
    : question.answers.map(({ label, hints: more }) => button(label, () => {
      if (!Object.keys(more).length) { next(); return; }
      asked.add(question.topic);
      hints = { ...hints, ...more };
      void detect(true);
    }))));
}

function shiftBar(index: number, count: number) {
  const before = track?.tempo;
  editTempo((m) => shiftBeats(m, index, count), true);
  if (track?.tempo === before) status('There is no room to shift it further.');
}

/** Section shown in the editor. */
let selected = 0;

function applyTempo() {
  const map = track?.tempo;
  ({ times: beats, accents } = map ? layOut(map, engine.duration) : { times: [], accents: new Set<number>() });
  engine.setBeats(beats, accents);
  renderTempo();
  renderRate();
}

function editTempo(change: (map: TempoMap) => TempoMap, keepQuestion = false) {
  if (!track?.tempo) return;
  // Settings made by hand answer the question, and another detection would undo them.
  if (!keepQuestion) ask(null);
  track.tempo = change(track.tempo);
  applyTempo();
  save();
}

/** Opens the editor for a section, from its pen in the list unless told otherwise. */
function openTempo(index: number, anchor?: HTMLElement | DOMRect) {
  selected = index;
  // Redraws the list, so the pen must be looked up afterwards.
  renderTempo();
  openPopover('tempo', anchor ?? $('changes').children[index]!.querySelector<HTMLElement>('.pen')!);
}

function deleteChange(index: number) {
  const t = track!, before = t.tempo!;
  editTempo((m) => removeChange(m, index));
  status('Tempo change deleted.', false, () => { if (track === t) editTempo(() => before); });
}

function addChangeHere() {
  if (!track?.tempo) return;
  const { map, index } = addChange(track.tempo, snap(engine.position));
  if (map === track.tempo) status('This section already starts here.');
  editTempo(() => map);
  const sections = map.sections.length;
  openTempo(index, sections > 1 ? undefined : $('open-beat'));
}

/** Shows a tempo change at another place while it is dragged. The click follows once it is dropped. */
function moveChange(map: TempoMap, index: number, time: number): TempoMap {
  const moved = moveStart(map, index, time);
  // Next to a neighbour, or the end, it stays where it last fitted.
  if (Math.abs(moved.sections[index]!.start - time) > 1e-6 || time > engine.duration - 0.25) return track!.tempo!;
  track!.tempo = moved;
  ({ times: beats, accents } = layOut(moved, engine.duration));
  $('changes').children[index]!.querySelector('small')!.textContent = format(time);
  return moved;
}

function renderTempo() {
  const map = track?.tempo;
  currentSection = -1;
  if (!map) return;
  selected = Math.min(selected, map.sections.length - 1);
  // With a single tempo, everything about sections stays out of the way.
  document.body.classList.toggle('single-tempo', map.sections.length === 1);
  $('changes').replaceChildren(...map.sections.map((s, i) => {
    const from = i ? s.start : 0;
    const pen = iconButton('pen', `Edit ${describe(s)}`, () => openTempo(i));
    return row(from, describe(s), pen, i ? [iconButton('trash', `Delete change at ${format(from)}`, () => deleteChange(i))] : []);
  }));
  const s = map.sections[selected]!;
  $('section-title').textContent = map.sections.length === 1 ? 'Tempo and metre' : `From ${format(selected ? s.start : 0)}`;
  input('bpm').value = String(+s.bpm.toFixed(2));
  $<HTMLSelectElement>('metre').value = metre(s);
  $('start-time').textContent = `${firstBar(map, selected).toFixed(2)} s`;
  $('follows').hidden = !s.tracked;
}

let currentSection = -1;
/** Shows the tempo and metre being played. */
function followSection(position: number) {
  const map = track!.tempo;
  if (!map) return;
  const index = sectionAt(map, position);
  if (index === currentSection) return;
  currentSection = index;
  const s = map.sections[index]!;
  $('tempo-now').textContent = String(Math.round(s.bpm));
  $('metre-now').textContent = metre(s);
  [...$('changes').children].forEach((el, i) => el.toggleAttribute('aria-current', i === index));
  renderRate();
}

/** Whether checkpoints, tempo changes and loop edges are placed on beats only. */
let snapping = true;
function toggleSnap() {
  snapping = !snapping;
  for (const b of document.querySelectorAll('.snap')) {
    b.setAttribute('aria-pressed', String(snapping));
    b.querySelector('use')!.setAttribute('href', snapping ? '#i-snap' : '#i-free');
  }
  status(snapping ? 'Snapping to the nearest beat.' : 'Placing exactly at the playhead, also between beats.');
}

const snap = (t: number, free = false, grid = beats) => {
  const i = snapping && !free ? nearestIndex(grid, t) : -1;
  return i < 0 ? t : grid[i]!;
};

const taps = new Taps();
/** What the taps so far refer to; they are of no use for another section or speed. */
let tapped: { map: TempoMap | null; section: number; rate: number; position: number } | null = null;
let tapTimer = 0;

/** Whether playback moved elsewhere since the first tap. */
const jumped = (clock: number, rate: number) => engine.playing && Math.abs(tapped!.position + clock * rate - engine.position) > 0.3;

function tap(event: Event) {
  if (!track?.tempo) return;
  const clock = event.timeStamp / 1000;
  // Tapping describes what is being heard, whichever section was selected.
  if (engine.playing) selected = sectionAt(track.tempo, engine.position);
  // Tapping along to slowed-down music measures the slowed tempo.
  const rate = engine.playing ? engine.rate : 1;
  if (tapped && (tapped.map !== track.tempo || tapped.section !== selected || tapped.rate !== rate || jumped(clock, rate))) taps.clear();
  const result = taps.add(clock);
  // Position belonging to clock time zero.
  if (!tapped || taps.count === 1) tapped = { map: null, section: selected, rate, position: engine.position - clock * rate };
  clearTimeout(tapTimer);
  tapTimer = window.setTimeout(renderTap, PAUSE * 1000);
  if (result) {
    const bpm = readable(60 / result.period / rate, result.error / rate);
    const { position } = tapped;
    // The first tap is taken for the start of a bar.
    const anchor = engine.playing && selected === 0 ? position + result.first * rate : undefined;
    editTempo((m) => {
      const next = setBpm(m, selected, bpm);
      return anchor === undefined ? next : moveStart(next, 0, anchor);
    });
    renderTap(`${bpm} BPM · ${result.taps} taps`);
  } else renderTap(`Keep tapping… ${taps.count}/${ENOUGH_TAPS}`);
  tapped.map = track.tempo;
}

const renderTap = (text?: unknown) => { $('tap').textContent = typeof text === 'string' ? text : 'Tap'; };

// --- Loop and checkpoints --------------------------------------------------

/** Loops from a checkpoint to the next one, or to the end. */
function loopPart(index: number) {
  if (!track) return;
  const from = track.checkpoints[index]!;
  const end = track.checkpoints[index + 1]?.time ?? engine.duration;
  if (end - from.time < MIN_LOOP) { status('This part is too short to loop.'); return; }
  track.loop = { start: from.time, end };
  track.loopFrom = from.id;
  engine.setLoop(track.loop);
  // Stay in place when already inside the part, so practice is not interrupted.
  const { position } = engine;
  if (position < from.time || position >= end) engine.seek(from.time);
  renderPartLoops();
  save();
}

function stopLoop() {
  if (!track) return;
  track.loop = track.loopFrom = null;
  engine.setLoop(null);
  renderPartLoops();
  save();
}

/** Keyboard shortcut: loops the part being played. */
function toggleLoop() {
  if (!track) return;
  if (track.loop) stopLoop();
  else if (track.checkpoints.length) loopPart(Math.max(0, markAt(engine.position)));
  else status('Add a checkpoint first, then loop from it.');
}

const markAt = (position: number) => track!.checkpoints.findLastIndex((c) => c.time <= position + 0.02);

function addMark() {
  if (!track) return;
  const time = snap(engine.position);
  const existing = track.checkpoints.find((c) => Math.abs(c.time - time) < MIN_PART);
  if (existing) { status(`${existing.name} is already here.`); return; }
  track.checkpoints.push({ id: `${Date.now()}`, name: `Part ${track.checkpoints.length + 1}`, time });
  track.checkpoints.sort((a, b) => a.time - b.time);
  renderMarks();
  save();
}

let currentMark = -1;
function renderMarks() {
  if (!track) return;
  const t = track;
  currentMark = -1;
  $('no-parts').hidden = t.checkpoints.length > 0;
  $('parts').replaceChildren(...t.checkpoints.map((c, i) => {
    const pen = iconButton('pen', `Rename ${c.name}`, () => renameMark(i));
    const loop = iconButton('loop', `Loop ${c.name}`, () => (t.loopFrom === c.id ? stopLoop() : loopPart(i)));
    loop.classList.add('loop');
    return row(c.time, c.name, pen, [loop, iconButton('trash', `Delete ${c.name}`, () => deleteMark(i))]);
  }));
  renderPartLoops();
}

function renameMark(index: number) {
  const mark = track!.checkpoints[index]!;
  const li = $('parts').children[index]!;
  const field = document.createElement('input');
  field.value = mark.name;
  field.setAttribute('aria-label', 'Checkpoint name');
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    if (keep && field.value.trim()) { mark.name = field.value.trim(); save(); }
    renderMarks();
  };
  field.onblur = () => finish(true);
  field.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.stopPropagation(); finish(e.key === 'Enter'); }
  };
  li.querySelector('.jump span')!.replaceWith(field);
  // A field inside a button would not take spaces, so move it out.
  li.querySelector('.jump')!.after(field);
  li.querySelector('.pen')!.remove();
  field.select();
  field.focus();
}

/** Moves a checkpoint between its neighbours, along with a loop that starts or ends there. */
function moveMark(mark: Checkpoint, time: number) {
  const { checkpoints, loop } = track!;
  const index = checkpoints.indexOf(mark);
  if (index < 0) return;
  const before = checkpoints[index - 1]?.time ?? -Infinity, after = checkpoints[index + 1]?.time ?? Infinity;
  if (time - before < MIN_PART || after - time < MIN_PART) return;
  if (loop) {
    const moved = { start: loop.start === mark.time ? time : loop.start, end: loop.end === mark.time ? time : loop.end };
    if (moved.end - moved.start < MIN_LOOP) return;
    track!.loop = moved;
  }
  mark.time = time;
  $('parts').children[index]!.querySelector('small')!.textContent = format(time);
}

function deleteMark(index: number) {
  const t = track!;
  const { checkpoints, loop, loopFrom } = t;
  const mark = checkpoints[index]!;
  t.checkpoints = checkpoints.toSpliced(index, 1);
  if (loopFrom === mark.id) stopLoop();
  renderMarks();
  save();
  status(`${mark.name} deleted.`, false, () => {
    if (track !== t) return;
    // Others may have been dragged past its place meanwhile.
    Object.assign(t, { checkpoints: checkpoints.toSorted((a, b) => a.time - b.time), loop, loopFrom });
    engine.setLoop(loop);
    renderMarks();
    save();
  });
}

function renderPartLoops() {
  [...$('parts').children].forEach((li, i) => {
    const mark = track?.checkpoints[i];
    if (mark) li.querySelector('.loop')!.setAttribute('aria-pressed', String(track!.loopFrom === mark.id));
  });
}

/** Highlights the part being played. */
function followMark(position: number) {
  const index = markAt(position);
  if (index === currentMark) return;
  currentMark = index;
  const list = $('parts');
  [...list.children].forEach((el, i) => el.toggleAttribute('aria-current', i === index));
  const row = list.children[index];
  if (!row) return;
  // In landscape, the lists scroll together instead of each on its own.
  const box = list.scrollHeight > list.clientHeight + 1 ? list : list.closest('.columns')!;
  const { top, height } = row.getBoundingClientRect();
  box.scrollBy({ top: top - box.getBoundingClientRect().top - height / 2, behavior: 'smooth' });
}

// --- Tempo and transport -----------------------------------------------------

const MIN_RATE = 0.3, MAX_RATE = 1.5;

function setRate(rate: number) {
  if (!track || !Number.isFinite(rate)) return;
  track.rate = Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
  engine.setRate(track.rate);
  renderRate();
  save();
}
const setPercent = (percent: number) => setRate(Math.round(percent) / 100);

/** Tempo of the section at the playhead, at normal speed. */
const songBpm = () => (track?.tempo ? track.tempo.sections[sectionAt(track.tempo, engine.position)]!.bpm : null);

function renderRate() {
  if (!track) return;
  const percent = +(track.rate * 100).toFixed(1);
  input('rate').value = String(percent);
  $('rate-out').textContent = `${percent}%`;
  const bpm = songBpm();
  const target = input('target-bpm');
  target.disabled = bpm === null;
  if (document.activeElement !== target) target.value = bpm === null ? '' : String(+(bpm * track.rate).toFixed(1));
  // The bar only mentions the speed when it is not the normal one.
  const button = $('open-speed'), changed = percent !== 100;
  button.classList.toggle('changed', changed);
  button.setAttribute('aria-label', `Speed, ${percent}%`);
  $('speed-now').textContent = changed ? `${Math.round(percent)}%` : '';
}

let wakeLock: WakeLockSentinel | null = null;
async function keepAwake() {
  if (engine.playing && document.visibilityState === 'visible') {
    if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request('screen').catch(() => null) ?? null;
  } else {
    await wakeLock?.release();
    wakeLock = null;
  }
}

function updatePlay() {
  $('play').setAttribute('aria-label', engine.playing ? 'Pause' : 'Play');
  $('play').querySelector('use')!.setAttribute('href', engine.playing ? '#i-pause' : '#i-play');
  void keepAwake();
}

async function togglePlay() {
  if (engine.playing) engine.pause(); else await engine.play();
  updatePlay();
}

function setClick(on: boolean) {
  clickOn = on;
  $('click-on').setAttribute('aria-pressed', String(on));
  engine.setClickVolume(on ? input('click').valueAsNumber / 100 : 0);
}

// --- Wiring ------------------------------------------------------------------

engine.onEnded = updatePlay;
engine.setMusicVolume(0.8);
setClick(false);

const on = (id: string, run: (e: Event) => void) => $(id).addEventListener('click', run);
on('play', togglePlay);
trigger($('open-library'), 'library');
trigger($('open-beat'), 'tempo', () => { selected = track?.tempo ? sectionAt(track.tempo, engine.position) : 0; renderTempo(); });
trigger($('open-volume'), 'volume');

on('separate', () => void separateTrack());
on('cancel-separation', () => separation?.abort.abort());
on('remove-stems', () => {
  if (track && confirm('Remove the stems of this track? The recording stays.')) setStems(track.id, null).catch((e) => status(`Could not remove the stems: ${e.message}`, true));
});
on('export', () => { closePopover(); void exportTrack(); });
input('stem-files').onchange = () => {
  const files = [...input('stem-files').files!];
  input('stem-files').value = '';
  void useStemFiles(files);
};

on('back', () => engine.seek(engine.position - 5));
on('forward', () => engine.seek(engine.position + 5));
on('slower', () => setPercent(track!.rate * 100 - 5));
on('faster', () => setPercent(track!.rate * 100 + 5));
on('reset-rate', () => setPercent(100));
trigger($('open-speed'), 'speed');
on('click-on', () => setClick(!clickOn));
on('half', () => editTempo((m) => scaleTempo(m, selected, 0.5)));
on('double', () => editTempo((m) => scaleTempo(m, selected, 2)));
renderTap();
$('tap').addEventListener('pointerdown', tap);
$('tap').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.repeat) tap(e); });
on('detect', () => {
  if (!track?.tempo?.edited || confirm('Detect again? This replaces the tempo and metre of this track, including your changes.')) void detect();
});
on('earlier', () => editTempo((m) => nudge(m, selected, -0.01)));
for (const b of document.querySelectorAll<HTMLElement>('[data-shift]')) b.onclick = () => shiftBar(selected, Number(b.dataset.shift));
on('listen', async () => {
  setClick(true);
  if (!engine.playing) await togglePlay();
});
on('later', () => editTempo((m) => nudge(m, selected, 0.01)));
for (const b of document.querySelectorAll('.add-change')) b.addEventListener('click', addChangeHere);
on('add-mark', addMark);
for (const b of document.querySelectorAll<HTMLElement>('.snap')) b.onclick = toggleSnap;
input('rate').oninput = () => setPercent(input('rate').valueAsNumber);
input('target-bpm').onchange = () => {
  const bpm = songBpm(), wanted = input('target-bpm').valueAsNumber;
  if (bpm && wanted > 0) {
    const rate = wanted / bpm;
    if (rate < MIN_RATE || rate > MAX_RATE) status(`Speed is limited to ${Math.ceil(bpm * MIN_RATE)}–${Math.floor(bpm * MAX_RATE)} BPM here.`);
    setRate(rate);
  }
  // Show the value in use, even while the field keeps the focus.
  input('target-bpm').value = bpm ? String(+(bpm * track!.rate).toFixed(1)) : '';
};
input('music').oninput = () => engine.setMusicVolume(input('music').valueAsNumber / 100);
input('click').oninput = () => setClick(clickOn);
input('bpm').onchange = () => {
  const bpm = input('bpm').valueAsNumber;
  if (bpm > 0) editTempo((m) => setBpm(m, selected, bpm)); else renderTempo();
};
$('metre').append(...METRES.map((m) => new Option(m)));
$<HTMLSelectElement>('metre').onchange = (e) => editTempo((m) => setMetre(m, selected, (e.target as HTMLSelectElement).value));
for (const picker of document.querySelectorAll<HTMLInputElement>('input[data-tracks]')) {
  picker.onchange = async () => {
    const files = [...picker.files!];
    picker.value = '';
    closePopover();
    await importFiles(files);
  };
}

// Files can be dropped anywhere. Without this, the browser would leave the app to play them.
const dropping = (on: boolean) => document.body.classList.toggle('dropping', on);
const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
  dropping(true);
});
// Moving between elements also counts as leaving; only leaving the window has no target.
addEventListener('dragleave', (e) => { if (!e.relatedTarget) dropping(false); });
addEventListener('drop', (e) => {
  dropping(false);
  if (!hasFiles(e)) return;
  e.preventDefault();
  closePopover();
  void importFiles([...e.dataTransfer!.files]);
});

const scene = (): Scene => ({
  duration: engine.duration, position: engine.position, peaks, beats, accents, sections: track?.tempo?.sections ?? [],
  loop: track?.loop ?? null, checkpoints: track?.checkpoints ?? [],
});

for (const wave of [detail, overview]) {
  let drag: { mode: DragMode; x: number; from: number } | null = null;
  /**
   * `offset` is where the handle was grabbed, in seconds, so that it does not jump to the pointer.
   * For a tempo change, `from` is the map before the drag, and `map` the one it last led to.
   */
  let held: Handle & { x: number; offset: number; moved: boolean; grid: number[] | undefined; from: TempoMap | null; map: TempoMap | null } | null = null;
  /** Edits a tempo change. Opens on click: opening now would let the same tap land on the sheet. */
  const openLabel = (change: number, x: number) => {
    const at = new DOMRect(x, wave.canvas.getBoundingClientRect().bottom - 20, 0, 20);
    wave.canvas.addEventListener('click', () => openTempo(change, at), { once: true });
  };
  wave.canvas.addEventListener('pointerdown', (e) => {
    const s = scene();
    const handle = wave.handleAt(s, e.clientX, e.clientY);
    if (handle) {
      const from = track?.tempo ?? null;
      const grid = typeof handle.target === 'number' ? gridFor(from!, handle.target, s.duration) : undefined;
      held = { ...handle, x: e.clientX, offset: wave.timeAt(s, e.clientX) - handle.time, moved: false, grid, from, map: from };
      wave.canvas.setPointerCapture(e.pointerId);
      return;
    }
    const change = wave.changeAt(s, e.clientX, e.clientY);
    if (change > 0) {
      openLabel(change, e.clientX);
      return;
    }
    drag = { mode: wave.hit(s, e.clientX), x: e.clientX, from: s.position };
    wave.canvas.setPointerCapture(e.pointerId);
    if (wave === overview && drag.mode === 'scrub') engine.seek(wave.timeAt(s, e.clientX));
  });
  wave.canvas.addEventListener('pointermove', (e) => {
    if (!track) return;
    const s = scene();
    if (held) {
      held.moved ||= Math.abs(e.clientX - held.x) > 4;
      if (!held.moved) return;
      const t = snap(Math.min(s.duration, Math.max(0, wave.timeAt(s, e.clientX) - held.offset)), held.free || e.shiftKey, held.grid);
      if (typeof held.target !== 'number') moveMark(held.target, t);
      // Detection may have finished meanwhile, and replaced the tempo.
      else if (track.tempo === held.map) held.map = moveChange(held.from!, held.target, t);
      return;
    }
    if (!drag) {
      const handle = wave.handleAt(s, e.clientX, e.clientY);
      wave.canvas.style.cursor = handle ? 'ew-resize' : '';
      wave.canvas.title = !handle ? '' : handle.free ? 'Drag to move freely' : 'Drag to move, hold Shift to move freely';
      return;
    }
    if (drag.mode !== 'scrub') {
      const t = snap(Math.min(s.duration, Math.max(0, wave.timeAt(s, e.clientX))), e.shiftKey);
      const loop = { ...track.loop!, [drag.mode]: t };
      if (loop.end - loop.start >= MIN_LOOP) track.loop = loop;
    } else if (wave === overview) engine.seek(wave.timeAt(s, e.clientX));
    else if (Math.abs(e.clientX - drag.x) > 4) engine.seek(drag.from - (e.clientX - drag.x) / wave.scale(s));
  });
  const finish = (e: PointerEvent) => {
    if (held) {
      const { target, moved, from, map } = held;
      held = null;
      if (typeof target === 'number') {
        if (moved) { if (map !== from && track?.tempo === map) editTempo((m) => m); }
        else if (e.type === 'pointerup') openLabel(target, e.clientX);
      } else if (moved && track) { engine.setLoop(track.loop); renderMarks(); save(); }
      else if (e.type === 'pointerup') engine.seek(target.time);
      return;
    }
    if (!drag) return;
    if (drag.mode !== 'scrub' && track?.loop) { engine.setLoop(track.loop); save(); }
    else if (e.type === 'pointerup' && wave === detail && Math.abs(e.clientX - drag.x) <= 4) engine.seek(wave.timeAt(scene(), e.clientX));
    drag = null;
  };
  wave.canvas.addEventListener('pointerup', finish);
  wave.canvas.addEventListener('pointercancel', finish);
}

document.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (!track || (e.key === ' ' && target.closest('.pop')) || e.ctrlKey || e.metaKey || e.altKey || target.matches('input:not([type=range]):not([type=checkbox]), select')) return;
  const slider = target.matches('input[type=range]');
  if (e.key === ' ') void togglePlay();
  else if (e.key === 'ArrowLeft' && !slider) engine.seek(engine.position - 5);
  else if (e.key === 'ArrowRight' && !slider) engine.seek(engine.position + 5);
  else if (e.key === '-') setPercent(track.rate * 100 - 5);
  else if (e.key === '+') setPercent(track.rate * 100 + 5);
  else if (e.key === 'l') toggleLoop();
  else if (e.key === 'm') addMark();
  else if (e.key === 'c') setClick(!clickOn);
  else if (/^[1-9]$/.test(e.key) && track.checkpoints[+e.key - 1]) engine.seek(track.checkpoints[+e.key - 1]!.time);
  else return;
  e.preventDefault();
});
// Firefox activates a focused button on keyup, which would toggle playback twice.
document.addEventListener('keyup', (e) => {
  if (e.key === ' ' && !(e.target as HTMLElement).closest('.pop') && (e.target as HTMLElement).matches('button')) e.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush();
  void keepAwake();
});
addEventListener('pagehide', flush);

(function frame() {
  if (track && !document.hidden) {
    const s = scene();
    detail.draw(s, colors);
    overview.draw(s, colors);
    $('time').textContent = format(s.position);
    followMark(s.position);
    followSection(s.position);
  }
  requestAnimationFrame(frame);
})();

// iOS: play even when the ring/silent switch is set to silent.
const session = (navigator as { audioSession?: { type: string } }).audioSession;
if (session) session.type = 'playback';

if (import.meta.env.PROD) void navigator.serviceWorker?.register('./sw.js');

refreshLibrary()
  .then(async (all) => { if (all[0]) { await open(all[0]); await refreshLibrary(); } })
  .catch((e) => status(`Storage is unavailable: ${e.message}`, true));
