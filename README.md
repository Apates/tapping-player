# Tapping Player

Installable web app for practising with your own recordings: tempo without pitch change, loops, checkpoints, and a click that follows detected beats, and stems to mute or solo. Audio stays on the device.

    npm install
    rustup target add wasm32-unknown-unknown
    npm run dev       # http://localhost:5173
    npm test          # Rust beat detection, timing, click/music sync
    npm run build     # static site in dist/

Shortcuts: Space play/pause, ←/→ 5 s, L loop current part, M checkpoint, C click, 1-9 jump to checkpoint, -/+ speed.

Checkpoints and tempo changes can be dragged in the waveform: the wide handle at the top snaps to beats, the narrow one at the bottom moves freely. Holding Shift while dragging these or a loop edge also turns off snapping.

## Stems
The volume window splits a track into drums, bass, vocals and the rest, or takes stem files made elsewhere. Separation runs in the browser: with WebGPU if there is any, otherwise on the processor, which takes longer than the track itself. The app says which of them is used, and why if it is not the graphics card. On Linux, browsers may need WebGPU switched on: `dom.webgpu.enabled` in Firefox's `about:config`, or "Unsafe WebGPU Support" in `chrome://flags`. The network (about 170 MB) is downloaded from Hugging Face on first use and kept.

Phones may lack the memory to separate. "Export current track" in the track list writes one file with recording, stems, checkpoints and tempo; add that file on the phone.

While a loop is on, separation and the detection of lyrics and chords can also be done for that loop only. The results join what is already there, so a track can be worked through loop by loop. Outside the separated loops, the stem "Other" holds the whole recording.

## Lyrics
The lyrics tab writes down what is sung and follows along word by word; tapping a line jumps to it. Lines are divided at pauses, long notes, punctuation and near the start of bars, so correct the tempo first if it is wrong. Detection uses Whisper (about 250 MB, downloaded from Hugging Face on first use and kept) and works best on a separated track. Expect mistakes: on a minute each of two songs, 16% and 32% of the words were wrong, and singing that is hard to understand comes out far worse. The pen corrects a line, and emptying it removes it.

## Chords
The chords tab writes down the chords and the key, and shows them below the waveform. The network (about 10 MB) is downloaded from Hugging Face on first use and kept. Chords only change on beats, so correct the tempo first if it is wrong. The pen corrects a chord, emptying it removes it, and choosing another key renames the notes. The slider chooses between fewer and more chords without listening again, and leaves corrected chords alone; after the tempo is changed, detect again to use it.

The buttons above the chords transpose the music by up to an octave, with or without detected chords. Chords and key are shown as they then sound; the number in the middle goes back to the original. The recording itself is not changed.

Measured on 24 solo guitar recordings of [GuitarSet](https://zenodo.org/records/3371780), compared with their chord sheets: 86% of the time the root was right, 82% also major or minor, and the key was right for all of them. Sevenths are far less reliable. Whole bands have not been measured, and are probably harder.

## Layout
- `dsp/` Rust detection of tempo, beats, bar length and bar start, and in `dsp/src/cqt.rs` the spectrogram for the chord network, compiled to WASM and run in workers
- `src/transport.ts` maps the audio clock to track position; clicks and display both use it
- `src/popover.ts` windows that open from buttons; `src/motion.ts` movement that CSS cannot do alone
- `src/engine.ts` playback and click scheduling
- `src/demucs.ts` spectrograms and segments around the separation network, `src/separate.worker.ts` running it, `src/ogg.ts` and `src/encode.worker.ts` saving the result
- `src/stems.worklet.js` mixes stems inside the stretcher's worklet; `src/stems.ts` everything else about them; `src/practice.ts` export file
- `src/lyrics.ts` finding sung passages and arranging words in lines, `src/lyrics.worker.ts` running the speech model
- `src/chords.ts` choosing chords from what the network hears, names, keys and scales; `src/chords.worker.ts` running it; `src/download.ts` keeping networks
- `src/beats.ts` tempo map (sections with their own tempo and metre) and its editing; `src/questions.ts` what to ask when detection is unsure; `src/store.ts` IndexedDB; `src/waveform.ts` drawing

## Credits
Time stretching by [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/) (MIT).

Stem separation by [Demucs](https://github.com/facebookresearch/demucs) (code: MIT), using [this ONNX conversion](https://huggingface.co/webnn/stem-separator), run by [ONNX Runtime](https://onnxruntime.ai) (MIT). The licence of the trained weights is [not clearly stated](https://huggingface.co/adefossez/HTDemucs/discussions/1) and may exclude commercial use; they are not part of this repository.

Chord detection by [a network of Junyan Jiang et al.](https://github.com/music-x-lab/ISMIR2019-Large-Vocabulary-Chord-Recognition) (MIT), using [this ONNX conversion](https://huggingface.co/d0d0d9/prisjam-models); its spectrogram follows [librosa](https://librosa.org) (ISC).

Lyrics detection by [Whisper](https://github.com/openai/whisper) (MIT), using [this ONNX conversion](https://huggingface.co/onnx-community/whisper-small_timestamped), run by [Transformers.js](https://github.com/huggingface/transformers.js) (Apache 2.0).
