import { copyFileSync, mkdirSync } from 'node:fs';
mkdirSync('src/generated', { recursive: true });
copyFileSync('dsp/target/wasm32-unknown-unknown/release/tapping_dsp.wasm', 'src/generated/dsp.wasm');
