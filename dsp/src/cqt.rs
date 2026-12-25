//! The spectrogram the chord network was trained on: librosa's `hybrid_cqt` with 36 bins per
//! octave from F#0 at 22,050 Hz, one frame every 512 samples. The network was trained with
//! transposed music and sees only the 252 bins from C1 on.
//!
//! Low notes are measured in a slowed-down copy of the signal, where their long filters are
//! short enough to be applied directly. The highest notes use a plain spectrum, as in librosa.
//! All filters follow the tuning of the recording, in steps finer than a bin.

use std::f64::consts::PI;

pub const RATE: f64 = 22_050.0;
pub const BINS: usize = 252;
const HOP: usize = 512;
const PER_OCTAVE: f64 = 36.0;
/// C1.
const LOWEST: f64 = 32.703_195_662_574_83;
const FFT: usize = 1024;

/// Cycles covered by each filter.
fn cycles() -> f64 {
    let step = 2f64.powf(2.0 / PER_OCTAVE);
    (step + 1.0) / (step - 1.0)
}

/// `tuning` is given in bins, as everywhere here.
fn frequency(bin: usize, tuning: f64) -> f64 {
    LOWEST * 2f64.powf((bin as f64 + tuning) / PER_OCTAVE)
}

/// Magnitudes of the spectrum around the start of each hop; `size` is a power of two.
fn spectra(samples: &[f32], size: usize, mut each: impl FnMut(usize, &[f32])) {
    let half = size / 2;
    let window: Vec<f32> = (0..size).map(|i| (0.5 - 0.5 * (2.0 * PI * i as f64 / size as f64).cos()) as f32).collect();
    let (mut re, mut im, mut out) = (vec![0.0f32; size], vec![0.0f32; size], vec![0.0f32; half + 1]);
    for t in 0..=samples.len() / HOP {
        for (i, (r, w)) in re.iter_mut().zip(&window).enumerate() {
            *r = (t * HOP + i).checked_sub(half).and_then(|j| samples.get(j)).map_or(0.0, |x| x * w);
        }
        im.fill(0.0);
        super::fft(&mut re, &mut im);
        for (k, v) in out.iter_mut().enumerate() {
            *v = re[k].hypot(im[k]);
        }
        each(t, &out);
    }
}

/// How far the recording is from standard pitch, as in librosa's `estimate_tuning`: the most
/// common deviation among the peaks of all spectra, leaving out the weaker half of them.
fn tuning(samples: &[f32]) -> f64 {
    const SIZE: usize = 2048;
    let mut peaks: Vec<(f32, f64)> = Vec::new();
    spectra(samples, SIZE, |_, s| {
        let least = 0.1 * s.iter().copied().fold(0.0, f32::max);
        for k in 1..SIZE / 2 {
            let pitch = k as f64 * RATE / SIZE as f64;
            if !(150.0..4000.0).contains(&pitch) || s[k] <= least || s[k] <= s[k - 1] || s[k] < s[k + 1] {
                continue;
            }
            let (a, b) = (s[k + 1] + s[k - 1] - 2.0 * s[k], 0.5 * (s[k + 1] - s[k - 1]));
            let shift = if b.abs() < a.abs() { -b / a } else { 0.0 };
            peaks.push((s[k] + 0.5 * b * shift, (k as f64 + shift as f64) * RATE / SIZE as f64));
        }
    });
    if peaks.is_empty() {
        return 0.0;
    }
    peaks.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut counts = [0usize; 100];
    for (_, pitch) in &peaks[peaks.len() / 2..] {
        let bins = PER_OCTAVE * (pitch / 440.0).log2();
        let deviation = (bins + 0.5).rem_euclid(1.0);
        counts[((deviation * 100.0) as usize).min(99)] += 1;
    }
    // The first of the most common ones.
    let most = (0..100).rev().max_by_key(|&i| counts[i]).unwrap();
    most as f64 / 100.0 - 0.5
}

/// A windowed complex tone around its centre, scaled so that its window sums to one.
fn filter(frequency: f64, rate: f64) -> (Vec<f32>, Vec<f32>) {
    let length = cycles() * rate / frequency;
    let reach = (length / 2.0) as isize;
    let tone: Vec<(f64, f64, f64)> = (-reach..=reach)
        .map(|k| {
            let (sin, cos) = (2.0 * PI * frequency * k as f64 / rate).sin_cos();
            (0.5 + 0.5 * (2.0 * PI * k as f64 / length).cos(), cos, sin)
        })
        .collect();
    let sum: f64 = tone.iter().map(|t| t.0).sum();
    tone.iter().map(|(w, cos, sin)| ((w * cos / sum) as f32, (w * sin / sum) as f32)).unzip()
}

/// Halves the sample rate. Clean up to 80% of the new range, which is all that gets used.
fn halve(x: &[f32]) -> Vec<f32> {
    const REACH: isize = 27;
    let taps: Vec<(isize, f32)> = (-REACH..=REACH)
        .filter(|k| *k == 0 || k % 2 != 0)
        .map(|k| {
            let t = k as f64;
            let sinc = if k == 0 { 0.5 } else { (PI * t / 2.0).sin() / (PI * t) };
            // Blackman-Harris window.
            let a = PI * (t / (REACH + 1) as f64 + 1.0);
            let window = 0.35875 - 0.48829 * a.cos() + 0.14128 * (2.0 * a).cos() - 0.01168 * (3.0 * a).cos();
            (k, (sinc * window) as f32)
        })
        .collect();
    (0..x.len().div_ceil(2))
        .map(|i| {
            let at = 2 * i as isize;
            if at >= REACH && at + REACH < x.len() as isize {
                taps.iter().map(|&(k, w)| x[(at + k) as usize] * w).sum()
            } else {
                taps.iter().filter_map(|&(k, w)| Some(x.get(usize::try_from(at + k).ok()?)? * w)).sum()
            }
        })
        .collect()
}

/// Returns `BINS` magnitudes per frame, frame after frame.
pub fn cqt(samples: &[f32]) -> Vec<f32> {
    let frames = 1 + samples.len() / HOP;
    let mut out = vec![0.0f32; frames * BINS];
    let tuning = tuning(samples);
    let frequency = |bin| frequency(bin, tuning);
    let length = |bin| cycles() * RATE / frequency(bin);
    // Filters shorter than this are applied to the spectrum of each frame.
    let split = (0..BINS).find(|&b| length(b) <= FFT as f64 / 2.0).unwrap_or(BINS);

    let mut slowed = samples.to_vec();
    let mut level = 0;
    for bin in (0..split).rev() {
        while frequency(bin) * 5.0 <= RATE / (1 << level) as f64 && (HOP >> level) > 1 {
            slowed = halve(&slowed);
            level += 1;
        }
        let (re, im) = filter(frequency(bin), RATE / (1 << level) as f64);
        let (hop, reach, scale) = (HOP >> level, re.len() / 2, length(bin).sqrt() as f32);
        for t in 0..frames {
            // The recording is taken to be silent before its start and after its end.
            let skip = reach.saturating_sub(t * hop);
            let from = (t * hop + skip).saturating_sub(reach).min(slowed.len());
            let part = &slowed[from..(from + re.len() - skip).min(slowed.len())];
            let (mut a, mut b) = (0.0f32, 0.0f32);
            for ((x, r), i) in part.iter().zip(&re[skip..]).zip(&im[skip..]) {
                a += x * r;
                b += x * i;
            }
            out[t * BINS + bin] = a.hypot(b) * scale;
        }
    }

    let kernels: Vec<Vec<(usize, f32)>> = (split..BINS).map(|bin| kernel(frequency(bin))).collect();
    spectra(samples, FFT, |t, spectrum| {
        for (value, kernel) in out[t * BINS + split..].iter_mut().zip(&kernels) {
            *value = kernel.iter().map(|&(k, w)| spectrum[k] * w).sum();
        }
    });
    out
}

/// Weights by which a plain spectrum is summed up to one of the highest bins.
fn kernel(frequency: f64) -> Vec<(usize, f32)> {
    let (r, i) = filter(frequency, RATE);
    let (mut re, mut im) = (vec![0.0; FFT], vec![0.0; FFT]);
    re[..r.len()].copy_from_slice(&r);
    im[..i.len()].copy_from_slice(&i);
    super::fft(&mut re, &mut im);
    let scale = (cycles() * RATE / frequency / FFT as f64 / (FFT as f64).sqrt()) as f32;
    let size: Vec<f32> = (0..=FFT / 2).map(|k| re[k].hypot(im[k])).collect();
    // Like librosa, leaves out the smallest values, up to 1% of the total.
    let mut order: Vec<usize> = (0..size.len()).collect();
    order.sort_by(|&a, &b| size[a].total_cmp(&size[b]));
    let (total, mut sum) = (size.iter().sum::<f32>(), 0.0);
    let small = order.iter().take_while(|&&k| { sum += size[k]; sum < 0.01 * total }).count();
    order[small..].iter().map(|&k| (k, size[k] * scale)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(frequency: f64, seconds: f64) -> Vec<f32> {
        (0..(seconds * RATE) as usize).map(|i| (0.5 * (2.0 * PI * frequency * i as f64 / RATE).sin()) as f32).collect()
    }

    /// In the middle of a steady tone, its bin is half the amplitude times the root of the filter's length.
    #[test]
    fn tones_are_measured_in_their_own_bin() {
        for bin in [0, 7, 60, 131, 200, 217, 230, 251] {
            let out = cqt(&tone(frequency(bin, 0.0), 4.0));
            let frame = &out[86 * BINS..87 * BINS];
            let loudest = (0..BINS).max_by(|&a, &b| frame[a].total_cmp(&frame[b])).unwrap();
            let wanted = 0.25 * (cycles() * RATE / frequency(bin, 0.0)).sqrt() as f32;
            assert_eq!(loudest, bin);
            // The plain spectrum of the highest notes blurs neighbours together.
            if bin < 215 {
                assert!((frame[bin] / wanted - 1.0).abs() < 0.01, "bin {bin}: {} instead of {wanted}", frame[bin]);
            }
        }
    }

    #[test]
    fn a_tone_is_found_where_it_sounds() {
        let mut x = vec![0.0; RATE as usize];
        x.extend(tone(440.0, 1.0));
        x.extend(vec![0.0; RATE as usize]);
        let (out, bin) = (cqt(&x), 135);
        let level = |seconds: f64| out[(seconds * RATE / HOP as f64).round() as usize * BINS + bin];
        assert!(level(1.5) > 1.0 && level(0.8) < 0.01 && level(2.2) < 0.01);
        // Half the filter hears it at either end, give or take the distance to the nearest frame.
        assert!((level(1.0) / level(1.5) - 0.5).abs() < 0.1 && (level(2.0) / level(1.5) - 0.5).abs() < 0.1);
    }

    #[test]
    fn the_tuning_of_the_recording_is_followed() {
        for wanted in [-0.4, -0.1, 0.0, 0.3] {
            let mut x = tone(frequency(120, wanted), 2.0);
            x.extend(tone(frequency(147, wanted), 2.0));
            assert!((tuning(&x) - wanted).abs() < 0.1, "{} instead of {wanted}", tuning(&x));
        }
    }

    #[test]
    fn short_and_silent_recordings_do_no_harm() {
        assert_eq!(cqt(&[]).len(), BINS);
        assert_eq!(cqt(&[0.5; 100]).len(), BINS);
        assert!(cqt(&[0.0; 5000]).iter().all(|&v| v == 0.0));
    }
}
