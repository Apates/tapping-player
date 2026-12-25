import type { TempoMap } from './beats.ts';
import type { Loop } from './transport.ts';
import type { Stem } from './stems.ts';
import type { LyricLine } from './lyrics.ts';

export interface Checkpoint { id: string; name: string; time: number }

export interface Track {
  id: string;
  name: string;
  added: number;
  tempo: TempoMap | null;
  checkpoints: Checkpoint[];
  /** The active loop, if any, and the checkpoint that controls it. */
  loop: Loop | null;
  loopFrom: string | null;
  rate: number;
  /** Settings of the stems, if there are any; their audio is stored separately. */
  stems?: Stem[];
  lyrics?: LyricLine[];
}

const wrap = <T>(r: IDBRequest<T>) => new Promise<T>((ok, fail) => {
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});

const database = new Promise<IDBDatabase>((ok, fail) => {
  // The project's former name; changing it would lose everybody's tracks.
  const r = indexedDB.open('practice-player', 2);
  r.onupgradeneeded = ({ oldVersion }) => {
    r.result.createObjectStore('stems');
    if (oldVersion) return;
    r.result.createObjectStore('tracks', { keyPath: 'id' });
    // Audio is stored separately, so saving settings does not rewrite it.
    r.result.createObjectStore('audio');
  };
  // Let a later version in another tab upgrade the database.
  r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
  r.onerror = () => fail(r.error);
  r.onblocked = () => fail(new Error('close all other tabs with this app, then reload.'));
});

async function transact(write: boolean, run: (t: IDBTransaction) => void) {
  const t = (await database).transaction(['tracks', 'audio', 'stems'], write ? 'readwrite' : 'readonly');
  run(t);
  await new Promise<void>((ok, fail) => {
    t.oncomplete = () => ok();
    t.onabort = t.onerror = () => fail(t.error);
  });
}

/** Tracks saved before tempo maps existed have a single tempo and metre. */
interface OldGrid { kind: 'fixed' | 'tracked'; bpm: number; tracked: number[]; beatsPerBar: number; downbeat: number }

function upgrade(track: Track & { grid?: OldGrid | null }): Track {
  const { grid, ...rest } = track;
  if (rest.tempo !== undefined) return rest;
  if (!grid) return { ...rest, tempo: null };
  const { bpm, beatsPerBar, downbeat, tracked } = grid;
  return { ...rest, tempo: { sections: [{ start: downbeat, bpm, beatsPerBar, unit: 4, tracked: grid.kind === 'tracked' }], tracked, edited: true } };
}

export async function listTracks(): Promise<Track[]> {
  const all: Track[] = await wrap((await database).transaction('tracks').objectStore('tracks').getAll());
  return all.map(upgrade).sort((a, b) => b.added - a.added);
}
export const saveTrack = (track: Track) => transact(true, (t) => t.objectStore('tracks').put(track));
export const addTrack = (track: Track, data: ArrayBuffer, stems: ArrayBuffer[] = []) => transact(true, (t) => {
  t.objectStore('tracks').put(track);
  t.objectStore('audio').put(data, track.id);
  if (stems.length) t.objectStore('stems').put(stems, track.id);
});
export const deleteTrack = (id: string) => transact(true, (t) => {
  t.objectStore('tracks').delete(id);
  t.objectStore('audio').delete(id);
  t.objectStore('stems').delete(id);
});
/** Saves a track along with the audio of its stems, or removes that audio. */
export const saveStems = (track: Track, stems: ArrayBuffer[] | null) => transact(true, (t) => {
  t.objectStore('tracks').put(track);
  if (stems) t.objectStore('stems').put(stems, track.id);
  else t.objectStore('stems').delete(track.id);
});
export const loadStems = async (id: string): Promise<ArrayBuffer[]> =>
  await wrap((await database).transaction('stems').objectStore('stems').get(id)) ?? [];
export async function loadAudio(id: string): Promise<ArrayBuffer> {
  const data = await wrap((await database).transaction('audio').objectStore('audio').get(id));
  if (!data) throw new Error('The audio for this track is missing.');
  return data;
}
