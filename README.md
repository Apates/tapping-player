# Tapping Player

Installable web app for practising with your own recordings: tempo without pitch change, loops, checkpoints, and a click that follows detected beats. Audio stays on the device.

    npm install
    rustup target add wasm32-unknown-unknown
    npm run dev       # http://localhost:5173
    npm test          # Rust beat detection, timing, click/music sync
    npm run build     # static site in dist/

Shortcuts: Space play/pause, ←/→ 5 s, L loop current part, M checkpoint, C click, 1-9 jump to checkpoint, -/+ speed.

## Layout
- `dsp/` Rust detection of tempo, beats, bar length and bar start, compiled to WASM and run in a worker
- `src/transport.ts` maps the audio clock to track position; clicks and display both use it
- `src/popover.ts` windows that open from buttons
- `src/engine.ts` playback and click scheduling
- `src/beats.ts` tempo map (sections with their own tempo and metre) and its editing; `src/store.ts` IndexedDB; `src/waveform.ts` drawing

## Deployment
Every push to `main` runs the tests and publishes to <https://apates.github.io/tapping-player/>.

On an iPhone, open that page in Safari, then Share > Add to Home Screen. AudioWorklet needs HTTPS, so a plain `http://<LAN address>` will not work.

## Credits
Time stretching by [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/) (MIT).
