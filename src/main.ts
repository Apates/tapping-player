import { Engine } from './engine.ts';
import {
  addChange, describe, firstBar, gridFor, layOut, METRES, metre, moveStart, nearestIndex, nudge, removeChange, scaleTempo, sectionAt, setBpm, setMetre,
  shiftBeats, withTempo,
  type TempoMap,
} from './beats.ts';
import { ENOUGH_TAPS, PAUSE, readable, Taps } from './tap.ts';
import { closePopover, openPopover, trigger } from './popover.ts';
import { computePeaks, Waveform, type DragMode, type Handle, type Scene } from './waveform.ts';
import { addTrack, deleteTrack, listTracks, loadAudio, loadHeard, loadStems, saveHeard, saveStems, saveTrack, type Checkpoint, type Track } from './store.ts';
import { nextQuestion, type Question, type Topic } from './questions.ts';
import { decodeStems, gains, gpuProblem, MAX_MINUTES, MAX_STEMS, nameFromFile, newStem, separateStems, type StemFile } from './stems.ts';
import { detectLyrics, LANGUAGES, lineAt, replaceLines, rewrite, toLines, wordAt, type LyricLine } from './lyrics.ts';
import { chordAt, clean, combine, correct, decode, fits, fix, hearChords, keyName, known, label, LEVELS, NO_CHORD, pretty, replaceChords, respell, toChords, transpose, transposeKey, MAX_TRANSPOSE, unfix, USUAL, type Chord, type Fixed, type Heard } from './chords.ts';
import { glide, scrolling, setIcon, setRows } from './motion.ts';
import { isZip, pack, unpack } from './practice.ts';
import { addRange, covers, type Loop } from './transport.ts';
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
const colors = Object.fromEntries(['text', 'muted', 'accent', 'wave', 'mark', 'change'].map((n) => [n, css.getPropertyValue(`--${n}`).trim()]));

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
  // The text stays while the message fades out.
  if (!text) { toast.classList.remove('shown'); return; }
  toast.querySelector('span')!.textContent = text;
  toast.classList.toggle('error', error);
  toast.classList.add('shown');
  button.hidden = !undo;
  button.onclick = () => { undo?.(); status(''); };
  if (!text.endsWith('…')) statusTimer = window.setTimeout(() => status(''), error || undo ? 8000 : 5000);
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
  setRows($('library-list'), 'library', all.map((t) => {
    const pick = document.createElement('button');
    pick.className = 'pick';
    const name = document.createElement('span');
    name.textContent = pick.title = t.name;
    pick.append(name);
    if (t.id === track?.id) pick.setAttribute('aria-current', 'true');
    pick.onclick = () => { closePopover(); void choose(t.id); };
    const li = document.createElement('li');
    li.append(pick, iconButton('trash', `Delete ${t.name}`, () => void removeTrack(t)));
    return li;
  }), all.map((t) => t.id));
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
  if (listening?.id === t.id) listening.abort.abort();
  if (recognising?.id === t.id) recognising.abort.abort();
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
      let data = await file.arrayBuffer(), stems: ArrayBuffer[] = [], sounds: Heard | null = null;
      if (isZip(data)) {
        const packed = unpack(data);
        t = { id: t.id, added: t.added, ...packed.settings };
        ({ audio: data, stems, heard: sounds } = packed);
      }
      // Refuse unreadable files before they reach the library. Decoding consumes its input, hence the copy.
      const audio = await engine.ctx.decodeAudioData(data.slice(0));
      await addTrack(t, data, stems, sounds);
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
  // An answer that was only being tried out does not count.
  if (untried) untried.track.tempo = untried.tempo;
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
    const sounds = await loadHeard(next.id).catch(() => null);
    if (id !== loadId) return;
    // Settings without readable audio are of no use.
    const broken = !!next.stems && stems?.length !== next.stems.length * 2;
    if (broken) { delete next.stems; delete next.separated; }
    await engine.load(audio, broken ? null : stems ?? null);
    if (id !== loadId) return;
    track = next;
    heard = sounds;
    recording = track.stems ? null : audio;
    renderStems();
    peaks = computePeaks(audio);
    mono = { samples: mixDown(audio), sampleRate: audio.sampleRate };
    engine.setRate(track.rate);
    engine.setSemitones(track.transpose ?? 0);
    // Every loop needs a checkpoint to switch it off; earlier versions also allowed free ones.
    if (!track.checkpoints.some((c) => c.id === track!.loopFrom)) track.loop = track.loopFrom = null;
    engine.setLoop(track.loop);
    $('player').hidden = false;
    $('total').textContent = format(audio.duration);
    status(broken ? 'The stems could not be read, so the recording is played instead.' : '', broken);
    selected = 0;
    applyTempo();
    renderMarks();
    renderLyrics();
    renderChords();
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

/** Asks before something that takes long, and, while a loop is on, whether to do it for that loop only. Null means not at all. */
function askScope(lines: string[]): Promise<{ loop: Loop | null } | null> {
  const dialog = $<HTMLDialogElement>('scope'), loop = track?.loop ? { ...track.loop } : null;
  $('scope-text').replaceChildren(...[...lines, ...(loop ? [] : ['To do this for a part only, loop that part first.'])].map((text) => Object.assign(document.createElement('p'), { textContent: text })));
  $('scope-loop').hidden = !loop;
  if (loop) $('scope-loop').textContent = `Only the loop (${span(loop)})`;
  $('scope-all').textContent = 'Whole track';
  $('scope-all').className = loop ? 'wide' : 'primary';
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((ok) => {
    dialog.onclose = () => ok(dialog.returnValue === 'loop' ? { loop } : dialog.returnValue === 'all' ? { loop: null } : null);
  });
}
const span = ({ start, end }: Loop) => `${format(start)} – ${format(end)}`;

/** The separation in progress. It goes on when another track is opened. */
let separation: { id: string; abort: AbortController; text: string; done: number; slow: string } | null = null;

function renderStems() {
  const stems = track?.stems ?? [], busy = !!separation && separation.id === track?.id;
  $('stem-list').replaceChildren(...stems.map((stem, i) => {
    const li = document.createElement('li');
    const button = (className: string, text: string, label: string, run: () => void, icon = '') => {
      const b = document.createElement('button'), span = document.createElement('span');
      b.className = className;
      span.textContent = text;
      if (icon) b.innerHTML = `<svg aria-hidden="true"><use href="#i-${icon}"/></svg>`;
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
      button('mute', stem.name, `Mute ${stem.name}`, () => { stem.muted = !stem.muted; }, stem.muted ? 'mute' : 'volume'),
      slider,
      button('solo', 'Solo', `Solo ${stem.name}`, () => { stem.solo = !stem.solo; }),
    );
    li.dataset.index = String(i);
    return li;
  }));
  $('no-stems').hidden = stems.length > 0 || busy;
  $('remove-stems').hidden = !stems.length;
  $('separating').hidden = !busy;
  $('partly').hidden = busy || !track?.separated;
  if (track?.separated) $('separated').textContent = `Only separated: ${track.separated.map(span).join(', ')}. Elsewhere, "Other" is the whole recording.`;
  if (busy) renderSeparation();
  applyStems();
}

function renderSeparation() {
  if (!separation || separation.id !== track?.id) return;
  $('separating-text').textContent = separation.text;
  $('separating-slow').textContent = separation.slow;
  $('separating-slow').hidden = !separation.slow;
  $<HTMLProgressElement>('separating-bar').value = separation.done;
}

/** Makes the stems sound and look as they are set. */
function applyStems() {
  const stems = track?.stems ?? [], levels = gains(stems);
  engine.setStemGains(levels);
  [...$('stem-list').children].forEach((li, i) => {
    li.classList.toggle('silent', !levels[i]);
    li.querySelector('.mute')!.setAttribute('aria-pressed', String(stems[i]!.muted));
    setIcon(li.querySelector('.mute')!, stems[i]!.muted ? 'mute' : 'volume');
    li.querySelector('.solo')!.setAttribute('aria-pressed', String(stems[i]!.solo));
  });
}

/** Gives a track its stems, whether or not it is still open. Without any, the recording is played again. `separated` is given if they are only parts of it. */
async function setStems(id: string, files: StemFile[] | null, separated?: Loop[]) {
  flush();
  const target = track?.id === id ? track : (await listTracks()).find((t) => t.id === id);
  if (!target) return;
  // More of the same stems should not reset how they are set.
  const settings = files && (separated && target.separated && target.stems?.length === files.length ? target.stems : files.map((f) => newStem(f.name)));
  const { stems: _, separated: __, ...rest } = target;
  await saveStems({ ...rest, ...(settings && { stems: settings }), ...(settings && separated && { separated }) }, files && files.map((f) => f.data));
  if (track !== target) return;
  const audio = files ? null : await engine.ctx.decodeAudioData(await loadAudio(id));
  const samples = files && await decodeStems(engine.ctx, files.map((f) => f.data), Math.round(engine.duration * engine.ctx.sampleRate));
  if (track !== target) return;
  await engine.setSource(audio, samples);
  if (track !== target) return;
  recording = audio;
  if (settings) target.stems = settings; else delete target.stems;
  if (settings && separated) target.separated = separated; else delete target.separated;
  // Anything changed meanwhile was saved without the stems.
  save();
  renderStems();
  if (!target.lyrics) renderLyrics();
}

/** Detections and separation need all the processor can give, so they run one at a time. */
function working() {
  const busy = !!separation || !!listening || !!recognising;
  if (busy) status('Please wait until the other detection or separation is finished.');
  return busy;
}

/** The service worker lets the page use several threads, but only from the second visit on. */
function needsReload() {
  const needed = !crossOriginIsolated && !!navigator.serviceWorker?.controller;
  if (needed) status('Please reload the app once first. It is much faster after that.');
  return needed;
}

async function separateTrack() {
  const t = track;
  if (!t || (!recording && !t.separated)) return;
  if (working()) return;
  if (engine.duration > MAX_MINUTES * 60) { status(`Only recordings of up to ${MAX_MINUTES} minutes can be separated.`); return; }
  const problem = await gpuProblem();
  if (problem && needsReload()) return;
  const phone = matchMedia('(pointer: coarse) and (hover: none)').matches;
  const scope = await askScope([
    problem ? `Warning: the graphics card will not be used, so separating takes longer than the music lasts. ${problem}` : 'Separating a whole track takes a few minutes.',
    'The first time, about 170 MB are downloaded. Your recording stays on this device.',
    ...(phone ? ['Phones may run out of memory. If so, separate on a computer and use "Export current track" there.'] : []),
  ]);
  if (!scope || working() || track !== t) return;
  const { loop } = scope;
  const job = separation = { id: t.id, abort: new AbortController(), text: 'Preparing…', done: 0, slow: '' };
  let card = '';
  renderStems();
  try {
    // With some parts separated already, the recording is no longer at hand.
    const audio = recording ?? await engine.ctx.decodeAudioData(await loadAudio(t.id));
    const part = loop && { loop, stems: t.separated ? await loadStems(t.id) : null };
    const files = await separateStems(audio, part, problem, (stage, done) => {
      job.text = `${{ download: 'Loading the separator', separate: `Separating${card}`, save: 'Saving' }[stage]}… ${Math.round(done * 100)}%`;
      job.done = done;
      renderSeparation();
    }, (name, trouble) => {
      card = trouble ? ' on the processor' : ` on the graphics card${name && ` (${name})`}`;
      job.slow = trouble && `This takes longer than the music lasts, as the graphics card is not used. ${trouble}`;
      // Not known beforehand, and the window may be closed by now.
      if (trouble && !problem) status(job.slow, true);
      renderSeparation();
    }, job.abort.signal);
    const parts = loop ? addRange(t.separated ?? [], loop) : [], all = !loop || covers(parts, { start: 0, end: audio.duration });
    await setStems(t.id, files, all ? undefined : parts);
    status(`${t.name} is separated${loop ? ` from ${span(loop)}` : ''}. The stems are in the volume window.`);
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
    link.href = URL.createObjectURL(pack(t, await loadAudio(t.id), t.stems ? await loadStems(t.id) : [], t.chords ? await loadHeard(t.id) : null));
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
/** Ask about everything, as none of the detection's answers were right. */
let thorough = false;

/** Note value of a beat, if the user chose the metre. */
let unit = 4;

async function analyse(audio: NonNullable<typeof mono>, known: Hints): Promise<AnalysisResult> {
  const worker = new Worker(new URL('./analysis.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise((ok, fail) => {
      worker.onmessage = (e) => ok(e.data);
      worker.onerror = (e) => fail(new Error(e.message));
      worker.postMessage({ ...audio, hints: known });
    });
  } finally {
    worker.terminate();
  }
}

function tempoFrom({ sections, beats: tracked }: AnalysisResult, { bpm: wanted }: Hints): TempoMap {
  const map: TempoMap = {
    sections: sections.length
      ? sections.map(({ start, pickup, bpm, beatsPerBar, steady }) => ({ start, pickup, bpm, beatsPerBar, unit, tracked: !steady }))
      : [{ start: 0, bpm: 120, beatsPerBar: 4, unit, tracked: false }],
    tracked,
    edited: false,
  };
  return wanted ? withTempo(map, wanted) : map;
}

/** Detects from scratch, or again with the answers given so far. */
async function detect(answered = false) {
  if (!mono || !track) return;
  if (!answered) { hints = {}; asked.clear(); thorough = false; unit = 4; }
  ask(null);
  const target = track;
  status('Detecting tempo…');
  $('detect').disabled = true;
  try {
    const known = hints;
    const result = await analyse(mono, known);
    target.tempo = tempoFrom(result, known);
    if (target !== track) { await saveTrack(target); return; }
    selected = 0;
    status(result.sections.length ? '' : 'No clear beat found. Set the tempo by hand or tap along.');
    applyTempo();
    save();
    ask(nextQuestion(result, asked, thorough), result);
  } catch (e) {
    if (target === track) status(`Tempo detection failed: ${(e as Error).message}`, true);
  } finally {
    $('detect').disabled = false;
  }
}

/** Shows a question about something the detection is unsure of, or none. */
function ask(question: Question | null, result?: AnalysisResult) {
  glide(document.querySelector('.lists')!, () => showQuestion(question, result));
}

/** Tempo from before an answer was tried out, to return to if none gets confirmed. */
let untried: { track: Track; tempo: TempoMap } | null = null;
/** Changes with every question, so that work for an earlier one can tell it is late. */
let questionId = 0;

function showQuestion(question: Question | null, result?: AnalysisResult) {
  questionId++;
  untried = null;
  $('ask').hidden = !question;
  if (!question || !result) return;
  const { topic } = question;
  const next = (latest = result) => { asked.add(topic); ask(nextQuestion(latest, asked, thorough), latest); };
  const answer = (more: Hints) => {
    asked.add(topic);
    hints = { ...hints, ...more };
    void detect(true);
  };
  const compared = topic === 'tempo' || topic === 'metre';
  $('ask-text').textContent = question.text;
  $('listen').hidden = compared;
  $('ask-skip').hidden = topic !== 'change';
  $('ask-skip').textContent = 'Not sure';
  $('ask-skip').onclick = () => next();
  if (compared) { compare(question, result, next, answer); return; }
  $('answers').replaceChildren(...(topic === 'one'
    ? [
      button('− beat', () => shiftBar(0, -1)),
      button('− 10 ms', () => editTempo((m) => nudge(m, 0, -0.01), true)),
      button('+ 10 ms', () => editTempo((m) => nudge(m, 0, 0.01), true)),
      button('+ beat', () => shiftBar(0, 1)),
      button('Confirm', () => next(), 'primary wide'),
    ]
    : question.answers.map(({ label, hints: more }) => button(label, () => (Object.keys(more).length ? answer(more) : next())))));
}

function button(label: string, run: () => void, style = '') {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = style;
  b.onclick = run;
  return b;
}

/** Lets the user hear the click for each answer before confirming one, or give another. */
function compare({ topic, answers }: Question, result: AnalysisResult, next: (latest: AnalysisResult) => void, answer: (more: Hints) => void) {
  const id = questionId, target = track!, audio = mono!, before = target.tempo!, known = hints;
  // Worked out one after another in advance, as each may take seconds on a phone.
  let queue: Promise<unknown> = Promise.resolve();
  const results = answers.map(({ hints: more, detected }) => {
    if (detected) return Promise.resolve(result);
    const found = queue.then(() => {
      if (id !== questionId) throw new Error('No longer needed');
      return analyse(audio, { ...known, ...more });
    });
    queue = found.catch(() => {});
    return found;
  });
  let choice = answers.findIndex((a) => a.detected), heard = result;
  const mark = () => options.forEach((b, i) => b.setAttribute('aria-pressed', String(i === choice)));
  const options = answers.map(({ label, detected, hints: more }, i) => button(label, async () => {
    choice = i;
    mark();
    confirm.disabled = true;
    // Silent until this answer's click is known. Playback must start right away, while the press permits it.
    engine.setBeats([], new Set());
    void listen();
    try {
      const found = await results[i]!;
      if (id !== questionId || choice !== i) return;
      heard = found;
      untried ??= { track: target, tempo: before };
      target.tempo = detected ? before : tempoFrom(found, { ...known, ...more });
      selected = 0;
      applyTempo();
      confirm.disabled = false;
    } catch (e) {
      if (id !== questionId || choice !== i) return;
      applyTempo();
      status(`Could not try this out: ${(e as Error).message}`, true);
    }
  }));
  const confirm = button('Confirm', () => {
    hints = { ...known, ...answers[choice]!.hints };
    save();
    next(heard);
  }, 'primary');
  const none = button('None of these', () => {
    const own = (more: Hints) => { thorough = true; answer(more); };
    $('ask-text').textContent = topic === 'tempo' ? 'Enter the tempo, or tap along.' : 'Choose the metre.';
    $('answers').replaceChildren(topic === 'tempo' ? ownTempo((bpm) => own({ bpm })) : ownMetre((beatsPerBar) => own({ ...answers[0]!.hints, beatsPerBar })));
    $('ask-skip').textContent = 'Back';
    $('ask-skip').hidden = false;
    $('ask-skip').onclick = show;
  });
  const show = () => {
    $('ask-text').textContent = text;
    $('ask-skip').hidden = true;
    const actions = document.createElement('div');
    actions.append(none, confirm);
    $('answers').replaceChildren(...options, actions);
  };
  const text = $('ask-text').textContent!;
  mark();
  show();
}

async function listen() {
  setClick(true);
  if (!engine.playing) await togglePlay();
}

/** Runs at the moment a button is pressed; a click only follows once it is let go. */
function onPress(button: HTMLElement, run: (event: Event) => void) {
  button.addEventListener('pointerdown', run);
  button.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.repeat) run(e); });
  return button;
}

/** Entering or tapping a tempo that is not among the answers. */
function ownTempo(use: (bpm: number) => void) {
  const form = document.createElement('form');
  form.innerHTML = '<input type="number" min="20" max="400" step="any" inputmode="decimal" placeholder="BPM" aria-label="BPM" required><button type="button">Tap</button><button>Use</button>';
  const [field, tapping] = form.elements as unknown as [HTMLInputElement, HTMLButtonElement];
  const own = new Taps();
  let last = engine.rate;
  onPress(tapping, (e) => {
    // The click of a wrong tempo would only get in the way.
    setClick(false);
    const rate = engine.playing ? engine.rate : 1;
    if (rate !== last) own.clear();
    last = rate;
    const result = own.add(e.timeStamp / 1000);
    tapping.textContent = result ? 'Tap' : `Tap ${own.count}/${ENOUGH_TAPS}`;
    if (result) field.value = String(readable(60 / result.period / rate, result.error / rate));
  });
  form.onsubmit = (e) => { e.preventDefault(); use(field.valueAsNumber); };
  return form;
}

/** Choosing a metre that is not among the answers. */
function ownMetre(use: (beatsPerBar: number) => void) {
  const form = document.createElement('form');
  const list = document.createElement('select');
  list.setAttribute('aria-label', 'Metre');
  list.append(...METRES.map((m) => new Option(m)));
  const confirm = button('Use', () => {});
  form.append(list, confirm);
  form.onsubmit = (e) => {
    e.preventDefault();
    const [beatsPerBar, note] = list.value.split('/').map(Number) as [number, number];
    unit = note;
    use(beatsPerBar);
  };
  return form;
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
  renderAmount();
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
  openTempo(index);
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
  setRows($('changes'), track!.id, map.sections.map((s, i) => {
    const from = i ? s.start : 0;
    const pen = iconButton('pen', `Edit ${describe(s)}`, () => openTempo(i));
    return row(from, describe(s), pen, i ? [iconButton('trash', `Delete change at ${format(from)}`, () => deleteChange(i))] : []);
  }), map.sections.map((s) => s.start));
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
  highlight($('changes'), index);
  renderRate();
}

/** Whether checkpoints, tempo changes and loop edges are placed on beats only. */
let snapping = true;
function toggleSnap() {
  snapping = !snapping;
  $('snap').setAttribute('aria-pressed', String(snapping));
  setIcon($('snap'), snapping ? 'snap' : 'free');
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
  setRows($('parts'), t.id, t.checkpoints.map((c, i) => {
    const pen = iconButton('pen', `Rename ${c.name}`, () => renameMark(i));
    const loop = iconButton('loop', `Loop ${c.name}`, () => (t.loopFrom === c.id ? stopLoop() : loopPart(i)));
    loop.classList.add('loop');
    return row(c.time, c.name, pen, [loop, iconButton('trash', `Delete ${c.name}`, () => deleteMark(i))]);
  }), t.checkpoints.map((c) => c.id));
  renderPartLoops();
}

function renameMark(index: number) {
  const mark = track!.checkpoints[index]!;
  editRow($('parts').children[index]!, mark.name, 'Checkpoint name', (text) => {
    if (text) { mark.name = text; save(); }
    renderMarks();
  });
}

/** Replaces the label of a row by a field. `finish` gets the text, or null if editing was cancelled. */
function editRow(li: Element, value: string, label: string, finish: (text: string | null) => void) {
  const field = document.createElement('input');
  field.value = value;
  field.setAttribute('aria-label', label);
  let done = false;
  const end = (keep: boolean) => {
    if (done) return;
    done = true;
    finish(keep ? field.value.trim() : null);
  };
  field.onblur = () => end(true);
  field.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.stopPropagation(); end(e.key === 'Enter'); }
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
  highlight($('parts'), index);
}

/** Marks a row as the current one and brings it into view. */
function highlight(list: HTMLElement, index: number) {
  [...list.children].forEach((el, i) => el.toggleAttribute('aria-current', i === index));
  const row = list.children[index];
  // A hidden list has no size, and scrolling would disturb whoever is editing.
  if (!row || !list.offsetParent || list.contains(document.activeElement?.closest('input') ?? null)) return;
  // In landscape, the lists scroll together instead of each on its own.
  const box = list.scrollHeight > list.clientHeight + 1 ? list : list.closest('.lists')!;
  const { top, height } = row.getBoundingClientRect();
  box.scrollBy({ top: top - box.getBoundingClientRect().top - height / 2, behavior: scrolling() });
}

// --- Lyrics ------------------------------------------------------------------

/** The detection in progress. It goes on when another track is opened. */
let listening: { id: string; abort: AbortController; text: string; done: number } | null = null;
let currentLine = -1, currentWord = -1;

const TABS = ['parts', 'changes', 'lyrics', 'chords'] as const;

/** Puts the line under the open tab. */
function underline() {
  const tab = document.querySelector<HTMLElement>('.tabs [aria-selected=true]')!, { style } = tab.parentElement!;
  style.setProperty('--at', `${tab.offsetLeft}px`);
  style.setProperty('--size', `${tab.offsetWidth}`);
}
new ResizeObserver(underline).observe(document.querySelector('.tabs')!);

function showTab(tab: typeof TABS[number]) {
  const open = TABS.findIndex((name) => !$(`${name}-panel`).hidden), next = TABS.indexOf(tab);
  if (open === next) return;
  // The content comes in from the side its tab is on.
  const bar = document.querySelector<HTMLElement>('.lists')!;
  bar.style.setProperty('--side', next > open ? '1' : '-1');
  bar.classList.add('switched');
  for (const name of TABS) {
    $(`tab-${name}`).setAttribute('aria-selected', String(name === tab));
    $(`${name}-panel`).hidden = name !== tab;
  }
  underline();
  $('add-mark').hidden = tab !== 'parts';
  $('add-change').hidden = tab !== 'changes';
  // Lines of lyrics are not bound to beats.
  $('snap').hidden = tab === 'lyrics';
  renderLyrics();
  renderChords();
  // Brings the current row into view, which hidden lists do not do.
  currentMark = currentSection = -1;
}

function renderLyrics() {
  if (!track) return;
  const t = track, lines = t.lyrics ?? [], busy = listening?.id === t.id, shown = !$('lyrics-panel').hidden;
  currentLine = currentWord = -1;
  $('no-lyrics').hidden = busy || lines.length > 0;
  $('listening').hidden = !busy;
  $('lyrics').hidden = busy;
  $('redo-lyrics').hidden = !shown || busy || !lines.length;
  $('add-line').hidden = !shown || busy;
  $('lyrics-hint').textContent = vocals(t) < 0
    ? 'Write down what is sung, line by line. This works best once the track is separated, which the volume window does.'
    : 'Write down what is sung, line by line, from the vocals.';
  if (busy) renderListening();
  setRows($('lyrics'), t.id, lines.map((l) => {
    const li = row(l.start, l.text, iconButton('pen', `Edit "${l.text}"`, () => editLine(l)), []);
    if (l.words) li.querySelector('.jump span')!.replaceChildren(...l.words.map((w) => Object.assign(document.createElement('span'), { textContent: w.text })));
    return li;
  }), [...lines]);
}

function renderListening() {
  if (!listening || listening.id !== track?.id) return;
  $('listening-text').textContent = listening.text;
  $<HTMLProgressElement>('listening-bar').value = listening.done;
}

function setLyrics(t: Track, lines: LyricLine[]) {
  if (lines.length) t.lyrics = lines; else delete t.lyrics;
  renderLyrics();
  save();
}

/** Edits a line. Leaving it empty removes it. */
function editLine(line: LyricLine) {
  const t = track!, before = t.lyrics!, index = before.indexOf(line);
  editRow($('lyrics').children[index]!, line.text, 'Line of the lyrics, empty to remove it', (text) => {
    if (track !== t || t.lyrics !== before) return;
    if (text) Object.assign(line, rewrite(line, text));
    if (text || (text === null && line.text)) { setLyrics(t, before); return; }
    setLyrics(t, before.filter((l) => l !== line));
    // A line that was just added and left empty needs no mention.
    if (line.text) status('Line removed.', false, () => { if (track === t) setLyrics(t, before); });
  });
}

function addLine() {
  if (!track || listening?.id === track.id) return;
  const line: LyricLine = { start: engine.position, end: Math.min(engine.duration, engine.position + 3), text: '' };
  setLyrics(track, [...track.lyrics ?? [], line].sort((a, b) => a.start - b.start));
  editLine(line);
}

function followLyrics(position: number) {
  const lines = track!.lyrics ?? [], { loop } = engine, index = lineAt(lines, position, loop), word = wordAt(lines[index], position, loop);
  if (index === currentLine && word === currentWord) return;
  // While a line is edited, its words are not there.
  $('lyrics').children[index]?.querySelectorAll('.jump > span > span').forEach((el, i) => el.classList.toggle('sung', i <= word));
  currentWord = word;
  if (index === currentLine) return;
  currentLine = index;
  highlight($('lyrics'), index);
}

const vocals = (t: Track) => t.stems?.findIndex((s) => /vocal|voice|gesang/i.test(s.name)) ?? -1;

async function findLyrics() {
  const t = track;
  if (!t) return;
  if (working()) return;
  if (needsReload()) return;
  const scope = await askScope([
    `Detecting the lyrics of a whole track takes a few minutes.${t.lyrics ? ' The lyrics already there are replaced.' : ''} Expect some mistakes, as singing is hard to understand; each line can be corrected.`,
    'The first time, about 250 MB are downloaded. Your recording stays on this device.',
  ]);
  if (!scope || working() || track !== t) return;
  const { loop } = scope;
  const job = listening = { id: t.id, abort: new AbortController(), text: 'Preparing…', done: 0 };
  renderLyrics();
  try {
    // Vocals that were only separated elsewhere are of no use here.
    const index = !t.separated || covers(t.separated, loop ?? { start: 0, end: engine.duration }) ? vocals(t) : -1;
    const audio = index < 0 ? await loadAudio(t.id) : (await loadStems(t.id))[index]!;
    const { words, language } = await detectLyrics(audio, $<HTMLSelectElement>('language').value, loop, (stage, done) => {
      job.text = `${stage === 'download' ? 'Loading the speech model' : 'Listening'}… ${Math.round(done * 100)}%`;
      job.done = done;
      renderListening();
    }, job.abort.signal);
    listening = null;
    flush();
    const target = track?.id === t.id ? track : (await listTracks()).find((x) => x.id === t.id);
    if (!target) return;
    // The tempo may have been corrected meanwhile.
    const found = toLines(words, language !== 'de', target.tempo ? layOut(target.tempo, (words.at(-1)?.start ?? 0) + 10) : undefined);
    if (!found.length) { status('No singing was found.'); return; }
    const lines = loop ? replaceLines(target.lyrics ?? [], found, loop) : found;
    if (target === track) setLyrics(target, lines); else await saveTrack({ ...target, lyrics: lines });
    status(`Lyrics of ${t.name}${loop ? ` from ${span(loop)}` : ''} are ready (${languageName(language)}).`);
  } catch (e) {
    if (!job.abort.signal.aborted) status(`Detecting lyrics failed: ${(e as Error).message}`, true);
  } finally {
    listening = null;
    // Redrawing would interrupt editing another track's lines.
    if (track?.id === t.id) renderLyrics();
  }
}

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
const languageName = (code: string) => { try { return languageNames.of(code) ?? code; } catch { return code; } };

// --- Chords ------------------------------------------------------------------

/** The detection in progress. It goes on when another track is opened. */
let recognising: { id: string; abort: AbortController; text: string; done: number } | null = null;
let currentChord = -1;
/** What the chords of the current track can be chosen from again. */
let heard: Heard | null = null;
/** The chords as they sound, which differs from those of the recording when it is transposed. */
let sounding: Chord[] = [];
/** The key as it sounds. */
const soundingKey = (t: Track) => (t.key ? transposeKey(t.key, t.transpose ?? 0) : null);

function renderChords() {
  if (!track) return;
  const t = track, chords = t.chords ?? [], busy = recognising?.id === t.id, shown = !$('chords-panel').hidden;
  currentChord = -2;
  $('no-chords').hidden = busy || chords.length > 0;
  $('recognising').hidden = !busy;
  $('chords').hidden = busy;
  $('harmony').hidden = busy;
  // Transposing also works without knowing the chords.
  $('chord-now').hidden = $('key-row').hidden = !chords.length;
  $('add-chord').hidden = !shown || busy;
  if (busy) renderRecognising();
  renderAmount();
  const key = soundingKey(t), semitones = t.transpose ?? 0;
  sounding = chords.map((c) => ({ ...c, name: transpose(c.name, semitones, key) }));
  $<HTMLSelectElement>('key').value = key ? `${key.root}${key.minor ? 'm' : ''}` : '';
  const amount = semitones > 0 ? `+${semitones}` : semitones < 0 ? `−${-semitones}` : '0';
  $('semitones').textContent = amount;
  $('untransposed').classList.toggle('changed', !!semitones);
  $('untransposed').setAttribute('aria-label', `Transposed by ${amount} semitones. Back to the original pitch`);
  $('lower').disabled = semitones <= -MAX_TRANSPOSE;
  $('higher').disabled = semitones >= MAX_TRANSPOSE;
  setRows($('chords'), t.id, chords.map((c, i) => row(c.start, label(sounding[i]!), iconButton('pen', `Edit ${label(sounding[i]!)}`, () => editChord(c)), [])), [...chords]);
}

/** Plays the music in another key. Chords and key are shown as they then sound. */
function setTranspose(semitones: number) {
  if (!track || Math.abs(semitones) > MAX_TRANSPOSE) return;
  if (semitones) track.transpose = semitones; else delete track.transpose;
  engine.setSemitones(semitones);
  renderChords();
  save();
}

/** Shows how many chords are wanted, if they can still be chosen again. */
function renderAmount() {
  const usable = !!heard && fits(heard, beats);
  $('amount').hidden = !usable;
  $('outdated').hidden = !heard || usable;
  input('chord-level').value = String(track?.chordLevel ?? USUAL);
}

/** Chooses the chords again. Those settled by hand stay. */
function chooseChords(level: number) {
  if (!track || !heard || !fits(heard, beats)) return;
  const { key = null, fixed = [] } = track;
  track.chordLevel = level;
  const { duration } = engine, { chords } = toChords(decode(heard, beats, accents, LEVELS[level]), duration);
  const named = chords.map((c) => ({ ...c, name: respell(c.name, key) }));
  // Where nothing was listened to, chords stay as they are.
  const chosen = known(heard, duration).reduce((all, part) => replaceChords(all, named, part, duration), track.chords ?? []);
  setChords(track, correct(chosen, fixed, duration));
}

function renderRecognising() {
  if (!recognising || recognising.id !== track?.id) return;
  $('recognising-text').textContent = recognising.text;
  $<HTMLProgressElement>('recognising-bar').value = recognising.done;
}

function setChords(t: Track, chords: Chord[], fixed = t.fixed) {
  if (chords.length) t.chords = chords; else delete t.chords;
  if (fixed?.length) t.fixed = fixed; else delete t.fixed;
  renderChords();
  save();
}

/** Edits a chord. Leaving it empty removes it, so that the one before it lasts longer. */
function editChord(chord: Chord, added = false) {
  const t = track!, before = t.chords!, index = before.indexOf(chord), fixed = t.fixed ?? [];
  const settle = (name: string) => fix(fixed, { start: chord.start, end: before[index + 1]?.start ?? engine.duration, name });
  const hint = `Chord such as F#m7 or C/E, ${NO_CHORD} for none, empty to remove it`;
  editRow($('chords').children[index]!, added ? '' : sounding[index]!.name || NO_CHORD, hint, (text) => {
    if (track !== t || t.chords !== before) return;
    // Typed as it sounds, but kept as it is in the recording.
    const typed = text && (/^(n\.?c?\.?|[-–])$/i.test(text) ? '' : clean(text));
    const name = typed && transpose(typed, -(t.transpose ?? 0), t.key ?? null);
    if (text && name === null) status(`"${text}" is not a chord. Write it like F#m7 or C/E.`, true);
    if (text && name !== null) { chord.name = name; setChords(t, before, settle(name)); return; }
    if (!added && text !== '') { renderChords(); return; }
    // Without it, the chord before it lasts longer.
    setChords(t, before.filter((c) => c !== chord), added ? fixed : settle(before[index - 1]?.name ?? ''));
    if (!added) status('Chord removed.', false, () => { if (track === t) setChords(t, before, fixed); });
  });
}

function addChord() {
  if (!track || recognising?.id === track.id) return;
  const start = snap(engine.position), chords = track.chords ?? [];
  const existing = chords.find((c) => Math.abs(c.start - start) < MIN_PART);
  if (existing) { editChord(existing); return; }
  const chord: Chord = { start, name: '' };
  setChords(track, [...chords, chord].sort((a, b) => a.start - b.start));
  editChord(chord, true);
}

function chooseKey(value: string) {
  if (!track) return;
  const key = value ? transposeKey({ root: parseInt(value), minor: value.endsWith('m') }, -(track.transpose ?? 0)) : null;
  if (key) track.key = key; else delete track.key;
  const rename = <T extends Chord | Fixed>(all: T[] = []) => all.map((c) => ({ ...c, name: respell(c.name, key) }));
  setChords(track, rename(track.chords), rename(track.fixed));
}

function followChords(position: number) {
  const chords = track!.chords ?? [], index = chordAt(chords, position);
  if (index === currentChord) return;
  currentChord = index;
  $('chord-now').textContent = index < 0 ? '–' : label(sounding[index]!);
  highlight($('chords'), index);
}

async function findChords() {
  const t = track;
  if (!t || working()) return;
  const scope = t.chords || t.loop ? await askScope(t.chords ? ['Detect again? This replaces the chords there, including your changes. For the whole track, also the key.'] : ['Find the chords and the key.']) : { loop: null };
  if (!scope || working() || track !== t) return;
  const { loop } = scope;
  // The beats may be edited meanwhile.
  const [times, bars] = [beats, accents], { duration } = engine;
  const job = recognising = { id: t.id, abort: new AbortController(), text: 'Preparing…', done: 0 };
  renderChords();
  try {
    const found = await hearChords(await loadAudio(t.id), times, loop, (stage, done) => {
      job.text = `${stage === 'download' ? 'Loading the chord model' : 'Listening'}… ${Math.round(done * 100)}%`;
      job.done = done;
      renderRecognising();
    }, job.abort.signal);
    recognising = null;
    const { chords, key } = toChords(decode(found, times, bars, LEVELS[t.chordLevel ?? USUAL]), duration);
    if (!chords.some((c) => c.name)) { status('No chords were found.'); return; }
    flush();
    const target = track?.id === t.id ? track : (await listTracks()).find((x) => x.id === t.id);
    if (!target) return;
    let all = chords, sounds = found, fixed: Fixed[] = [];
    if (loop) {
      sounds = combine(await loadHeard(t.id).catch(() => null), found);
      // The key was found in more of the music, or chosen by hand.
      const named = chords.map((c) => ({ ...c, name: respell(c.name, target.key ?? key) }));
      const part = known(found, duration)[0]!;
      all = replaceChords(target.chords ?? [], named, part, duration);
      fixed = unfix(target.fixed ?? [], part);
      if (key) target.key ??= key;
    } else if (key) target.key = key; else delete target.key;
    if (fixed.length) target.fixed = fixed; else delete target.fixed;
    await saveHeard({ ...target, chords: all }, sounds);
    if (target === track) { heard = sounds; setChords(target, all); }
    status(`Chords of ${t.name}${loop ? ` from ${span(loop)}` : ''} are ready${key && !loop ? `. The key seems to be ${pretty(keyName(soundingKey(target)!))}` : ''}.`);
  } catch (e) {
    if (!job.abort.signal.aborted) status(`Detecting chords failed: ${(e as Error).message}`, true);
  } finally {
    recognising = null;
    // Redrawing would interrupt editing another track's chords.
    if (track?.id === t.id) renderChords();
  }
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
  setIcon($('play'), engine.playing ? 'pause' : 'play');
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

for (const name of TABS) on(`tab-${name}`, () => showTab(name));
on('detect-lyrics', () => void findLyrics());
on('redo-lyrics', () => void findLyrics());
on('cancel-lyrics', () => listening?.abort.abort());
on('add-line', addLine);
$('language').append(...LANGUAGES.map((l) => new Option(languageName(l), l)));
on('detect-chords', () => void findChords());
on('redo-chords', () => void findChords());
on('cancel-chords', () => recognising?.abort.abort());
on('add-chord', addChord);
on('lower', () => setTranspose((track?.transpose ?? 0) - 1));
on('higher', () => setTranspose((track?.transpose ?? 0) + 1));
on('untransposed', () => setTranspose(0));
input('chord-level').oninput = () => chooseChords(input('chord-level').valueAsNumber);
$('key').append(new Option('Key unknown', ''), ...[false, true].flatMap((minor) => Array.from({ length: 12 }, (_, root) => new Option(pretty(keyName({ root, minor })), `${root}${minor ? 'm' : ''}`))));
$<HTMLSelectElement>('key').onchange = (e) => chooseKey((e.target as HTMLSelectElement).value);
on('separate', () => void separateTrack());
on('separate-more', () => void separateTrack());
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
  if (!track?.tempo?.edited || confirm('Detect again? This replaces the tempo and metre of this track, including your changes.')) {
    closePopover();
    void detect();
  }
});
on('earlier', () => editTempo((m) => nudge(m, selected, -0.01)));
for (const b of document.querySelectorAll<HTMLElement>('[data-shift]')) b.onclick = () => shiftBar(selected, Number(b.dataset.shift));
on('listen', () => void listen());
on('later', () => editTempo((m) => nudge(m, selected, 0.01)));
on('add-change', addChangeHere);
on('add-mark', addMark);
on('snap', toggleSnap);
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
  loop: track?.loop ?? null, checkpoints: track?.checkpoints ?? [], chords: track ? sounding : [],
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
  if (!track || (e.key === ' ' && target.closest('.pop')) || target.closest('dialog') || e.ctrlKey || e.metaKey || e.altKey || target.matches('input:not([type=range]):not([type=checkbox]), select')) return;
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
  if (e.key === ' ' && !(e.target as HTMLElement).closest('.pop, dialog') && (e.target as HTMLElement).matches('button')) e.preventDefault();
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
    followLyrics(s.position);
    followChords(s.position);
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
