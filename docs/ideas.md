# Ideas and next steps

As of 25 December 2026. Sizes are relative: **S** is a small change, **M** a feature of its own, **L** several features' worth. Points marked *to test* are assumptions that should be checked before anything is built on them.

## Summary

The app can already slow down, loop, click along, separate stems and follow lyrics. Three directions build on that:

1. **Everyday player:** queue, playlists, lock-screen controls. Mostly ordinary app work, with one real risk: playback with the screen locked on iPhones.
2. **Harmony:** key, chords and scales. The best value for practising, and more feasible than expected: a suitable chord model is only 9 MB.
3. **Melody:** notes of the vocals or a solo. Feasible on separated stems, but errors will be more noticeable than with chords.

Recommended order: **test background playback on real phones → chord lane with key → scales → playlists → melody.** The test comes first because its result decides whether the everyday player can stay a web app.

## Before anything new

| What | Why | Size |
|---|---|---|
| Try full-length songs on real phones | Separation, lyrics and four-stem playback were only tested with clips of up to a minute, and phones only as a small browser window | S |
| Commit the current work in parts | Much of it is uncommitted | S |
| Warn when storage runs low, show what each track uses | Stems add about 4 MB per minute; browsers may delete data when space is short | S |
| Settle the licence of the Demucs weights | It [is not clearly stated](https://huggingface.co/adefossez/HTDemucs/discussions/1). Matters if the app is ever sold or used commercially | S |

## 1. Everyday player

### What it needs
- **Queue and playlists (M):** play next, reorder, repeat, shuffle. Needs a new store in the database. A *practice list* could also remember speed and loop per entry.
- **Library that scales (M):** the track menu is fine for ten songs, not for two hundred. A screen of its own with search, sorting, and title, artist and cover read from the files.
- **Media controls (S):** the Media Session API provides lock-screen and headset buttons. Useful for practising too: a headset button could jump back to the checkpoint.
- **Gapless change (M):** prepare the next track before the current one ends.

### The main design decision
Practice playback decodes the whole song into memory, about 23 MB per minute, and runs the time stretcher continuously, even at normal speed. That is wasteful for listening.

**Proposal:** play through a normal `<audio>` element while nothing special is needed, and switch to the practice engine once speed, stems, loop or click are used. This saves battery and memory, and gives the best chance of playing in the background. The price is a second playback path, and a switch between them that must not be audible.

### Risks
- **iPhone with locked screen, to test first.** Reports about web apps on the home screen are discouraging: [Web Audio falling silent after going to the background](https://bugs.webkit.org/show_bug.cgi?id=291892), and [lock-screen controls that stop working](https://developer.apple.com/forums/thread/762582). The app already asks for the "playback" audio session, but reports disagree on whether that is enough.
- **No access to the phone's music library.** A web app cannot search the device for music; files have to be added by hand. Songs from streaming services are protected and cannot be used at all.
- **If that is too limiting:** the same code can be wrapped as a native app, for example with Capacitor. That solves background playback and file access, but adds app stores, signing and a second release process. Decide after the test, not before.

## 2. Key, chords and scales

### Chords (M to L)
**Done on 25 December 2026:** lane, tab with editing, key and its scale. On 24 solo guitar recordings, 86% of the roots and all keys were right. Still open: whole bands, whether leaving out drums and vocals helps, key changes, chords above the lyrics. The notes below are from before.

- **Model:** [this ONNX conversion](https://huggingface.co/d0d0d9/prisjam-models) of a large-vocabulary recogniser (Jiang et al., ISMIR 2019). It is 9 MB, knows sevenths, suspended chords and inversions, and its page states MIT for code and weights. It should run on the processor with the runtime the app already ships (*to test*).
- **Main work:** the audio has to be prepared exactly as in training. For a similar model, [a slightly different transform already cost about 1% of the results](https://huggingface.co/musetric/chordmini-onnx).
- **Our advantage:** beats are known, so chords can be snapped to beats and bars, which removes much flicker. Leaving out drums and vocals, using the stems, may help too (*to test*).
- **Display:** a chord lane under the waveform, the current and next chord in large type, and a *Chords* tab with editing as for lyrics. Chords above the lyrics lines would make a complete song sheet.
- **Expect mistakes**, especially with dense or distorted music. Editing is a must, not an extra.

### Key and scales (S to M, once chords exist)
- **Key:** can be derived from the chords or from how often each note occurs. No large model needed. Key changes can be handled as tempo changes are now.
- **Scales:** pure music theory on top of key and chords: suggest fitting scales, and show them on a fretboard or keyboard, with the notes of the current chord highlighted.
- **Transpose and capo (S):** the stretcher already supports changing the pitch, so playing a song in another key is close to free. Chords, key and scales move along. Good first step, useful by itself.

### Licence note
[Essentia.js](https://essentia.upf.edu/licensing_information.html) offers key and chord detection ready to use, but under the AGPL, which would require publishing the whole app under those terms. Better avoided.

## 3. Melody and notes

- **Notes from a stem (M):** [Basic Pitch](https://github.com/spotify/basic-pitch-ts) by Spotify runs in the browser, is Apache-licensed and reportedly about 1 MB. It works best with one instrument at a time, which is what separation provides.
- **Display:** a piano roll that scrolls with the waveform. Tablature is much harder, as the same note can be played in several places.
- **Export (S):** MIDI, for use in notation programs.
- **Expectation:** good for a clear vocal or bass line, poor for the "Other" stem, where several instruments are mixed.

## 4. Practice features

These need no new models, and many are small.

| Idea | Benefit | Size |
|---|---|---|
| **Speed trainer:** a loop gets faster every few rounds | The classic way to learn a hard passage | S |
| **Count-in** before playback or each loop | Time to get ready | S |
| **Loop a lyrics line** with one tap | Quick phrase practice | S |
| **Paste correct lyrics** and only detect the timing | Timing is the reliable part of detection, words are not | M |
| **Record yourself** over the track and compare | Hearing oneself is the best feedback. Needs the delay of microphone and speakers measured | M |
| **Live tuner and pitch display** against the detected melody | For singers. Depends on part 3 | M |
| **Practice diary:** time and speed reached per part | Motivation, and shows what needs work | S |
| **Separate only the loop** | Much shorter wait without a graphics processor | M |
| **Detect beats from the drum stem** | Possibly better tempo on difficult songs (*to test*) | S |

## Proposed plan

1. **Foundations:** commit, full songs on real phones, and a small test page for background playback on iPhone and Android.
2. **Quick wins:** transpose, speed trainer, count-in, looping a lyrics line.
3. **Chords and key:** first a measurement on a few songs with known chords, as was done for lyrics, then the lane and the tab. Stop here if the results are not good enough to be worth correcting.
4. **Scales** on fretboard and keyboard.
5. **Everyday player:** library screen, playlists, media controls, in the form the test in step 1 allows.
6. **Melody:** piano roll and MIDI.

## Open questions

- Which instruments matter most? This decides between fretboard, keyboard and singing features.
- Is it for personal use, or meant for others? This decides how much the model licences, first-use downloads and app stores matter.
- Should the everyday player replace the usual music app, or only play the practice repertoire in a row? The second is far simpler, and may be enough.
