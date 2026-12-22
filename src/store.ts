import type { TempoMap } from './beats.ts';
import type { Loop } from './transport.ts';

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
}

const wrap = <T>(r: IDBRequest<T>) => new Promise<T>((ok, fail) => {
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});

const database = new Promise<IDBDatabase>((ok, fail) => {
  // The project's former name; changing it would lose everybody's tracks.
  const r = indexedDB.open('practice-player', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('tracks', { keyPath: 'id' });
    // Audio is stored separately, so saving settings does not rewrite it.
    r.result.createObjectStore('audio');
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});

async function transact(write: boolean, run: (t: IDBTransaction) => void) {
  const t = (await database).transaction(['tracks', 'audio'], write ? 'readwrite' : 'readonly');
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
export const addTrack = (track: Track, data: ArrayBuffer) => transact(true, (t) => {
  t.objectStore('tracks').put(track);
  t.objectStore('audio').put(data, track.id);
});
export const deleteTrack = (id: string) => transact(true, (t) => {
  t.objectStore('tracks').delete(id);
  t.objectStore('audio').delete(id);
});
export async function loadAudio(id: string): Promise<ArrayBuffer> {
  const data = await wrap((await database).transaction('audio').objectStore('audio').get(id));
  if (!data) throw new Error('The audio for this track is missing.');
  return data;
}
