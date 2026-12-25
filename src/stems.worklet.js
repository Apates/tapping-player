/**
 * Lets the stretch processor play several stems: they are mixed as it reads them, before stretching.
 * That costs no more than a single recording, and the stems cannot drift apart.
 * Must be loaded before the stretch module, whose registration it extends. Not compiled, hence JavaScript.
 */
const MAX_STEMS = 8;
const register = globalThis.registerProcessor;

globalThis.registerProcessor = (name, Base) => register(name, class extends Base {
  static get parameterDescriptors() {
    return Array.from({ length: MAX_STEMS }, (_, i) => ({ name: `stem${i}`, defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' }));
  }

  #gains = new Float32Array(MAX_STEMS);
  #scratch = [new Float32Array(0), new Float32Array(0)];

  /** Stands in for a channel of samples, but mixes the part being read from 16-bit left/right pairs. */
  #channel(stems, side) {
    return {
      length: stems[0].length,
      subarray: (from, to) => {
        if (this.#scratch[side].length < to - from) this.#scratch[side] = new Float32Array(to - from);
        const out = this.#scratch[side].subarray(0, to - from).fill(0);
        for (let s = 0; 2 * s < stems.length; s++) {
          const gain = this.#gains[s] / 32768;
          if (!gain) continue;
          const samples = stems[2 * s + side];
          for (let i = 0; i < out.length; i++) out[i] += samples[from + i] * gain;
        }
        return out;
      },
    };
  }

  process(inputs, outputs, parameters) {
    const stored = this.audioBuffers, stems = stored?.[0];
    if (!(stems?.[0] instanceof Int16Array)) return super.process(inputs, outputs, parameters);
    for (let s = 0; s < MAX_STEMS; s++) this.#gains[s] = parameters[`stem${s}`]?.[0] ?? 1;
    this.audioBuffers = [[this.#channel(stems, 0), this.#channel(stems, 1)]];
    try {
      return super.process(inputs, outputs, parameters);
    } finally {
      this.audioBuffers = stored;
    }
  }
});
