# Tapping Player

Installable web app for practising with your own recordings: tempo without pitch change, loops, checkpoints, and a click that follows detected beats. Audio stays on the device.

    npm install
    rustup target add wasm32-unknown-unknown
    npm run dev       # http://localhost:5173
    npm test          # Rust beat detection, timing, click/music sync
    npm run build     # static site in dist/

Shortcuts: Space play/pause, ←/→ 5 s, L loop current part, M checkpoint, C click, 1-9 jump to checkpoint, -/+ speed.

Checkpoints and tempo changes can be dragged in the waveform: the wide handle at the top snaps to beats, the narrow one at the bottom moves freely. Holding Shift while dragging these or a loop edge also turns off snapping.

## Layout
- `dsp/` Rust detection of tempo, beats, bar length and bar start, compiled to WASM and run in a worker
- `src/transport.ts` maps the audio clock to track position; clicks and display both use it
- `src/popover.ts` windows that open from buttons
- `src/engine.ts` playback and click scheduling
- `src/beats.ts` tempo map (sections with their own tempo and metre) and its editing; `src/questions.ts` what to ask when detection is unsure; `src/store.ts` IndexedDB; `src/waveform.ts` drawing

## Credits
Time stretching by [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/) (MIT).
