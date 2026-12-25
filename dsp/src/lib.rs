//! Offline tempo, beat and metre analysis.
//!
//! 1. Spectral-flux onset envelope.
//! 2. Tempo over time: windowed autocorrelation and spectrum, smoothed by a Viterbi search.
//! 3. Beat tracking by dynamic programming, using the local tempo. The beat may be cut off at
//!    any moment, as in medleys edited from several recordings.
//! 4. Splitting the beats at such cuts and wherever else the tempo changes abruptly, then
//!    letting the parts compete for the exact place of each cut.
//! 5. Bending constant tempi where the musicians sway around them.
//! 6. Where all notes are equally loud, choosing the beats among them by the bars they form.
//! 7. Bar length and bar starts within each part, again allowing changes.

mod cqt;

use std::f32::consts::PI;

const FFT_SIZE: usize = 512;
const HOP: usize = 64;
const BANDS: usize = 24;
const TARGET_RATE: f32 = 11_025.0;
const MIN_BPM: f32 = 50.0;
const MAX_BPM: f32 = 220.0;
/// Seconds from a frame's start to the onset that makes its flux peak.
/// Calibrated by the tests below.
const ONSET_DELAY: f64 = 0.030;

/// A stretch of music with one tempo and one bar length.
#[derive(Debug, Clone)]
pub struct Section {
    /// The first beat of the section. The first section starts with a bar, and also covers
    /// everything before it.
    pub start: f64,
    /// Beats before the first full bar, as a recording may be cut in the middle of one.
    pub pickup: usize,
    pub bpm: f64,
    pub bar: usize,
    /// False if the tempo wanders, so that only `Analysis::beats` describes it.
    pub steady: bool,
    /// False if another bar length fits nearly as well.
    pub clear: bool,
    /// How much better this bar start fits than the next best beat; infinite if certain.
    pub lead: f32,
    /// Another tempo at which the same music might be counted.
    pub other_bpm: Option<f64>,
}

/// What the listener knows about the music.
#[derive(Debug, Default, Clone, Copy)]
pub struct Hints {
    /// Tempo and metre stay the same throughout.
    pub constant: bool,
    /// The tempo at which the listener counts, roughly.
    pub bpm: Option<f64>,
    /// Beats per bar.
    pub bar: Option<usize>,
}

#[derive(Debug, Default, Clone)]
pub struct Analysis {
    /// Empty when no beat was found.
    pub sections: Vec<Section>,
    /// Beat times of sections that are not steady.
    pub beats: Vec<f64>,
}

struct Signal {
    mono: Vec<f32>,
    rate: f32,
    env: Vec<f32>,
    bass: Vec<f32>,
    /// Onset strength above the bass.
    upper: Vec<f32>,
    /// How much the sound changes at each frame, relative to the average.
    novelty: Vec<f32>,
    frame_rate: f32,
}

impl Signal {
    /// None for recordings too short or silent to analyse.
    fn new(samples: &[f32], sample_rate: f32) -> Option<Self> {
        let factor = ((sample_rate / TARGET_RATE).floor() as usize).max(1);
        let mono: Vec<f32> = samples
            .chunks_exact(factor)
            .map(|c| c.iter().sum::<f32>() / factor as f32)
            .collect();
        let rate = sample_rate / factor as f32;
        let frame_rate = rate / HOP as f32;
        let (env, bass, upper, novelty) = onset_envelopes(&mono, frame_rate);
        if env.len() < (frame_rate * 4.0) as usize || env.iter().all(|&v| v == 0.0) {
            return None;
        }
        Some(Signal { mono, rate, env, bass, upper, novelty, frame_rate })
    }
}

pub fn analyze(samples: &[f32], sample_rate: f32) -> Analysis {
    analyze_with(samples, sample_rate, Hints::default())
}

pub fn analyze_with(samples: &[f32], sample_rate: f32, hints: Hints) -> Analysis {
    let Some(signal) = Signal::new(samples, sample_rate) else { return Analysis::default() };
    let (rate, frame_rate) = (signal.rate, signal.frame_rate);

    let (frames, cuts) = track_beats(&signal.env, &tempo_curve(&signal.env, frame_rate), frame_rate);
    if frames.len() < 4 {
        return Analysis::default();
    }
    let mut raw: Vec<f64> = frames
        .iter()
        .map(|&f| f as f64 / frame_rate as f64 + ONSET_DELAY)
        .collect();
    let mut weights: Vec<f64> = frames.iter().map(|&f| signal.env[f] as f64 + 0.01).collect();

    let duration = signal.mono.len() as f64 / rate as f64;
    let mut parts: Vec<(usize, usize)> = Vec::new();
    for (from, to) in cuts.iter().copied().chain([raw.len()]).scan(0, |from, to| Some((std::mem::replace(from, to), to))) {
        // Shorter pieces are the tracker searching for the beat.
        if to - from >= 8 {
            parts.extend(split_by_tempo(&raw[from..to], &weights[from..to]).into_iter().map(|(a, b)| (from + a, from + b)));
        }
    }
    if parts.is_empty() {
        parts.push((0, raw.len()));
    }
    if parts.len() > 1 {
        // Settled before placing cuts, as it affects where a part starts.
        for &(from, to) in &parts {
            if on_backbeat(&signal, &raw[from..to]) {
                let moved = between(&raw[from..to]);
                raw[from..to].copy_from_slice(&moved);
            }
        }
        (raw, parts) = place_cuts(&signal, &raw, &weights, &parts, duration);
        weights = raw.iter().map(|&t| onset_at(&signal, t, 0.01) as f64 + 0.01).collect();
    }
    let begin = |i: usize| if i == 0 { 0.0 } else { raw[i] };
    let end = |i: usize| if i < raw.len() { raw[i] } else { duration };
    let measure = |parts: &[(usize, usize)], constant: Option<Grid>| {
        let mut joined: Vec<(usize, usize, Option<Grid>)> = Vec::new();
        for &(from, to) in parts {
            let grid = steady_grid(&signal, &raw[from..to], &weights[from..to], begin(from), end(to), constant, hints.bpm);
            // Tracking may switch between two pulses of the same rhythm; join such parts again.
            if let (Some((start, last_end, Some(before))), Some(after)) = (joined.last_mut(), grid)
                && let Some(both) = join(&signal, *before, after, (begin(*start), raw[from]), (raw[from], end(to)))
            {
                (*before, *last_end) = (both, to);
                continue;
            }
            joined.push((from, to, grid));
        }
        joined
    };
    let mut out = Analysis::default();
    let mut joined = measure(&parts, None);
    if joined.len() > 1 || hints.constant {
        let spans: Option<Vec<(f64, f64, Grid)>> = joined.iter().map(|&(from, to, grid)| Some((begin(from), end(to), grid?))).collect();
        if let Some(grid) = spans.filter(|s| s.len() > 1).and_then(|s| shared_grid(&signal, &s)) {
            joined = vec![(0, raw.len(), Some(grid))];
        } else {
            // Syncopation can throw the tracker off for a while. If one constant tempo explains
            // the whole recording, that is the better answer.
            let fit = fit_grid(&signal, &raw, &weights, &parts);
            if hints.constant || fit.is_some_and(|f| one_tempo(f, &raw, &weights, &parts)) {
                joined = measure(&[(0, raw.len())], fit.map(|f| f.0));
            }
        }
    }
    let mut moved: Vec<(usize, Vec<f64>)> = Vec::new();
    for (from, to, grid) in &mut joined {
        match grid {
            Some((period, phase)) => {
                let beats = regular(*period, *phase, begin(*from), end(*to));
                if on_backbeat(&signal, &beats) && !starts_on_beat(&signal, *period, *phase % *period, 1) {
                    *phase = (*phase + *period / 2.0) % *period;
                }
            }
            None if on_backbeat(&signal, &raw[*from..*to]) => moved.push((*from, between(&raw[*from..*to]))),
            None => {}
        }
    }
    for (from, beats) in moved {
        raw[from..from + beats.len()].copy_from_slice(&beats);
    }
    let begin = |i: usize| if i == 0 { 0.0 } else { raw[i] };
    let end = |i: usize| if i < raw.len() { raw[i] } else { duration };
    for (from, to, grid) in &mut joined {
        if let Some(grid) = grid {
            *grid = realign(&signal, *grid, begin(*from), end(*to), hints.bpm.is_none());
        }
    }
    // Parts of one recording usually share their metre, so all of them have a say in it.
    let usual = (joined.len() > 1).then(|| {
        let mut votes = [0.0f32; 8];
        for &(from, to, grid) in &joined {
            let beats = grid.map_or_else(|| smooth(&raw[from..to]), |g| regular(g.0, g.1, begin(from), end(to)));
            for (length, fit) in Accents::new(&signal, &beats).fits(0, beats.len()) {
                votes[length] += fit * beats.len() as f32;
            }
        }
        (3..8).max_by(|&a, &b| votes[a].total_cmp(&votes[b])).unwrap()
    });
    for (from, to, grid) in joined {
        analyze_part(&signal, &raw[from..to], grid, begin(from), end(to), hints, usual, &mut out);
    }
    if let ([only], None) = (&mut out.sections[..], hints.bpm)
        && only.steady
    {
        only.other_bpm = other_tempo(&signal, &raw, (60.0 / only.bpm, only.start), only.bar, duration);
    }
    out
}

/// Share of the tracked beats a constant tempo must explain to be believed.
const SAME_TEMPO: f32 = 0.75;

/// How far off a tempo given by the listener may be, as they may have tapped it.
const TOLD: f64 = 0.04;

/// Beat period and the time of one beat.
type Grid = (f64, f64);

/// The constant tempo of a stretch, or None if it wanders.
fn steady_grid(signal: &Signal, raw: &[f64], weights: &[f64], begin: f64, end: f64, known: Option<Grid>, bpm: Option<f64>) -> Option<Grid> {
    let (mut period, mut phase, error) = fit_constant(raw, weights);
    if error >= 0.02 {
        (period, phase) = match known {
            Some(grid) => grid,
            None => fit_grid(signal, raw, weights, &[]).filter(|f| f.1 >= SAME_TEMPO)?.0,
        };
    }
    (period, phase) = round_tempo(signal, period, phase, raw[0], raw[raw.len() - 1]);
    Some(match bpm {
        Some(bpm) => {
            let grid = recount(signal, (period, phase), 60.0 / bpm, begin, end);
            // Where no related tempo is the one the listener counts, the tracker was wrong altogether.
            if (grid.0 * bpm / 60.0 - 1.0).abs() < TOLD { grid } else { grid_near(signal, 60.0 / bpm, (period, phase), begin, end) }
        }
        None => regroup(signal, period, phase, begin, end),
    })
}

/// One grid for two neighbouring stretches, if they share tempo and subdivisions.
fn join(signal: &Signal, a: Grid, b: Grid, span_a: (f64, f64), span_b: (f64, f64)) -> Option<Grid> {
    // The tempo of a short stretch is known only roughly; the fit below has the final say.
    if (a.0 / b.0 - 1.0).abs() > 0.01 {
        return None;
    }
    // Positions may differ by whole sixteenths, as each was chosen from less music.
    let (unit, border) = (a.0 / 4.0, span_b.0);
    let near = |g: Grid| g.1 + ((border - g.1) / g.0).round() * g.0;
    let steps = (near(b) - near(a)) / unit;
    if (steps - steps.round()).abs() * unit > 0.03 {
        return None;
    }
    let shifted = (b.0, b.1 - steps.round() * unit);
    let mut beats = regular(a.0, a.1, span_a.0, span_a.1);
    // The longer stretch decides which of the positions is the beat.
    if span_b.1 - span_b.0 > span_a.1 - span_a.0 {
        beats.iter_mut().for_each(|t| *t += steps.round() * unit);
        beats.extend(regular(b.0, b.1, span_b.0, span_b.1));
    } else {
        beats.extend(regular(shifted.0, shifted.1, span_b.0, span_b.1));
    }
    let (period, phase, error) = fit_constant(&beats, &vec![1.0; beats.len()]);
    (error < 0.015).then(|| round_tempo(signal, period, phase, beats[0], beats[beats.len() - 1]))
}

/// Finds the bars of one stretch without abrupt tempo changes and appends its sections.
/// Without a `tempo`, the tracked beats `raw` are used as they are. `usual` is the metre of the
/// whole recording, if known.
#[allow(clippy::too_many_arguments)]
fn analyze_part(signal: &Signal, raw: &[f64], tempo: Option<Grid>, begin: f64, end: f64, hints: Hints, usual: Option<usize>, out: &mut Analysis) {
    let mut steady = tempo.is_some();
    let (mut period, phase) = tempo.unwrap_or_else(|| (fit_constant(raw, &vec![1.0; raw.len()]).0, 0.0));
    let mut grid: Vec<f64> = if steady {
        // A regular grid also covers passages where the tracker had nothing to follow.
        regular(period, phase, begin, end)
    } else {
        smooth(raw)
    };
    if steady
        && !hints.constant
        && let Some(bent) = bend(signal, &grid, period)
    {
        (grid, steady) = (bent, false);
    }
    let mut accents = Accents::new(signal, &grid);
    let whole = accents.best_bar(0, grid.len(), hints.bar, usual);
    // Fast odd metres are easily tracked at half speed. If bars of the same odd length also
    // fit at double speed, that is the real tempo: a true slow 3/4 would show bars of six.
    // Bars of five or seven do not come about by chance, so they need no clear lead.
    let sure = |bar: &Bar| bar.clear || bar.beats > 4;
    if hints.bpm.is_none() && sure(&whole) && whole.beats % 2 == 1 && 120.0 / period <= MAX_BPM as f64 {
        let fine = halve_gaps(&grid);
        let fast = Accents::new(signal, &fine);
        let bar = fast.best_bar(0, fine.len(), hints.bar, usual);
        if sure(&bar) && bar.beats == whole.beats {
            (grid, accents, period) = (fine, fast, period / 2.0);
        }
    }

    // A new metre must also show in the notes between the beats, where syncopation cannot pose as one.
    let confirm = |(from, to): (usize, usize), old: usize, new: usize| {
        let fine = Accents::new(signal, &halve_gaps(&grid[from..to]));
        let count = 2 * (to - from) - 1;
        let repeats = |bar: usize| {
            let lags = (1..=3).map(|k| 2 * k * bar).filter(|&lag| lag * 2 <= count);
            lags.map(|lag| fine.repeats(0, count, lag)).fold(f32::MAX, f32::min)
        };
        repeats(new) > repeats(old)
    };
    let mut bars = accents.split_by_bar(hints, usual, confirm);
    if steady && begin == 0.0 && bars.len() == 1 && starts_on_beat(signal, period, phase % period, bars[0].0.beats) {
        // The grid may begin just before zero, in which case its first beat is still this one.
        bars[0].1 = 0;
        bars[0].0.lead = f32::INFINITY;
    }
    for (n, (bar, first)) in bars.into_iter().enumerate() {
        let mut start = grid.get(first).copied().unwrap_or(begin);
        let mut pickup = 0;
        if out.sections.is_empty() {
            if start < 0.0 {
                start += bar.beats as f64 * period;
            }
        } else if n == 0 {
            // The new beat counts from the cut on, wherever the bar starts.
            start = grid[0];
            pickup = accents.pickup(&bar);
        }
        if out.sections.last().is_some_and(|s| start <= s.start) {
            continue;
        }
        out.sections.push(Section { start, pickup, bpm: 60.0 / period, bar: bar.beats, steady, clear: bar.clear, lead: bar.lead, other_bpm: None });
    }
    if !steady {
        out.beats.extend(grid);
    }
}

/// Beats of a constant tempo within a time range.
fn regular(period: f64, phase: f64, begin: f64, end: f64) -> Vec<f64> {
    let first = ((begin - phase) / period - 0.3).ceil() as i64;
    (first..)
        .map(|i| phase + i as f64 * period)
        .take_while(|t| *t < end - 0.3 * period)
        .collect()
}

/// Follows musicians who sway around a constant tempo: shifts each beat of a regular grid to
/// where the onsets are, by a gradually changing amount, so that the count is never lost.
/// None if the grid is accurate enough as it is.
fn bend(signal: &Signal, beats: &[f64], period: f64) -> Option<Vec<f64>> {
    const STEP: f64 = 0.005;
    /// Largest shift, as part of a beat, and cost of changing it by one step from beat to beat.
    const RANGE: f64 = 0.2;
    const CHANGE: f32 = 1.0;
    /// Typical deviation in seconds that is worth following.
    const AUDIBLE: f64 = 0.010;
    if beats.len() < 16 {
        return None;
    }
    let reach = (RANGE * period / STEP) as usize;
    let count = 2 * reach + 1;
    let shift = |k: usize| (k as f64 - reach as f64) * STEP;
    let mut score = vec![0.0f32; count];
    let mut back: Vec<Vec<usize>> = Vec::with_capacity(beats.len());
    for &t in beats {
        let (next, from) = (0..count)
            .map(|k| {
                let (best, origin) = (k.saturating_sub(1)..=(k + 1).min(count - 1))
                    .map(|j| (score[j] - CHANGE * j.abs_diff(k) as f32, j))
                    .max_by(|a, b| a.0.total_cmp(&b.0))
                    .unwrap();
                // Two reaches make the middle of an onset count for more than its edges.
                let hit = |reach: f64| onset_at(signal, t + shift(k), reach).min(4.0);
                (best + (hit(0.004) + hit(0.012)) / 2.0, origin)
            })
            .unzip();
        score = next;
        back.push(from);
    }
    let mut k = (0..count).max_by(|&a, &b| score[a].total_cmp(&score[b])).unwrap();
    let mut shifts = vec![0.0; beats.len()];
    for i in (0..beats.len()).rev() {
        shifts[i] = shift(k);
        k = back[i][k];
    }
    let shifts = smooth(&shifts);
    let n = shifts.len() as f64;
    let mean = shifts.iter().sum::<f64>() / n;
    let deviation = (shifts.iter().map(|s| (s - mean).powi(2)).sum::<f64>() / n).sqrt();
    (deviation > AUDIBLE).then(|| beats.iter().zip(shifts).map(|(t, s)| t + s).collect())
}

/// Strongest onset within `reach` seconds of a time.
fn onset_at(signal: &Signal, time: f64, reach: f64) -> f32 {
    peak_near(signal, &signal.env, time, reach)
}

fn peak_near(signal: &Signal, env: &[f32], time: f64, reach: f64) -> f32 {
    let frame = |t: f64| ((t - ONSET_DELAY).max(0.0) * signal.frame_rate as f64).round() as usize;
    let end = (frame(time + reach) + 1).min(env.len());
    env[frame(time - reach).min(end)..end].iter().fold(0.0, |m, &v| m.max(v))
}

/// The constant tempo that hits most of the onsets the tracked beats hit, and its share of them.
fn fit_grid(signal: &Signal, raw: &[f64], weights: &[f64], parts: &[(usize, usize)]) -> Option<(Grid, f32)> {
    let (first, last) = (raw[0], raw[raw.len() - 1]);
    let hits = |beats: &mut dyn Iterator<Item = f64>| -> f32 {
        // Capped, so that a few loud hits do not decide alone.
        beats.map(|t| onset_at(signal, t, 0.015).min(4.0)).sum()
    };
    // In swing, the beats may have been moved off the loudest accents, which any grid can hit.
    let tracked = hits(&mut raw.iter().copied()).max(hits(&mut between(raw).into_iter()));
    let half = raw.len() / 2;
    // The tracker may have slipped, so its halves and parts are candidates as well.
    let mut best = (0.0f32, 0.0, 0.0);
    for (a, b) in [(0, raw.len()), (0, half), (half, raw.len())].into_iter().chain(parts.iter().copied()) {
        if b - a < 8 {
            continue;
        }
        let guess = fit_constant(&raw[a..b], &weights[a..b]).0;
        for candidate in [guess, 60.0 / (60.0 / guess).round()] {
            let step = 0.01 / ((last - first) / candidate);
            for i in -12..=12 {
                let period = candidate + i as f64 * step;
                for k in 0..(period / 0.01) as usize {
                    let phase = k as f64 * 0.01;
                    let score = hits(&mut regular(period, phase, first, last + period).into_iter());
                    if score > best.0 {
                        best = (score, period, phase);
                    }
                }
            }
        }
    }
    let (score, period, phase) = best;
    if score <= 0.0 {
        return None;
    }
    let share = score / tracked;
    // Refine with the tracked beats that agree with the grid.
    let near = |t: f64| ((t - phase) / period - ((t - phase) / period).round()).abs() * period < 0.04;
    let (beats, strengths): (Vec<f64>, Vec<f64>) =
        raw.iter().zip(weights).filter(|(t, _)| near(**t)).map(|(t, w)| (*t, *w)).unzip();
    if beats.len() * 2 < raw.len() {
        return Some(((period, phase), share));
    }
    let drift = |p: f64| (p - period).abs() * (last - first) / period;
    let (fine, fine_phase, _) = fit_constant(&beats, &strengths);
    Some((if drift(fine) < 0.05 { (fine, fine_phase) } else { (period, phase) }, share))
}

/// The one tempo behind parts that seem to have different ones, if there is one. Syncopated
/// music, above all in odd metres, has accents at several regular distances that are not beats.
fn shared_grid(signal: &Signal, parts: &[(f64, f64, Grid)]) -> Option<Grid> {
    /// Share of the onsets hit by a part's own beats which the shared ones must hit there.
    /// Where the tempo really changes, the share is mostly below a half.
    const SHARE: f32 = 0.7;
    let hits = |g: Grid, begin: f64, end: f64| {
        let beats = regular(g.0, g.1, begin, end);
        beats.iter().map(|&t| onset_at(signal, t, 0.015).min(4.0)).sum::<f32>() / beats.len().max(1) as f32
    };
    let (begin, end) = (parts[0].0, parts[parts.len() - 1].1);
    // Notes between the beats must fit, too: at halves and quarters, or at thirds.
    let notes = |g: Grid| [3.0, 4.0].map(|n| hits((g.0 / n, g.1 % (g.0 / n)), begin, end)).into_iter().fold(0.0, f32::max);
    let shared: Vec<(Grid, f32)> = parts
        .iter()
        .map(|p| p.2)
        .filter(|&g| parts.iter().all(|&(a, b, own)| hits(g, a, b) >= SHARE * hits(own, a, b)))
        .map(|g| (g, notes(g)))
        .collect();
    let most = shared.iter().fold(0.0f32, |m, s| m.max(s.1));
    // Of those, the one whose beats fill whole bars.
    let fitting = shared.into_iter().filter(|s| s.1 > 0.8 * most).map(|(g, _)| (best_fit(signal, g, begin, end), g));
    fitting.max_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, g)| g)
}

/// Whether the differences between parts are tracking slips rather than real tempo changes.
fn one_tempo(((period, _), share): (Grid, f32), raw: &[f64], weights: &[f64], parts: &[(usize, usize)]) -> bool {
    share >= SAME_TEMPO && parts.iter().all(|&(a, b)| b - a < 12 || (fit_constant(&raw[a..b], &weights[a..b]).0 / period - 1.0).abs() < 0.03)
}

/// Whether these beats are the backbeat of swing. There, the bass often plays on the beat and
/// the backbeat alike, but the loud, higher accents belong to the latter. Limited to swung
/// notes, as in straight music the loudest accents are usually on the beat.
fn on_backbeat(signal: &Signal, beats: &[f64]) -> bool {
    const ENOUGH: usize = 24;
    if beats.len() < ENOUGH {
        return false;
    }
    let period = (beats[beats.len() - 1] - beats[0]) / (beats.len() - 1) as f64;
    // Half beats must be the quarter notes of swing, which is rarely slower or faster than this.
    if !(70.0..=140.0).contains(&(60.0 / period)) {
        return false;
    }
    // Average onset at a place within the beat.
    let mean = |env: &[f32], place: f64| {
        let level = |w: &[f64]| peak_near(signal, env, w[0] + place * (w[1] - w[0]), 0.03 * period).min(4.0);
        beats.windows(2).map(level).sum::<f32>() / (beats.len() - 1) as f32
    };
    let upper = |place: f64| mean(&signal.upper, place);
    let swung = upper(1.0 / 3.0) + upper(5.0 / 6.0) > 1.4 * (upper(0.25) + upper(0.75));
    let even_bass = mean(&signal.bass, 0.5) > 0.7 * mean(&signal.bass, 0.0);
    swung && even_bass && upper(0.0) > 1.3 * upper(0.5)
}

/// Beats halfway between the given ones, starting before the first.
fn between(beats: &[f64]) -> Vec<f64> {
    let first = beats[0] - (beats[1] - beats[0]) / 2.0;
    [first].into_iter().chain(beats.windows(2).map(|w| (w[0] + w[1]) / 2.0)).collect()
}

/// Prefers a whole number of BPM if the onsets support it equally well.
fn round_tempo(signal: &Signal, period: f64, phase: f64, first: f64, last: f64) -> Grid {
    let whole = 60.0 / (60.0 / period).round();
    let drift = (last - first) / period * (whole - period).abs();
    if drift > 0.06 {
        return (period, phase);
    }
    let middle = phase + (((first + last) / 2.0 - phase) / period).round() * period;
    let rounded = (whole, middle.rem_euclid(whole));
    let hits = |g: Grid| regular(g.0, g.1, first, last).iter().map(|&t| onset_at(signal, t, 0.012).min(4.0)).sum::<f32>();
    if drift < 0.024 || hits(rounded) >= 0.97 * hits((period, phase)) { rounded } else { (period, phase) }
}

/// Whether the recording is cut to the music, like an exported loop: it starts on a beat and
/// lasts a whole number of groups of `beats` beats.
fn starts_on_beat(signal: &Signal, period: f64, phase: f64, beats: usize) -> bool {
    let groups = signal.mono.len() as f64 / signal.rate as f64 / (period * beats as f64);
    let from_start = phase.min(period - phase);
    from_start < 0.03 && (groups - groups.round()).abs() * period * (beats as f64) < 0.01
}

/// Dotted rhythms can pass for the beat: a note every three sixteenths pulses at 4/3 of the
/// tempo. When the notes between beats form threes, tells how much more the music repeats in
/// fours; above zero, the slower tempo is the better reading.
fn dotted(signal: &Signal, (period, phase): Grid, begin: f64, end: f64) -> Option<f32> {
    let unit = period / 3.0;
    let beats = regular(period, phase, begin, end);
    if 60.0 / (4.0 * unit) < MIN_BPM as f64 || beats.len() < 20 {
        return None;
    }
    let between = |part: f64| {
        beats.iter().map(|t| onset_at(signal, t + part * period, 0.035 * period)).sum::<f32>() / beats.len() as f32
    };
    let threes = between(1.0 / 3.0).min(between(2.0 / 3.0));
    let fours = between(0.25).max(between(0.5)).max(between(0.75));
    if threes < 1.3 * fours {
        return None;
    }
    let units = regular(unit, phase % unit, begin, end);
    let pattern = Accents::new(signal, &units);
    let repeats = |lag: usize| pattern.repeats(0, units.len(), lag);
    Some(repeats(16) + repeats(32) - repeats(12) - repeats(24) - 0.1)
}

fn regroup(signal: &Signal, period: f64, phase: f64, begin: f64, end: f64) -> Grid {
    if dotted(signal, (period, phase), begin, end).is_none_or(|d| d < 0.0) {
        return (period, phase);
    }
    undot(signal, period, phase, begin, end)
}

/// The beat behind a pulse of dotted notes, each three quarters as long.
fn undot(signal: &Signal, period: f64, phase: f64, begin: f64, end: f64) -> Grid {
    let unit = period / 3.0;
    let slower = 4.0 * unit;
    let phases: Vec<f64> = (0..4).map(|k| (phase % unit + k as f64 * unit).rem_euclid(slower)).collect();
    if let Some(&start) = phases.iter().find(|&&p| starts_on_beat(signal, slower, p, 1)) {
        return (slower, start);
    }
    // Otherwise take the position with the strongest beats.
    let strength = |p: f64| {
        let onsets = Accents::new(signal, &regular(slower, p, begin, end)).onsets;
        onsets.iter().sum::<f32>() / onsets.len() as f32
    };
    let best = phases.into_iter().map(|p| (strength(p), p)).max_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
    (slower, best.1)
}

/// Turns a grid into the related one closest to the period the listener counts.
fn recount(signal: &Signal, (period, phase): Grid, wanted: f64, begin: f64, end: f64) -> Grid {
    // (notes per old beat, notes per new beat)
    let ratio = |&(old, new): &(usize, usize)| new as f64 / old as f64;
    let (old, new) = [(1, 1), (1, 2), (2, 1), (3, 4), (4, 3), (2, 3), (3, 2)]
        .into_iter()
        .min_by(|a, b| {
            let off = |r| (ratio(r) * period / wanted).ln().abs();
            off(a).total_cmp(&off(b))
        })
        .unwrap();
    if (old, new) == (3, 4) {
        return undot(signal, period, phase, begin, end);
    }
    let unit = period / old as f64;
    let counted = unit * new as f64;
    if new == 1 {
        return (counted, phase % counted);
    }
    let first = phase % unit;
    let place = |k: usize| (first + k as f64 * unit) % counted;
    if let Some(start) = (0..new).map(place).find(|&p| starts_on_beat(signal, counted, p, 1)) {
        return (counted, start);
    }
    let units = regular(unit, first, begin, end);
    let accents = Accents::new(signal, &units);
    let best = (0..new)
        .max_by(|&a, &b| accents.contrast(0, units.len(), new, a).total_cmp(&accents.contrast(0, units.len(), new, b)))
        .unwrap();
    (counted, units[best].rem_euclid(counted))
}

/// The grid that hits the most onsets at the given period, or at a similar one if that hits
/// about as many as the grid `tracked`, and thus is a real pulse of this music.
fn grid_near(signal: &Signal, wanted: f64, tracked: Grid, begin: f64, end: f64) -> Grid {
    let step = 0.015 * wanted / (end - begin);
    let reach = (TOLD * wanted / step) as i64;
    let hits = |(period, phase): Grid| {
        let beats = regular(period, phase, begin, end);
        beats.iter().map(|&t| onset_at(signal, t, 0.01).min(4.0)).sum::<f32>() / beats.len().max(1) as f32
    };
    let best_at = |period: f64| {
        let phases = (0..(period / 0.01) as usize).map(|k| begin + k as f64 * 0.01);
        phases.map(|p| (hits((period, p)), (period, p))).max_by(|a, b| a.0.total_cmp(&b.0)).unwrap()
    };
    let found = (-reach..=reach).map(|i| best_at(wanted + i as f64 * step)).max_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
    if found.0 < SAME_TEMPO * hits(tracked) {
        return best_at(wanted).1;
    }
    round_tempo(signal, found.1.0, found.1.1, begin, end)
}

/// How well the beats of a grid fill bars of any length.
fn best_fit(signal: &Signal, (period, phase): Grid, begin: f64, end: f64) -> f32 {
    let beats = regular(period, phase, begin, end);
    Accents::new(signal, &beats).fits(0, beats.len()).into_iter().map(|f| f.1).fold(f32::MIN, f32::max)
}

/// Where the notes between the beats are as loud as those on them, as in running sixteenths,
/// onsets do not tell which of them are the beats. The chords and the bass do: only the right
/// beats fill bars that begin with a change. With `any_tempo`, half the tempo is considered, too.
fn realign(signal: &Signal, (period, phase): Grid, begin: f64, end: f64, any_tempo: bool) -> Grid {
    /// Loudness of notes, compared to the beats, from which on they could be beats themselves.
    const EVEN: f32 = 0.6;
    /// How much better another reading must fit.
    const BETTER: f32 = 0.4;
    /// The same for merely counting the same beats half as fast, on top.
    const SLOWER: f32 = 0.3;
    const ANCHORED: f32 = 0.5;
    /// Above this many BPM, the beat may really be half as fast.
    const FAST: f64 = 125.0;
    const ENOUGH: usize = 32;
    let beats = regular(period, phase, begin, end);
    if beats.len() < ENOUGH {
        return (period, phase);
    }
    let level = |place: f64| {
        beats.iter().map(|t| onset_at(signal, t + place * period, 0.035 * period).min(4.0)).sum::<f32>() / beats.len() as f32
    };
    let loudest = |places: &[f64]| places.iter().map(|&p| level(p)).fold(0.0, f32::max);
    let own = level(0.0);
    // Swing has a backbeat to go by, which is dealt with elsewhere.
    let swung = loudest(&[1.0 / 6.0, 1.0 / 3.0, 2.0 / 3.0, 5.0 / 6.0]);
    if swung > 0.3 * own && swung > 1.4 * loudest(&[0.25, 0.75]) {
        return (period, phase);
    }
    let places: Vec<f64> = [0.25, 0.5, 0.75].into_iter().filter(|&p| level(p) >= EVEN * own).collect();
    if places.is_empty() {
        return (period, phase);
    }
    let mut candidates: Vec<Grid> = [0.0].into_iter().chain(places).map(|p| (period, phase + p * period)).collect();
    if any_tempo && 60.0 / period > FAST && beats.len() >= 2 * ENOUGH {
        let slow: Vec<Grid> = candidates.iter().flat_map(|g| [g.1, g.1 + period].map(|p| (2.0 * period, p))).collect();
        candidates.extend(slow);
    }
    let score = |&(step, start): &Grid| {
        let beats = regular(step, start, begin, end);
        // Chords take a while to recognise, so they hardly tell a note from the next. Attacks do.
        let accents = Accents::weighted(signal, &beats, [0.6, 1.0, 0.4]);
        let fit = accents.fits(0, beats.len()).into_iter().map(|f| f.1).fold(f32::MIN, f32::max);
        // A recording cut to the music tells where its beats are, if not by pure chance.
        let anchored = begin == 0.0 && starts_on_beat(signal, step, start.rem_euclid(step), 1);
        // Other beats need a good reason, and dropping every other one of the same beats a better one.
        let kept = ((start - phase) / period).fract().abs() < 0.01;
        let bonus = if step == period && kept { BETTER } else if kept { -SLOWER } else { 0.0 };
        fit + bonus + if anchored { ANCHORED } else { 0.0 }
    };
    let (_, (step, start)) = candidates.iter().map(|g| (score(g), *g)).max_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
    (step, start.rem_euclid(step))
}

/// Another tempo at which listeners might count this music, if the choice was a close one.
fn other_tempo(signal: &Signal, raw: &[f64], (period, phase): Grid, bar: usize, end: f64) -> Option<f64> {
    /// Differences in repetition that do not settle the matter.
    const CLOSE: f32 = 0.3;
    let bpm = 60.0 / period;
    let phase = phase % period;
    if bar > 4 && bar % 2 == 1 {
        // Seven quarters or seven eighths: a matter of taste. Their dotted notes are just accents.
        return Some(if bpm > 125.0 { bpm / 2.0 } else { bpm * 2.0 }).filter(|b| *b <= MAX_BPM as f64);
    }
    let mut gaps: Vec<f64> = raw.windows(2).map(|w| w[1] - w[0]).collect();
    gaps.sort_by(f64::total_cmp);
    let pulse = gaps[gaps.len() / 2];
    if (pulse / (0.75 * period) - 1.0).abs() < 0.05 {
        // The pulse was taken for a dotted rhythm.
        let pulse = 0.75 * period;
        let lead = (0..4)
            .filter_map(|k| dotted(signal, (pulse, (phase + k as f64 * period / 4.0) % pulse), 0.0, end))
            .max_by(f32::total_cmp);
        return lead.is_none_or(|d| d < CLOSE).then_some(bpm / 0.75);
    }
    if dotted(signal, (period, phase), 0.0, end).is_some_and(|d| d > -CLOSE) {
        return Some(bpm * 0.75);
    }
    let strength = |step: f64, offset: f64| {
        let beats = regular(step, (phase + offset) % step, 0.0, end);
        beats.iter().map(|&t| onset_at(signal, t, 0.035 * period)).sum::<f32>() / beats.len().max(1) as f32
    };
    if bpm > 125.0 && bar % 2 == 0 {
        // Counting half as fast is natural if every other beat is weak.
        let (even, odd) = (strength(2.0 * period, 0.0), strength(2.0 * period, period));
        // So it is if bars become much more distinct that way.
        let fit = |step: f64, offset: f64| best_fit(signal, (step, (phase + offset) % step), 0.0, end);
        let distinct = || fit(2.0 * period, 0.0).max(fit(2.0 * period, period)) > fit(period, 0.0) + CLOSE;
        return (even.min(odd) < 0.6 * even.max(odd) || distinct()).then_some(bpm / 2.0);
    }
    (bpm < 80.0 && strength(period, period / 2.0) > 0.3 * strength(period, 0.0)).then_some(bpm * 2.0)
}

/// Splits beats into index ranges at abrupt changes of tempo or phase. Gradual changes stay together.
fn split_by_tempo(beats: &[f64], weights: &[f64]) -> Vec<(usize, usize)> {
    const SHORTEST: usize = 8;
    /// Timing error (seconds) considered normal, and the evidence needed for one more piece.
    const JITTER: f64 = 0.012;
    const PIECE_COST: f64 = 40.0;
    let n = beats.len();
    if n < 2 * SHORTEST || fit_constant(beats, weights).2 < 0.012 {
        return vec![(0, n)];
    }
    // Running sums give each straight-line fit of time against beat number in constant time.
    let mut sums = vec![[0.0f64; 5]; n + 1];
    for (i, &t) in beats.iter().enumerate() {
        let x = i as f64;
        let add = [x, t, x * x, x * t, t * t];
        sums[i + 1] = std::array::from_fn(|k| sums[i][k] + add[k]);
    }
    // (squared error, period, time at beat number 0)
    let line = |a: usize, b: usize| -> (f64, f64, f64) {
        let m = (b - a) as f64;
        let [x, t, xx, xt, tt]: [f64; 5] = std::array::from_fn(|k| sums[b][k] - sums[a][k]);
        let (vx, vxt, vt) = (xx - x * x / m, xt - x * t / m, tt - t * t / m);
        let slope = vxt / vx;
        ((vt - slope * vxt).max(0.0), slope, (t - slope * x) / m)
    };
    let mut best = vec![(f64::MAX, 0usize); n + 1];
    best[0].0 = 0.0;
    for b in SHORTEST..=n {
        for a in (0..=b - SHORTEST).filter(|&a| a == 0 || a >= SHORTEST) {
            if best[a].0 < f64::MAX {
                let cost = best[a].0 + line(a, b).0 / (JITTER * JITTER) + PIECE_COST;
                if cost < best[b].0 {
                    best[b] = (cost, a);
                }
            }
        }
    }
    let mut cuts = vec![n];
    while cuts[cuts.len() - 1] > 0 {
        cuts.push(best[cuts[cuts.len() - 1]].1);
    }
    cuts.reverse();

    // Within a performance that wanders anyway, a moderate change is part of the wandering.
    let wanders = |a: usize, b: usize| line(a, b).0 / (b - a) as f64 > JITTER * JITTER;
    let mut parts = vec![(0, cuts[1])];
    for w in cuts.windows(3) {
        let (left, right) = (line(w[0], w[1]), line(w[1], w[2]));
        let ratio = (right.1 / left.1).ln().abs();
        let at = w[1] as f64 - 0.5;
        let jump = ((right.2 + right.1 * at) - (left.2 + left.1 * at)).abs();
        let start = parts[parts.len() - 1].0;
        let limit = if wanders(start, w[1]) { 0.09 } else { 0.05 };
        if ratio > limit || jump > 0.2 * left.1 {
            parts.push((w[1], w[2]));
        } else {
            parts.last_mut().unwrap().1 = w[2];
        }
    }
    parts
}

/// Beats of the part `beats[from..to]`, continued in both directions over the whole recording.
/// Also returns the beat period.
fn extended(beats: &[f64], weights: &[f64], (from, to): (usize, usize), duration: f64) -> (Vec<f64>, f64) {
    /// Beats that determine the tempo at either end if it varies.
    const NEAR: usize = 12;
    let part = &beats[from..to];
    let (period, phase, error) = fit_constant(part, &weights[from..to]);
    if error < 0.02 {
        return (regular(period, phase, 0.0, duration), period);
    }
    let near = NEAR.min(part.len());
    let head = fit_constant(&part[..near], &weights[from..from + near]);
    let tail = fit_constant(&part[part.len() - near..], &weights[to - near..to]);
    let mut out = regular(head.0, head.1, 0.0, part[0] - 0.2 * head.0);
    out.extend(smooth(part));
    out.extend(regular(tail.0, tail.1, part[part.len() - 1] + 0.7 * tail.0, duration));
    (out, period)
}

/// Lets the beats of all parts compete for the whole recording, so that each cut ends up where
/// one beat really stops and the next one starts, and parts explained by a neighbour vanish.
/// Returns beats and parts anew.
fn place_cuts(signal: &Signal, beats: &[f64], weights: &[f64], parts: &[(usize, usize)], duration: f64) -> (Vec<f64>, Vec<(usize, usize)>) {
    /// Cost of a cut, and how much of it is waived where the sound changes abruptly.
    const CUT: f32 = 8.0;
    const WAIVED: f32 = 5.0;
    const LATE: f64 = 0.08;
    /// Seconds around its own part within which a beat may win time from others.
    const NEIGHBOURHOOD: f64 = 8.0;
    /// A beat this close to the next one, in periods, is dropped in favour of it.
    const CROWDED: f64 = 0.4;
    // Passages without a pulse yield random beats, which must not displace real ones.
    let strength = |&(a, b): &(usize, usize)| beats[a..b].iter().map(|&t| onset_at(signal, t, 0.01).min(4.0)).sum::<f32>() / (b - a) as f32;
    let strongest = parts.iter().map(strength).fold(0.0, f32::max);
    let parts: Vec<(usize, usize)> = parts.iter().copied().filter(|p| strength(p) >= 0.5 * strongest).collect();
    let candidates: Vec<(Vec<f64>, f64)> = parts.iter().map(|&p| extended(beats, weights, p, duration)).collect();
    let mean = candidates.iter().map(|c| c.1).sum::<f64>() / candidates.len() as f64;
    // The closer to the beat, the better. Loud onsets count for more, within limits.
    let level = |v: f32| v.min(3.0 + (v - 3.0).max(0.0) * 0.2).min(6.0);
    let hit = |t: f64| [0.01, 0.02, 0.03].iter().map(|&d| level(onset_at(signal, t, d))).sum::<f32>() / 3.0;
    let frame = |t: f64| (((t - 0.02).max(0.0) * signal.frame_rate as f64) as usize).min(signal.novelty.len() - 1);
    // Cost of cutting between two beats.
    let cost = |from: f64, to: f64| {
        // The change itself may be measured slightly late, but belongs to the beat it starts with.
        let novelty = signal.novelty[frame(from + LATE)..=frame(to + LATE)].iter().fold(0.0f32, |m, &v| m.max(v));
        CUT - (novelty - 1.0).clamp(0.0, WAIVED)
    };
    let probes = (duration / 0.05) as usize;
    let average = (0..probes).map(|i| hit(i as f64 * 0.05)).sum::<f32>() / probes as f32;
    let mut events: Vec<(f64, usize, usize)> =
        candidates.iter().enumerate().flat_map(|(c, (times, _))| times.iter().enumerate().map(move |(i, &t)| (t, c, i))).collect();
    events.sort_by(|a, b| a.0.total_cmp(&b.0));
    // For each candidate, scores up to and including each of its beats, and the beat before a cut.
    let mut scores: Vec<Vec<f32>> = candidates.iter().map(|c| Vec::with_capacity(c.0.len())).collect();
    let mut origins: Vec<Vec<Option<(usize, usize)>>> = scores.iter().map(|_| Vec::new()).collect();
    for (t, c, i) in events {
        let period = candidates[c].1;
        let (first, end) = parts[c];
        let near = t > beats[first] - NEIGHBOURHOOD && t < beats[end - 1] + NEIGHBOURHOOD;
        // A beat counts for the time since the one before, so that neither fast nor slow wins by itself.
        let strength = if near { hit(t) } else { 0.0 };
        // `gap` is the time since the beat before, and `due` when one was expected at the latest.
        let gain = |gap: f64, due: f64| (strength * gap.min(due) as f32 - average * gap as f32) / mean as f32;
        let mut best = (if i > 0 { scores[c][i - 1] } else { 0.0 } + gain(period, period), None);
        for (d, (times, other)) in candidates.iter().enumerate() {
            if d == c {
                continue;
            }
            let Some(last) = (0..scores[d].len()).rev().find(|&j| times[j] <= t - CROWDED * other) else { continue };
            let score = scores[d][last] - cost(times[last], t) + gain(t - times[last], *other);
            if score > best.0 {
                best = (score, Some((d, last)));
            }
        }
        scores[c].push(best.0);
        origins[c].push(best.1);
    }
    let last = |c: usize| *scores[c].last().unwrap_or(&f32::MIN);
    let mut c = (0..candidates.len()).max_by(|&a, &b| last(a).total_cmp(&last(b))).unwrap();
    let mut i = scores[c].len() - 1;
    // Pieces as (candidate, first beat, last beat), back to front.
    let mut pieces = vec![(c, i, i)];
    loop {
        match origins[c][i] {
            Some(origin) => {
                (c, i) = origin;
                pieces.push((c, i, i));
            }
            None if i == 0 => break,
            None => i -= 1,
        }
        pieces.last_mut().unwrap().1 = i;
    }
    pieces.reverse();
    let mut out: Vec<f64> = Vec::new();
    let mut starts = vec![0];
    for (n, &(c, mut first, last)) in pieces.iter().enumerate() {
        let times = &candidates[c].0;
        if n > 0 {
            // Hardly audible beats say little about where a part starts; wait for real ones.
            let hits: Vec<f32> = times[first..=last].iter().map(|&t| hit(t)).collect();
            let audible = 0.35 * hits.iter().sum::<f32>() / hits.len() as f32;
            let (mut sum, mut lowest, mut skip) = (0.0, 0.0, 0);
            for (i, h) in hits.iter().enumerate().take(hits.len() - 1) {
                sum += h - audible;
                if sum < lowest {
                    (lowest, skip) = (sum, i + 1);
                }
            }
            first += skip;
            let (before, period) = &candidates[pieces[n - 1].0];
            let end = out[out.len() - 1] + 0.5 * period;
            out.extend(before.iter().filter(|&&t| t > end && t <= times[first] - CROWDED * period));
            starts.push(out.len());
        }
        out.extend(&times[first..=last]);
    }
    starts.push(out.len());
    let parts = starts.windows(2).map(|w| (w[0], w[1])).collect();
    (out, parts)
}

/// Adds a beat halfway between each pair.
fn halve_gaps(beats: &[f64]) -> Vec<f64> {
    let mut out: Vec<f64> = beats.windows(2).flat_map(|w| [w[0], (w[0] + w[1]) / 2.0]).collect();
    out.extend(beats.last());
    out
}

#[derive(Debug, Clone, Copy)]
struct Bar {
    beats: usize,
    /// Index of the first beat that starts a bar.
    first: usize,
    clear: bool,
    /// See `Section::lead`.
    lead: f32,
}

/// Per-beat evidence for where bars start.
struct Accents {
    /// Weight and standardised values of each feature.
    features: [(f32, Vec<f32>); 3],
    /// Their weighted mean.
    mix: Vec<f32>,
    /// Onset strength at each beat.
    onsets: Vec<f32>,
}

impl Accents {
    fn new(signal: &Signal, beats: &[f64]) -> Self {
        // Loudness counts for less: the off-beats 2 and 4 are often the loudest.
        Self::weighted(signal, beats, [1.0, 0.8, 0.3])
    }

    /// With weights for changes of chord, bass and loudness.
    fn weighted(signal: &Signal, beats: &[f64], weights: [f32; 3]) -> Self {
        let Signal { mono, rate, env, bass, frame_rate, .. } = signal;
        let reach = (0.04 * frame_rate) as usize;
        let peak = |e: &[f32], t: f64| {
            let centre = ((t - ONSET_DELAY).max(0.0) * *frame_rate as f64) as usize;
            let end = (centre + reach + 1).min(e.len());
            e[centre.saturating_sub(reach).min(end)..end].iter().fold(0.0f32, |m, &v| m.max(v))
        };
        let chroma: Vec<[f32; 12]> = beats.iter().map(|&t| chroma_at(mono, *rate, t)).collect();
        let harmony = (0..beats.len())
            .map(|i| if i == 0 { 0.0 } else { distance(&chroma[i - 1], &chroma[i]) })
            .collect();
        let onsets: Vec<f32> = beats.iter().map(|&t| peak(env, t)).collect();
        let features = [
            (weights[0], standardise(harmony)),
            (weights[1], standardise(beats.iter().map(|&t| peak(bass, t)).collect())),
            (weights[2], standardise(onsets.clone())),
        ];
        let total: f32 = features.iter().map(|f| f.0).sum();
        let mix = (0..beats.len())
            .map(|i| features.iter().map(|(w, f)| w * f[i]).sum::<f32>() / total)
            .collect();
        Accents { features, mix, onsets }
    }

    /// False for passages without audible beats, which say nothing about bars.
    fn has_pulse(&self, from: usize, to: usize) -> bool {
        let mean = self.onsets.iter().sum::<f32>() / self.onsets.len() as f32;
        let audible = self.onsets[from..to].iter().filter(|&&o| o > 0.25 * mean).count();
        audible * 10 > (to - from) * 6
    }

    /// How alike beats `lag` apart are.
    fn repeats(&self, from: usize, to: usize, lag: usize) -> f32 {
        let n = to - from - lag;
        let total: f32 = self.features.iter().map(|f| f.0).sum();
        self.features
            .iter()
            .map(|(w, f)| w * (from..from + n).map(|i| f[i] * f[i + lag]).sum::<f32>() / n as f32)
            .sum::<f32>()
            / total
    }

    /// How much bar starts stand out if bars of `length` beats start at `first`.
    fn contrast(&self, from: usize, to: usize, length: usize, first: usize) -> f32 {
        let (mut on, mut off, mut n) = (0.0, 0.0, 0);
        for i in from..to {
            if i % length == first % length {
                on += self.mix[i];
                n += 1;
            } else {
                off += self.mix[i];
            }
        }
        on / n as f32 - off / (to - from - n) as f32
    }

    /// Beats before the first bar of a part that follows a cut. Parts usually start with a bar,
    /// so anything else needs evidence.
    fn pickup(&self, bar: &Bar) -> usize {
        const EVIDENCE: f32 = 0.25;
        let contrast = |first: usize| self.contrast(0, self.mix.len(), bar.beats, first);
        let first = bar.first % bar.beats;
        if contrast(first) - contrast(0) < EVIDENCE { 0 } else { first }
    }

    /// How well bars of each usual length explain a range.
    fn fits(&self, from: usize, to: usize) -> Vec<(usize, f32)> {
        [3, 4, 5, 7].into_iter().filter(|m| m * 4 <= to - from).map(|m| (m, self.fit(from, to, m).0)).collect()
    }

    /// How well bars of `m` beats explain a range, their best first beat and its lead.
    fn fit(&self, from: usize, to: usize, m: usize) -> (f32, usize, f32) {
        // Unusual metres need clearer evidence.
        let penalty = match m { 3 => 0.05, 5 | 7 => 0.25, _ => 0.0 };
        let mut places: Vec<(f32, usize)> = (0..m).map(|p| (self.contrast(from, to, m, from + p), p)).collect();
        places.sort_by(|a, b| b.0.total_cmp(&a.0));
        let (contrast, first) = places[0];
        let lead = places.get(1).map_or(f32::INFINITY, |p| contrast - p.0);
        // Only the true bar length repeats after one, two and three bars alike.
        let pattern = (1..=3).map(|k| self.repeats(from, to, k * m)).fold(f32::MAX, f32::min);
        (contrast + pattern - penalty, from + first, lead)
    }

    /// The bar length and first beat that best explain accents and chord changes in a range.
    /// Without clear evidence over several bars, the `usual` length is assumed.
    fn best_bar(&self, from: usize, to: usize, known: Option<usize>, usual: Option<usize>) -> Bar {
        const ENOUGH_BARS: usize = 6;
        let count = to - from;
        let lengths = known.map_or(vec![4, 3, 5, 7], |m| vec![m]);
        let bar = |&m: &usize| {
            let (score, first, lead) = self.fit(from, to, m);
            (score, m, first, lead)
        };
        let mut fits: Vec<(f32, usize, usize, f32)> = lengths.iter().filter(|&m| m * 4 <= count).map(bar).collect();
        fits.sort_by(|a, b| b.0.total_cmp(&a.0));
        let [(score, beats, first, lead), ref rest @ ..] = fits[..] else {
            return Bar { beats: known.or(usual).unwrap_or(4), first: from, clear: known.is_some(), lead: 0.0 };
        };
        let runner_up = rest.first().map_or(0.0, |f| f.0);
        let clear = known.is_some() || score > 0.3 && score - runner_up > 0.2;
        if let (None, Some(usual)) = (known, usual)
            && beats != usual
            && !(clear && count >= ENOUGH_BARS * beats)
        {
            return Bar { clear: false, ..self.best_bar(from, to, Some(usual), None) };
        }
        Bar { beats, first, clear, lead }
    }

    /// Bar lengths and the beats where they take effect. `confirm` checks a change within a
    /// range of beats from one bar length to another.
    fn split_by_bar(&self, hints: Hints, usual: Option<usize>, confirm: impl Fn((usize, usize), usize, usize) -> bool) -> Vec<(Bar, usize)> {
        const LENGTHS: [usize; 4] = [3, 4, 5, 7];
        /// Evidence needed to abandon the running bar pattern.
        const CHANGE: f32 = 5.0;
        /// Added when that happens in the middle of a bar.
        const CUT_BAR: f32 = 1.5;
        const SHORTEST: usize = 12;
        let n = self.mix.len();
        let whole = self.best_bar(0, n, hints.bar, usual);
        if n < 2 * SHORTEST || hints.constant || hints.bar.is_some() {
            return vec![(whole, whole.first)];
        }
        // Viterbi over (bar length, place in bar). A bar start earns its accent, any other
        // place pays for one, so a wrong pattern averages zero.
        let states: Vec<(usize, usize)> = LENGTHS.iter().flat_map(|&m| (0..m).map(move |p| (m, p))).collect();
        let index = |m: usize, p: usize| states.iter().position(|&s| s == (m, p)).unwrap();
        let gain = |(m, p): (usize, usize), a: f32| if p == 0 { a } else { -a / (m - 1) as f32 };
        let mut score: Vec<f32> = states.iter().map(|&s| gain(s, self.mix[0])).collect();
        let mut back: Vec<Vec<usize>> = Vec::with_capacity(n);
        for i in 1..n {
            let leave = |j: usize| score[j] - CHANGE - if states[j].1 + 1 == states[j].0 { 0.0 } else { CUT_BAR };
            let top = (0..states.len()).max_by(|&a, &b| leave(a).total_cmp(&leave(b))).unwrap();
            let mut next = Vec::with_capacity(states.len());
            let mut from = Vec::with_capacity(states.len());
            for &(m, p) in &states {
                let stay = index(m, (p + m - 1) % m);
                let extra = if m > 4 { 1.5 } else { 0.0 };
                let jump = p == 0 && leave(top) - extra > score[stay];
                let (prior, origin) = if jump { (leave(top) - extra, top) } else { (score[stay], stay) };
                next.push(prior + gain((m, p), self.mix[i]));
                from.push(origin);
            }
            score = next;
            back.push(from);
        }
        let mut state = (0..states.len()).max_by(|&a, &b| score[a].total_cmp(&score[b])).unwrap();
        let mut cuts = vec![n];
        for i in (1..n).rev() {
            let origin = back[i - 1][state];
            let (m, p) = states[state];
            if origin != index(m, (p + m - 1) % m) {
                cuts.push(i);
            }
            state = origin;
        }
        cuts.push(0);
        cuts.reverse();

        // Keep only changes that hold up when each stretch is examined by itself.
        let mut out: Vec<(Bar, usize)> = Vec::new();
        for w in cuts.windows(2) {
            let bar = if w[1] - w[0] >= SHORTEST && self.has_pulse(w[0], w[1]) { self.best_bar(w[0], w[1], None, usual) } else { Bar { clear: false, ..whole } };
            match out.last() {
                None => {
                    let bar = if bar.clear { bar } else { whole };
                    out.push((bar, bar.first));
                }
                Some((last, at)) => {
                    // The same bar length starting on another beat is rare, and easily imagined.
                    let shifted = bar.beats == last.beats
                        && self.contrast(w[0], w[1], bar.beats, bar.first)
                            < self.contrast(w[0], w[1], bar.beats, *at) + 0.8;
                    if bar.clear && !shifted && (bar.beats == last.beats || confirm((w[0], w[1]), last.beats, bar.beats)) {
                        out.push((bar, bar.first));
                    }
                }
            }
        }
        // A lone stretch is judged on all of its beats.
        if out.len() == 1 { vec![(whole, whole.first)] } else { out }
    }
}

/// Strength of the twelve pitch classes during the beat starting at `t`.
fn chroma_at(x: &[f32], rate: f32, t: f64) -> [f32; 12] {
    const SIZE: usize = 4096;
    // Skip the attack, which is mostly noise.
    let start = ((t + 0.04) * rate as f64) as usize;
    let mut re = vec![0.0f32; SIZE];
    let mut im = vec![0.0f32; SIZE];
    for i in 0..SIZE {
        let w = 0.5 - 0.5 * (2.0 * PI * i as f32 / SIZE as f32).cos();
        re[i] = x.get(start + i).copied().unwrap_or(0.0) * w;
    }
    fft(&mut re, &mut im);
    let mut out = [0.0f32; 12];
    let bin = rate / SIZE as f32;
    for k in (100.0 / bin) as usize..(2000.0 / bin) as usize {
        let magnitude = re[k].hypot(im[k]);
        // Spectral peaks only, so drum noise does not blur the chord.
        if magnitude > re[k - 1].hypot(im[k - 1]) && magnitude >= re[k + 1].hypot(im[k + 1]) {
            let pitch = 12.0 * (k as f32 * bin / 440.0).log2();
            out[pitch.round().rem_euclid(12.0) as usize % 12] += magnitude;
        }
    }
    let norm = out.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 1e-3 {
        out.iter_mut().for_each(|v| *v /= norm);
    } else {
        out.fill(0.0);
    }
    out
}

/// 0 for the same chord (or silence), 1 for entirely different notes.
fn distance(a: &[f32; 12], b: &[f32; 12]) -> f32 {
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    if a.iter().all(|&v| v == 0.0) || b.iter().all(|&v| v == 0.0) { 0.0 } else { 1.0 - dot }
}

/// Zero mean and unit variance, with outliers limited.
fn standardise(mut v: Vec<f32>) -> Vec<f32> {
    let n = v.len() as f32;
    let mean = v.iter().sum::<f32>() / n;
    let sd = (v.iter().map(|x| (x - mean).powi(2)).sum::<f32>() / n).sqrt();
    v.iter_mut().for_each(|x| *x = if sd > 1e-6 { ((*x - mean) / sd).clamp(-3.0, 3.0) } else { 0.0 });
    v
}

/// Onset strength over all frequencies, below about 170 Hz, and above about 260 Hz; and see
/// `Signal::novelty`.
fn onset_envelopes(x: &[f32], frame_rate: f32) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>) {
    if x.len() < FFT_SIZE * 2 {
        return Default::default();
    }
    let window: Vec<f32> = (0..FFT_SIZE)
        .map(|i| 0.5 - 0.5 * (2.0 * PI * i as f32 / FFT_SIZE as f32).cos())
        .collect();
    // Logarithmically spaced band edges, at least one bin wide.
    let half = FFT_SIZE / 2;
    let mut edges = vec![1usize];
    for b in 1..=BANDS {
        let e = (half as f32).powf(b as f32 / BANDS as f32).round() as usize;
        edges.push(e.max(edges[b - 1] + 1).min(half));
    }

    let peak = x.iter().fold(0.0f32, |m, v| m.max(v.abs()));
    if peak < 1e-5 {
        return Default::default();
    }
    let count = (x.len() - FFT_SIZE) / HOP + 1;
    let mut history: Vec<[f32; BANDS]> = Vec::with_capacity(count);
    let mut flux = vec![0.0f32; count];
    let mut bass = vec![0.0f32; count];
    let mut upper = vec![0.0f32; count];
    let bass_bands = edges.iter().take_while(|&&e| e <= 8).count() - 1;
    let upper_bands = edges.iter().take_while(|&&e| e < 12).count();
    let (mut re, mut im) = (vec![0.0f32; FFT_SIZE], vec![0.0f32; FFT_SIZE]);
    for n in 0..count {
        for i in 0..FFT_SIZE {
            re[i] = x[n * HOP + i] * window[i] / peak;
            im[i] = 0.0;
        }
        fft(&mut re, &mut im);
        let mut bands = [0.0f32; BANDS];
        for b in 0..BANDS {
            let (lo, hi) = (edges[b], edges[b + 1]);
            if hi > lo {
                let e: f32 = (lo..hi).map(|k| re[k] * re[k] + im[k] * im[k]).sum();
                bands[b] = (1.0 + 10.0 * e.sqrt()).ln();
            }
        }
        if n >= 2 {
            let rise = |b: usize| (bands[b] - history[n - 2][b]).max(0.0);
            flux[n] = (0..BANDS).map(rise).sum();
            bass[n] = (0..bass_bands).map(rise).sum();
            upper[n] = (upper_bands..BANDS).map(rise).sum();
        }
        history.push(bands);
    }

    (normalise(&flux, frame_rate), normalise(&bass, frame_rate), normalise(&upper, frame_rate), changes(&history, frame_rate))
}

/// Difference between the average spectra just before and after each frame.
fn changes(bands: &[[f32; BANDS]], frame_rate: f32) -> Vec<f32> {
    let n = bands.len();
    let reach = frame_rate as usize;
    let mut sums = vec![[0.0f64; BANDS]; n + 1];
    for (i, frame) in bands.iter().enumerate() {
        sums[i + 1] = std::array::from_fn(|b| sums[i][b] + frame[b] as f64);
    }
    let mut out: Vec<f32> = (0..n)
        .map(|i| {
            if i < reach || i + reach > n {
                return 0.0;
            }
            let step = |b: usize| (sums[i + reach][b] - 2.0 * sums[i][b] + sums[i - reach][b]).abs();
            (0..BANDS).map(step).sum::<f64>() as f32
        })
        .collect();
    let mean = out.iter().sum::<f32>() / n as f32;
    if mean > 0.0 {
        out.iter_mut().for_each(|v| *v /= mean);
    }
    out
}

/// Removes the local average, so loud passages do not dominate, and scales to unit RMS.
fn normalise(flux: &[f32], frame_rate: f32) -> Vec<f32> {
    let count = flux.len();
    let radius = (frame_rate * 0.4) as usize;
    let mut prefix = vec![0.0f64; count + 1];
    for i in 0..count {
        prefix[i + 1] = prefix[i] + flux[i] as f64;
    }
    let mut env: Vec<f32> = (0..count)
        .map(|i| {
            let (a, b) = (i.saturating_sub(radius), (i + radius + 1).min(count));
            let mean = (prefix[b] - prefix[a]) / (b - a) as f64;
            (flux[i] - mean as f32).max(0.0)
        })
        .collect();
    let rms = (env.iter().map(|v| v * v).sum::<f32>() / count as f32).sqrt();
    if rms > 1e-6 {
        env.iter_mut().for_each(|v| *v /= rms);
    } else {
        env.fill(0.0);
    }
    env
}

/// Strength of the frequency with the given period in frames, for a stretch of the envelope.
fn periodicity(part: &[f32], period: f32) -> f32 {
    let n = part.len() as f32;
    let mean = part.iter().sum::<f32>() / n;
    let (ws, wc) = (2.0 * std::f64::consts::PI / period as f64).sin_cos();
    let (mut c, mut s) = (1.0f64, 0.0f64);
    let (mut re, mut im) = (0.0, 0.0);
    for (i, v) in part.iter().enumerate() {
        // A window without edges keeps strong neighbours from leaking in.
        let x = i as f32 / n;
        let value = ((v - mean) * 4.0 * x * (1.0 - x)) as f64;
        re += value * c;
        im += value * s;
        (c, s) = (c * wc - s * ws, c * ws + s * wc);
    }
    re.hypot(im) as f32
}

/// Beat period in frames around each frame of the envelope.
fn tempo_curve(env: &[f32], frame_rate: f32) -> Vec<f32> {
    /// Ratio between neighbouring tempo candidates, and the cost of moving between them.
    const STEP: f32 = 1.02;
    const GLIDE: f32 = 0.08;
    const JUMP: f32 = 1.2;
    /// How much the spectrum counts compared to repetition.
    const PULSE: f32 = 0.3;
    /// Support from a pulse at twice the tempo, as the spectrum should not decide between the two.
    const OCTAVE: f32 = 0.8;
    let smooth = gaussian(env, 2.0);
    let count = ((MAX_BPM / MIN_BPM).ln() / STEP.ln()) as usize + 1;
    let lags: Vec<f32> = (0..count).map(|i| 60.0 * frame_rate / MAX_BPM * STEP.powi(i as i32)).collect();
    let longest = (lags[count - 1] * 4.0) as usize + 2;
    let hop = frame_rate as usize;
    let half = (frame_rate * 4.5) as usize;
    let mean_power = smooth.iter().map(|v| v * v).sum::<f32>() / smooth.len() as f32;

    let windows = env.len() / hop + 1;
    let mut score = vec![0.0f32; count];
    let mut back: Vec<Vec<usize>> = Vec::with_capacity(windows);
    for w in 0..windows {
        let centre = w * hop;
        let part = &smooth[centre.saturating_sub(half)..(centre + half).min(smooth.len())];
        let ac: Vec<f32> = (0..longest.min(part.len() * 3 / 4))
            .map(|lag| {
                let n = part.len() - lag;
                part[..n].iter().zip(&part[lag..]).map(|(a, b)| a * b).sum::<f32>() / n as f32
            })
            .collect();
        // Quiet passages should not vote with full weight.
        let power = ac.first().copied().unwrap_or(0.0).max(0.3 * mean_power).max(1e-9);
        let at = |lag: f32| -> f32 {
            let i = lag as usize;
            if i + 1 >= ac.len() {
                return 0.0;
            }
            let f = lag - i as f32;
            (ac[i] * (1.0 - f) + ac[i + 1] * f) / power
        };
        // Steady short notes repeat after any number of them, three for instance. Whether onsets
        // also gather around such a pulse, rather than between, shows in the spectrum.
        let pulse: Vec<f32> = lags.iter().map(|&lag| periodicity(part, lag).max(OCTAVE * periodicity(part, lag / 2.0))).collect();
        let strongest = pulse.iter().fold(1e-9f32, |m, &p| m.max(p));
        let mut next = Vec::with_capacity(count);
        let mut from = Vec::with_capacity(count);
        for (k, &lag) in lags.iter().enumerate() {
            // Listeners favour tempi around 115 BPM; this settles octave ambiguity.
            let octaves = (60.0 * frame_rate / lag / 115.0).log2();
            let prior = (-0.5 * (octaves / 0.8).powi(2)).exp();
            let gathered = 1.0 - PULSE + PULSE * pulse[k] / strongest;
            // Repetition after several beats confirms a beat, but cannot stand in for it: any even
            // division of a bar would do, though a bar of seven has no four equal beats.
            let limit = 2.0 * at(lag).max(0.0);
            let fit = prior * gathered * (at(lag) + 0.5 * at(2.0 * lag).min(limit) + 0.25 * at(4.0 * lag).min(limit));
            let (best, origin) = (0..count)
                .map(|j| (score[j] - (GLIDE * k.abs_diff(j) as f32).min(JUMP), j))
                .max_by(|a, b| a.0.total_cmp(&b.0))
                .unwrap();
            next.push(best + fit);
            from.push(origin);
        }
        score = next;
        back.push(from);
    }
    let mut state = (0..count).max_by(|&a, &b| score[a].total_cmp(&score[b])).unwrap();
    let mut path = vec![0.0f32; windows];
    for w in (0..windows).rev() {
        path[w] = lags[state];
        state = back[w][state];
    }
    (0..env.len()).map(|i| path[((i + hop / 2) / hop).min(windows - 1)]).collect()
}

/// Dynamic programming beat tracker. Follows one beat with slight changes of tempo, or cuts to
/// another one at any moment, even in the middle of a beat. `periods` tells the approximate
/// tempo around each frame. Returns the beats, and the indices of those following a cut.
fn track_beats(env: &[f32], periods: &[f32], frame_rate: f32) -> (Vec<usize>, Vec<usize>) {
    /// Cost of cutting, of changing the tempo by one frame per beat, and of a beat that is
    /// one frame early or late (squared for more).
    const CUT: f32 = 9.0;
    const GLIDE: f32 = 0.7;
    const LATE: f32 = 0.08;
    /// Largest deviation of a beat in frames.
    const LOOSE: usize = 4;
    /// `periods` is blurred, so tempi found this many seconds away are possible, too.
    const BLUR: f32 = 5.0;
    /// Difference from `periods` allowed.
    const RANGE: f32 = 0.07;
    let n = env.len();
    let mean = periods.iter().sum::<f32>() / n as f32;
    let local = gaussian(env, mean / 32.0);
    let average = local.iter().sum::<f32>() / n as f32;
    let shortest = (periods.iter().fold(f32::MAX, |m, &p| m.min(p)) * (1.0 - RANGE)) as usize - 1;
    let longest = (periods.iter().fold(0.0f32, |m, &p| m.max(p)) * (1.0 + RANGE)) as usize + 2;
    let count = longest - shortest + 1;
    let blocks = n / frame_rate as usize + 1;
    let block = |i: usize| (i / frame_rate as usize).min(blocks - 1);
    let mut allowed = vec![false; blocks * count];
    for b in 0..blocks {
        let reach = BLUR as usize;
        for c in b.saturating_sub(reach)..=(b + reach).min(blocks - 1) {
            let p = periods[(c * frame_rate as usize).min(n - 1)];
            for k in 0..count {
                allowed[b * count + k] |= ((shortest + k) as f32 / p - 1.0).abs() <= RANGE;
            }
        }
    }

    /// The beat before: its frame and tempo, and whether there was a cut in between.
    #[derive(Clone, Copy)]
    struct Origin { back: u16, tempo: u16, cut: bool }
    const NONE: Origin = Origin { back: 0, tempo: 0, cut: false };
    // Scores of beats at recent frames, by tempo.
    let ring = longest + LOOSE + 1;
    let mut scores = vec![f32::MIN; ring * count];
    let mut origins = vec![NONE; n * count];
    // Best score of a beat whose successor is due after this frame, with that beat.
    let mut open = vec![(f32::MIN, 0usize, 0usize); n + 2 * longest];
    let mut end = (f32::MIN, 0usize, 0usize);
    for i in 0..n {
        let mut top = (f32::MIN, 0);
        for k in 0..count {
            scores[i % ring * count + k] = f32::MIN;
            if !allowed[block(i) * count + k] {
                continue;
            }
            let period = shortest + k;
            // Starting afresh is free, which matters at the beginning only.
            let mut best = (0.0f32, NONE);
            if open[i].0 - CUT > best.0 {
                best = (open[i].0 - CUT, Origin { back: (i - open[i].1) as u16, tempo: open[i].2 as u16, cut: true });
            }
            for back in period - LOOSE..=(period + LOOSE).min(i) {
                let row = (i - back) % ring * count;
                let late = LATE * (back.abs_diff(period) as f32).powi(2);
                for j in k.saturating_sub(1)..=(k + 1).min(count - 1) {
                    let score = scores[row + j] - late - GLIDE * j.abs_diff(k) as f32;
                    if score > best.0 {
                        best = (score, Origin { back: back as u16, tempo: j as u16, cut: false });
                    }
                }
            }
            // Relative to the average and to the time covered, so neither fast nor slow wins by itself.
            let score = best.0 + (local[i].min(3.0) - average) * period as f32 / mean;
            scores[i % ring * count + k] = score;
            origins[i * count + k] = best.1;
            if score > top.0 {
                top = (score, k);
            }
        }
        if top.0 > f32::MIN {
            let period = shortest + top.1;
            for slot in &mut open[i + period * 2 / 5..=i + period + LOOSE] {
                if top.0 > slot.0 {
                    *slot = (top.0, i, top.1);
                }
            }
            if i + period + LOOSE >= n && top.0 > end.0 {
                end = (top.0, i, top.1);
            }
        }
    }
    let (_, mut at, mut tempo) = end;
    let (mut beats, mut cuts) = (vec![at], Vec::new());
    loop {
        let origin = origins[at * count + tempo];
        if origin.back == 0 {
            break;
        }
        if origin.cut {
            cuts.push(beats.len());
        }
        at -= origin.back as usize;
        tempo = origin.tempo as usize;
        beats.push(at);
    }
    beats.reverse();
    let mut cuts: Vec<usize> = cuts.into_iter().map(|c| beats.len() - c).collect();
    cuts.reverse();
    (beats, cuts)
}

/// Finds the constant period and phase that best match all beats, by maximising
/// their circular concentration. Returns (period, phase, rms error in seconds).
fn fit_constant(beats: &[f64], weights: &[f64]) -> (f64, f64, f64) {
    let mut gaps: Vec<f64> = beats.windows(2).map(|w| w[1] - w[0]).collect();
    gaps.sort_by(f64::total_cmp);
    let quarter = gaps.len() / 4;
    let middle = &gaps[quarter..gaps.len() - quarter];
    let guess = middle.iter().sum::<f64>() / middle.len() as f64;
    let sum: f64 = weights.iter().sum();
    let concentration = |period: f64| {
        let (mut s, mut c) = (0.0, 0.0);
        for (b, w) in beats.iter().zip(weights) {
            let a = std::f64::consts::TAU * b / period;
            s += w * a.sin();
            c += w * a.cos();
        }
        (s.hypot(c) / sum, s.atan2(c))
    };
    let span = beats[beats.len() - 1] - beats[0];
    // One step moves the last beat by 4 ms relative to the first.
    let step = 0.004 / (span / guess).max(1.0);
    let steps = (guess * 0.03 / step) as i64;
    let mut best = (0.0, 0.0, guess);
    for i in -steps..=steps {
        let period = guess + i as f64 * step;
        let (r, angle) = concentration(period);
        if r > best.0 {
            best = (r, angle, period);
        }
    }
    let (r, angle, period) = best;
    let phase = (angle / std::f64::consts::TAU * period).rem_euclid(period);
    let error = period / std::f64::consts::TAU * (-2.0 * r.min(1.0).max(1e-9).ln()).sqrt();
    (period, phase, error)
}

/// Local linear fit, which removes frame-quantisation jitter but follows drift.
fn smooth(beats: &[f64]) -> Vec<f64> {
    (0..beats.len())
        .map(|i| {
            let r = 3.min(i).min(beats.len() - 1 - i);
            beats[i - r..=i + r].iter().sum::<f64>() / (2 * r + 1) as f64
        })
        .collect()
}

fn gaussian(x: &[f32], sigma: f32) -> Vec<f32> {
    let radius = (sigma * 3.0).ceil() as usize;
    let kernel: Vec<f32> = (0..=2 * radius)
        .map(|i| (-0.5 * ((i as f32 - radius as f32) / sigma).powi(2)).exp())
        .collect();
    let norm: f32 = kernel.iter().sum();
    (0..x.len())
        .map(|i| {
            let mut sum = 0.0;
            for (k, w) in kernel.iter().enumerate() {
                if let Some(v) = (i + k).checked_sub(radius).and_then(|j| x.get(j)) {
                    sum += v * w;
                }
            }
            sum / norm
        })
        .collect()
}

/// In-place radix-2 FFT.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let (ws, wc) = (-2.0 * PI / len as f32).sin_cos();
        for start in (0..n).step_by(len) {
            let (mut c, mut s) = (1.0f32, 0.0f32);
            for k in start..start + len / 2 {
                let m = k + len / 2;
                let (tr, ti) = (re[m] * c - im[m] * s, re[m] * s + im[m] * c);
                re[m] = re[k] - tr;
                im[m] = im[k] - ti;
                re[k] += tr;
                im[k] += ti;
                (c, s) = (c * wc - s * ws, c * ws + s * wc);
            }
        }
        len *= 2;
    }
}

// --- WASM interface: plain C functions, so no wasm-bindgen is needed. ---

/// Allocates room for `len` f32 samples.
#[unsafe(no_mangle)]
pub extern "C" fn dsp_alloc(len: usize) -> *mut f32 {
    Box::into_raw(vec![0.0f32; len].into_boxed_slice()) as *mut f32
}

/// Analyses and frees the samples, given what the listener knows (see `Hints`; 0 stands for
/// unknown). Returns a pointer to f64 values, valid for the module's lifetime: section count,
/// then `[start, pickup, bpm, beats per bar, steady, clear, lead, other BPM or 0]` per section, then
/// beat count and beats.
///
/// # Safety
/// `ptr` and `len` must come from one `dsp_alloc` call and be used only once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dsp_analyze(ptr: *mut f32, len: usize, sample_rate: f32, constant: u32, bpm: f64, bar: usize) -> *const f64 {
    let samples = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) };
    let hints = Hints { constant: constant != 0, bpm: (bpm > 0.0).then_some(bpm), bar: (bar > 0).then_some(bar) };
    let a = analyze_with(&samples, sample_rate, hints);
    let mut out = vec![a.sections.len() as f64];
    for s in &a.sections {
        let flag = |b: bool| b as u8 as f64;
        out.extend([s.start, s.pickup as f64, s.bpm, s.bar as f64, flag(s.steady), flag(s.clear), s.lead as f64, s.other_bpm.unwrap_or(0.0)]);
    }
    out.push(a.beats.len() as f64);
    out.extend(a.beats);
    out.leak().as_ptr()
}

/// Spectrogram for the chord network (see `cqt`), of samples at 22,050 Hz, which are freed.
/// Returns a pointer to `1 + len / 512` frames of 252 f32 values, valid for the module's lifetime.
///
/// # Safety
/// `ptr` and `len` must come from one `dsp_alloc` call and be used only once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dsp_cqt(ptr: *mut f32, len: usize) -> *const f32 {
    let samples = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) };
    cqt::cqt(&samples).leak().as_ptr()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Noise(u32);
    impl Noise {
        fn next(&mut self) -> f32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 17;
            self.0 ^= self.0 << 5;
            self.0 as f32 / u32::MAX as f32 * 2.0 - 1.0
        }
    }

    /// Kick on odd beats, snare on even beats, off-beat hats, sustained chords.
    fn band(sr: f32, beats: &[f64]) -> Vec<f32> {
        let mut noise = Noise(12345);
        let end = beats[beats.len() - 1] + 1.0;
        let mut out = vec![0.0f32; (end * sr as f64) as usize];
        let mut hit = |t: f64, len: f32, f: &mut dyn FnMut(f32) -> f32| {
            let start = (t * sr as f64) as usize;
            for i in 0..(len * sr) as usize {
                if let Some(v) = out.get_mut(start + i) {
                    *v += f(i as f32 / sr);
                }
            }
        };
        for (i, &b) in beats.iter().enumerate() {
            if i % 2 == 0 {
                hit(b, 0.2, &mut |t| (2.0 * PI * 60.0 * t).sin() * (-t * 18.0).exp() * 0.8);
            } else {
                hit(b, 0.15, &mut |t| noise.next() * (-t * 30.0).exp() * 0.5);
            }
            if let Some(next) = beats.get(i + 1) {
                hit((b + next) / 2.0, 0.05, &mut |t| noise.next() * (-t * 90.0).exp() * 0.15);
            }
            if i % 4 == 0 {
                let root = [220.0, 174.6, 261.6, 196.0][i / 4 % 4];
                hit(b, 1.6, &mut |t| {
                    [1.0, 1.26, 1.5].iter().map(|r| (2.0 * PI * root * r * t).sin()).sum::<f32>()
                        * 0.08 * (t * 20.0).min(1.0) * (-t).exp()
                });
            }
        }
        out.iter_mut().for_each(|v| *v += noise.next() * 0.003);
        out
    }

    fn steady(bpm: f64, first: f64, seconds: f64) -> Vec<f64> {
        (0..).map(|i| first + i as f64 * 60.0 / bpm).take_while(|&t| t < seconds).collect()
    }

    #[test]
    fn steady_tempo_and_phase() {
        for sr in [44_100.0, 48_000.0] {
            for bpm in [72.0, 93.5, 120.0, 128.0, 150.0] {
                let truth = steady(bpm, 0.31, 60.0);
                let a = analyze(&band(sr, &truth), sr);
                let [a] = &a.sections[..] else { panic!("{bpm}: {:?}", a.sections) };
                assert!(a.steady, "{bpm} not steady");
                // Slow songs with eighth-note hats are legitimately ambiguous;
                // the app offers x2 and /2 buttons for that.
                let bpm = if bpm < 80.0 && a.bpm > 100.0 { bpm * 2.0 } else { bpm };
                assert!((a.bpm - bpm).abs() < 0.05, "{bpm} -> {}", a.bpm);
                let period = 60.0 / bpm;
                let d = (a.start - 0.31 + period / 2.0).rem_euclid(period) - period / 2.0;
                println!("   {bpm} phase error {:.1} ms other {:?}", d * 1000.0, a.other_bpm);
                assert!(d.abs() < 0.012, "phase off by {d}");
            }
        }
    }

    #[test]
    fn follows_drifting_tempo() {
        // 100 -> 112 BPM over the recording.
        let mut truth = vec![0.5f64];
        while *truth.last().unwrap() < 70.0 {
            let t = *truth.last().unwrap();
            truth.push(t + 60.0 / (100.0 + 12.0 * t / 70.0));
        }
        let a = analyze(&band(44_100.0, &truth), 44_100.0);
        assert!(a.sections.len() == 1 && !a.sections[0].steady, "{:?}", a.sections);
        let hits = truth
            .iter()
            .filter(|t| a.beats.iter().any(|b| (b - *t).abs() < 0.03))
            .count();
        println!("{hits}/{}", truth.len());
        assert!(hits as f32 > truth.len() as f32 * 0.95);
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Style { Rock, FourOnFloor, Waltz, Guitar }

    /// A short arrangement following `plan`: (BPM, beats per bar, number of bars) in turn.
    /// `pickup` beats come before the first bar, after `intro` seconds of a held chord without
    /// any pulse. Chords change every `chord_bars` bars. Also returns each section's start.
    fn song(style: Style, plan: &[(f64, usize, usize)], pickup: usize, intro: f64, chord_bars: usize) -> (Vec<f32>, Vec<f64>) {
        let sr = 44_100.0f32;
        // (time, period, bar length, place in bar, bars so far)
        let mut events = Vec::new();
        let mut starts = Vec::new();
        let mut now = intro + 0.2;
        let mut bars = 0;
        for i in 0..pickup {
            let (bpm, bar, _) = plan[0];
            events.push((now, 60.0 / bpm, bar, bar - pickup + i, 3));
            now += 60.0 / bpm;
        }
        for &(bpm, bar, count) in plan {
            starts.push(now);
            for _ in 0..count {
                for place in 0..bar {
                    events.push((now, 60.0 / bpm, bar, place, bars / chord_bars));
                    now += 60.0 / bpm;
                }
                bars += 1;
            }
        }
        let mut noise = Noise(777);
        let end = now + 0.5;
        let mut out = vec![0.0f32; (end * sr as f64) as usize];
        let mut hit = |t: f64, len: f64, f: &mut dyn FnMut(f32) -> f32| {
            let start = (t * sr as f64) as usize;
            for i in 0..(len * sr as f64) as usize {
                if let Some(v) = out.get_mut(start + i) {
                    *v += f(i as f32 / sr);
                }
            }
        };
        let tone = |f: f32, t: f32| {
            (1..5).map(|h| (2.0 * PI * f * h as f32 * t).sin() / (h * h) as f32).sum::<f32>()
        };
        let roots = [130.8f32, 220.0, 174.6, 196.0];
        let chord = |root: f32, t: f32| [1.0, 1.26, 1.498].iter().map(|r| tone(root * r, t)).sum::<f32>();
        if intro > 0.0 {
            hit(0.0, intro, &mut |t| chord(174.6, t) * 0.08 * (t * 2.0).min(1.0));
        }
        for (b, period, bar, place, bars) in events {
            let root = roots[bars % 4];
            let kick = match style {
                Style::Rock => place == 0 || (bar == 4 && place == 2) || (bar > 4 && place == 3),
                Style::FourOnFloor => true,
                _ => false,
            };
            if kick {
                hit(b, 0.2, &mut |t| (2.0 * PI * 55.0 * t).sin() * (-t * 18.0).exp() * 0.7);
            }
            let snare = match style {
                Style::Rock => !kick,
                Style::FourOnFloor => place % 2 == 1,
                _ => false,
            };
            if snare {
                hit(b, 0.15, &mut |t| noise.next() * (-t * 30.0).exp() * 0.5);
            }
            if style == Style::Rock || style == Style::FourOnFloor {
                hit(b + period / 2.0, 0.05, &mut |t| noise.next() * (-t * 90.0).exp() * 0.12);
            }
            let (chord_level, bass_level) = match style {
                Style::Waltz => if place == 0 { (0.0, 0.4) } else { (0.12, 0.0) },
                Style::Guitar => (if place == 0 { 0.16 } else { 0.12 }, 0.0),
                _ => (0.06, if place == 0 { 0.2 } else { 0.1 }),
            };
            hit(b, period * 1.1, &mut |t| {
                (chord(root, t) * chord_level + tone(root / 2.0, t) * bass_level) * (t * 200.0).min(1.0) * (-t * 3.0).exp()
            });
        }
        out.iter_mut().for_each(|v| *v += noise.next() * 0.003);
        (out, starts)
    }

    #[test]
    fn finds_bar_length_and_start() {
        use Style::*;
        let cases = [
            (Rock, 120.0, 4, 0, 0.0, 1), (Rock, 96.0, 4, 1, 0.0, 1), (Rock, 132.0, 4, 3, 7.3, 1),
            (Rock, 110.0, 4, 2, 0.0, 2), (FourOnFloor, 124.0, 4, 1, 0.0, 1), (FourOnFloor, 124.0, 4, 2, 5.1, 2),
            (Guitar, 100.0, 4, 1, 0.0, 1), (Guitar, 100.0, 3, 2, 0.0, 1),
            (Rock, 105.0, 3, 0, 0.0, 1), (Rock, 140.0, 3, 1, 4.4, 1),
            (Waltz, 90.0, 3, 0, 0.0, 1), (Waltz, 120.0, 3, 1, 0.0, 1), (Waltz, 150.0, 3, 2, 6.7, 2), (Waltz, 170.0, 3, 1, 0.0, 1), (Waltz, 84.0, 3, 1, 0.0, 1), (Rock, 80.0, 3, 2, 0.0, 1),
            (Rock, 120.0, 5, 0, 0.0, 1), (Rock, 130.0, 7, 2, 0.0, 1),
        ];
        let check = |case: (Style, f64, usize, usize, f64, usize)| {
            let (style, bpm, bar, pickup, intro, chord_bars) = case;
            let bars = (60.0 * bpm / 60.0) as usize / bar;
            let (audio, starts) = song(style, &[(bpm, bar, bars)], pickup, intro, chord_bars);
            let start = starts[0];
            let a = analyze(&audio, 44_100.0);
            let [a] = &a.sections[..] else { println!("false {case:?} {:.2?}", a.sections); return false };
            let length = bar as f64 * 60.0 / bpm;
            let off = (a.start - start + length / 2.0).rem_euclid(length) - length / 2.0;
            let ok = (a.bpm - bpm).abs() < 0.1 && a.bar == bar && off.abs() < 0.03;
            println!("{ok} {case:?} -> {:.2} BPM, {} per bar, start off by {:.0} ms, clear {} lead {:.2} other {:?}", a.bpm, a.bar, off * 1000.0, a.clear, a.lead, a.other_bpm);
            ok
        };
        let mut failed = Vec::new();
        for group in cases.chunks(4) {
            std::thread::scope(|s| {
                let runs: Vec<_> = group.iter().map(|&c| (c, s.spawn(move || check(c)))).collect();
                failed.extend(runs.into_iter().filter_map(|(c, r)| (!r.join().unwrap()).then_some(c)));
            });
        }
        assert!(failed.is_empty(), "{failed:?}");
    }

    #[test]
    fn finds_changes_of_tempo_and_metre() {
        use Style::*;
        let cases: &[(Style, usize, &[(f64, usize, usize)])] = &[
            (Rock, 0, &[(100.0, 4, 12), (140.0, 4, 16)]),
            (Rock, 1, &[(128.0, 4, 16), (92.0, 4, 12)]),
            (Rock, 0, &[(120.0, 4, 16), (120.0, 3, 16)]),
            (Rock, 2, &[(120.0, 4, 12), (120.0, 3, 12), (120.0, 4, 12)]),
            (Guitar, 0, &[(110.0, 3, 16), (110.0, 4, 12)]),
            (Rock, 0, &[(96.0, 4, 12), (132.0, 3, 16)]),
            (Rock, 0, &[(110.0, 4, 12), (118.0, 4, 12)]),
            (Rock, 0, &[(120.0, 4, 12), (120.0, 7, 10), (120.0, 4, 12)]),
            (FourOnFloor, 0, &[(124.0, 4, 16), (100.0, 4, 16), (124.0, 4, 16)]),
            (Rock, 0, &[(120.0, 4, 8), (120.0, 5, 8), (150.0, 4, 16)]),
        ];
        let check = |(style, pickup, plan): (Style, usize, &[(f64, usize, usize)])| {
            let (audio, starts) = song(style, plan, pickup, 0.0, 1);
            let a = analyze(&audio, 44_100.0);
            let ok = a.sections.len() == plan.len()
                && a.sections.iter().zip(plan).zip(&starts).enumerate().all(|(i, ((s, p), t))| {
                    (s.bpm - p.0).abs() < 0.3 && s.bar == p.1 && (i == 0 || (s.start - t).abs() < 0.06)
                });
            let found: Vec<_> = a.sections.iter().map(|s| format!("{:.2}s {:.2} BPM {}", s.start, s.bpm, s.bar)).collect();
            println!("{ok} {plan:?} at {starts:.2?}\n       -> {found:?}");
            ok
        };
        let mut failed = 0;
        for group in cases.chunks(4) {
            std::thread::scope(|s| {
                let runs: Vec<_> = group.iter().map(|&c| s.spawn(move || check(c))).collect();
                failed += runs.into_iter().map(|r| r.join().unwrap()).filter(|ok| !ok).count();
            });
        }
        assert_eq!(failed, 0);
    }

    /// Joins pieces of songs, given as (BPM, seconds into the song, seconds taken).
    fn medley(pieces: &[(f64, f64, f64)]) -> Vec<f32> {
        let mut out = Vec::new();
        for &(bpm, from, length) in pieces {
            let bars = ((from + length) * bpm / 240.0) as usize + 2;
            let (audio, _) = song(Style::Rock, &[(bpm, 4, bars)], 0, 0.0, 1);
            // The song's first beat comes after 0.2 s.
            let start = ((from + 0.2) * 44_100.0) as usize;
            out.extend(&audio[start..start + (length * 44_100.0) as usize]);
        }
        out
    }

    #[test]
    fn places_unclean_cuts_exactly() {
        let beats = |bpm: f64, n: f64| n * 60.0 / bpm;
        // (pieces, beats before the first full bar of each piece)
        type Case = (Vec<(f64, f64, f64)>, Vec<usize>);
        let cases: Vec<Case> = vec![
            // Cut in the middle of a beat, to nearly the same tempo and to the same one.
            (vec![(145.0, 0.0, beats(145.0, 58.5)), (140.0, 0.0, beats(140.0, 64.0))], vec![0, 0]),
            (vec![(120.0, 0.0, beats(120.0, 41.5)), (120.0, 0.0, beats(120.0, 48.0))], vec![0, 0]),
            // An unfinished bar.
            (vec![(140.0, 0.0, beats(140.0, 50.0)), (92.0, 0.0, beats(92.0, 40.0))], vec![0, 0]),
            // The next song begins within a bar, too.
            (vec![(100.0, 0.0, beats(100.0, 42.5)), (132.0, beats(132.0, 3.0), beats(132.0, 61.0))], vec![0, 1]),
            (vec![(130.0, 0.0, beats(130.0, 47.3)), (96.0, 0.0, beats(96.0, 33.6)), (125.0, beats(125.0, 2.0), beats(125.0, 50.0))], vec![0, 0, 2]),
        ];
        let check = |(pieces, pickups): &Case| {
            let a = analyze(&medley(pieces), 44_100.0);
            let mut now = 0.0;
            let mut ok = a.sections.len() == pieces.len();
            for (i, (s, p)) in a.sections.iter().zip(pieces).enumerate() {
                ok &= s.bar == 4 && (s.bpm - p.0).abs() < 0.3 && s.pickup == pickups[i] && (i == 0 || (s.start - now).abs() < 0.03);
                now += p.2;
            }
            println!("{ok} {pieces:.2?}\n  -> {:.2?}", a.sections);
            ok
        };
        let ok: Vec<bool> = std::thread::scope(|s| {
            let runs: Vec<_> = cases.iter().map(|c| s.spawn(move || check(c))).collect();
            runs.into_iter().map(|r| r.join().unwrap()).collect()
        });
        assert!(ok.iter().all(|&o| o), "{ok:?}");
    }

    #[test]
    fn follows_a_swaying_punk_band() {
        // Steady eighths with accents on every third one, which pulse at two thirds of the tempo.
        let (sr, bpm) = (44_100.0f32, 168.0f64);
        let sway = |t: f64| 0.035 * (t * 0.35).sin();
        let mut noise = Noise(31);
        let mut out = vec![0.0f32; (70.0 * sr) as usize];
        let beats: Vec<f64> = steady(bpm, 0.3, 69.0).iter().map(|&t| t + sway(t)).collect();
        for i in 0..beats.len() * 2 - 2 {
            let t = if i % 2 == 0 { beats[i / 2] } else { (beats[i / 2] + beats[i / 2 + 1]) / 2.0 };
            let root = [82.4f32, 110.0, 98.0, 123.5][i / 16 % 4];
            let accent = if [0, 3, 6, 8, 11, 14].contains(&(i % 16)) { 0.35 } else { 0.2 };
            let start = (t * sr as f64) as usize;
            for n in 0..(0.17 * sr) as usize {
                let x = n as f32 / sr;
                let guitar: f32 = (1..8).map(|h| (2.0 * PI * root * h as f32 * x).sin() / h as f32).sum();
                let mut v = guitar * accent * (-x * 12.0).exp();
                match i % 4 {
                    0 => v += (2.0 * PI * 60.0 * x).sin() * (-x * 25.0).exp() * 0.5,
                    2 => v += noise.next() * (-x * 35.0).exp() * 0.4,
                    _ => {}
                }
                out[start + n] += v * (x * 400.0).min(1.0);
            }
        }
        let a = analyze(&out, sr);
        println!("punk {:.2?}", a.sections);
        assert!(a.sections.len() == 1 && !a.sections[0].steady, "{:?}", a.sections);
        assert!((a.sections[0].bpm - bpm).abs() < 0.5);
        let hits = beats.iter().filter(|&&t| a.beats.iter().any(|b| (b - t).abs() < 0.02)).count();
        println!("{hits}/{}", beats.len());
        assert!(hits * 100 > beats.len() * 95);
    }

    #[test]
    fn syncopated_seven_keeps_one_tempo() {
        // Bars of 14 eighths whose accents move from the even to the odd ones. The bass moves
        // from between them to every third eighth, which then seems to be the beat.
        let (sr, bpm) = (44_100.0f32, 196.0f64);
        let eighth = 30.0 / bpm;
        let first = 0.4;
        // Levels of melody and bass at each eighth.
        type Pattern = ([f32; 14], [f32; 14]);
        let verse: Pattern = (
            [0.7, 0.0, 0.7, 0.2, 0.1, 0.6, 0.1, 0.7, 0.0, 0.7, 0.1, 0.6, 0.5, 0.3],
            [0.5, 0.0, 0.3, 0.0, 0.0, 0.3, 0.0, 0.4, 0.0, 0.4, 0.0, 0.3, 0.2, 0.0],
        );
        let chorus: Pattern = (
            [0.6, 0.0, 0.6, 0.0, 0.7, 0.5, 0.4, 0.5, 0.0, 0.6, 0.1, 0.7, 0.1, 0.2],
            [1.0, 0.0, 0.2, 0.0, 0.0, 0.0, 0.9, 0.0, 0.0, 0.8, 0.2, 0.0, 0.0, 0.0],
        );
        let plan = [(verse, 24), (chorus, 24), (verse, 24), (chorus, 20)];
        let bars: Vec<Pattern> = plan.iter().flat_map(|&(p, n)| std::iter::repeat_n(p, n)).collect();
        let mut out = vec![0.0f32; ((first + (bars.len() * 14 + 4) as f64 * eighth) * sr as f64) as usize];
        let mut noise = Noise(5);
        for i in 0..bars.len() * 14 {
            let (bar, place) = (i / 14, i % 14);
            let start = ((first + i as f64 * eighth) * sr as f64) as usize;
            let (melody, bass) = (bars[bar].0[place], bars[bar].1[place]);
            let root = [110.0f32, 130.8, 98.0, 146.8][bar % 4];
            let pitch = root * [2.0, 2.52, 3.0][place % 3];
            for n in 0..(0.25 * sr) as usize {
                let x = n as f32 / sr;
                let v = noise.next() * (-x * 90.0).exp() * 0.15 * melody
                    + (2.0 * PI * pitch * x).sin() * (-x * 14.0).exp() * 0.3 * melody
                    + (2.0 * PI * root / 2.0 * x).sin() * (-x * 9.0).exp() * 0.5 * bass;
                if let Some(o) = out.get_mut(start + n) {
                    *o += v * (x * 400.0).min(1.0);
                }
            }
        }
        let a = analyze(&out, sr);
        println!("seven {:.2?}", a.sections);
        let [s] = &a.sections[..] else { panic!("{:?}", a.sections) };
        assert!(s.bar == 7 && (s.bpm - bpm).abs() < 0.1 && s.other_bpm.is_some_and(|b| (b - 98.0).abs() < 0.1), "{s:?}");
        let off = (s.start - first + eighth / 2.0).rem_euclid(eighth) - eighth / 2.0;
        assert!(off.abs() < 0.02);

        // In real recordings, the tracker takes other accents for the beat at times: every third
        // eighth, or a quarter of the bar. One tempo must be recognised behind them.
        let signal = Signal::new(&out, sr).unwrap();
        let bar = 14.0 * eighth;
        let (half, dotted, quarter) = ((4.0 * eighth, first), (3.0 * eighth, first), (bar / 4.0, first));
        let parts = [(0.0, 24.0 * bar, quarter), (24.0 * bar, 48.0 * bar, dotted), (48.0 * bar, 72.0 * bar, half), (72.0 * bar, 92.0 * bar, dotted)];
        let grid = shared_grid(&signal, &parts).unwrap();
        assert!((grid.0 - half.0).abs() < 1e-9, "{:.2} BPM", 60.0 / grid.0);
    }

    #[test]
    fn different_tempi_share_no_grid() {
        for (a, b) in [(100.0, 140.0), (120.0, 90.0), (98.0, 112.0)] {
            let (audio, starts) = song(Style::Rock, &[(a, 4, 12), (b, 4, 12)], 0, 0.0, 1);
            let signal = Signal::new(&audio, 44_100.0).unwrap();
            let end = audio.len() as f64 / 44_100.0;
            let parts = [(0.0, starts[1], (60.0 / a, starts[0])), (starts[1], end, (60.0 / b, starts[1]))];
            assert!(shared_grid(&signal, &parts).is_none(), "{a} {b}");
        }
    }

    /// Swing counted in half notes: bass on every quarter, a loud high accent on the backbeat,
    /// and a ride cymbal with a skip note after it.
    fn swing(bpm: f64, first: f64, bars: usize) -> Vec<f32> {
        let sr = 44_100.0f32;
        let quarter = 30.0 / bpm;
        let mut out = vec![0.0f32; ((first + (bars * 8) as f64 * quarter + 0.5) * sr as f64) as usize];
        let mut noise = Noise(4242);
        let mut hit = |t: f64, len: f32, f: &mut dyn FnMut(f32) -> f32| {
            let start = (t * sr as f64) as usize;
            for i in 0..(len * sr) as usize {
                if let Some(v) = out.get_mut(start + i) {
                    *v += f(i as f32 / sr);
                }
            }
        };
        for q in 0..bars * 8 {
            let t = first + q as f64 * quarter;
            let root = [65.4f32, 55.0, 73.4, 49.0][q / 8 % 4] * [1.0, 1.26, 1.5, 1.26][q % 4];
            hit(t, 0.28, &mut |t| (2.0 * PI * root * t).sin() * (-t * 9.0).exp() * 0.5 * (t * 200.0).min(1.0));
            hit(t, 0.05, &mut |t| noise.next() * (-t * 90.0).exp() * 0.1);
            if q % 2 == 1 {
                hit(t, 0.12, &mut |t| ((2.0 * PI * 523.0 * t).sin() + (2.0 * PI * 659.0 * t).sin() + noise.next()) * (-t * 30.0).exp() * 0.25);
                hit(t + quarter * 2.0 / 3.0, 0.05, &mut |t| noise.next() * (-t * 90.0).exp() * 0.1);
            }
        }
        out
    }

    #[test]
    fn swing_is_not_counted_on_the_backbeat() {
        for (bpm, first) in [(98.0, 0.4), (88.0, 0.27), (110.0, 0.35)] {
            let a = analyze(&swing(bpm, first, 14), 44_100.0);
            println!("swing {bpm}: {:.2?}", a.sections);
            let [s] = &a.sections[..] else { panic!("{:?}", a.sections) };
            let off = (s.start - first + 30.0 / bpm).rem_euclid(60.0 / bpm) - 30.0 / bpm;
            assert!((s.bpm - bpm).abs() < 0.1 && off.abs() < 0.03, "{bpm}: off by {off}");
        }
    }

    #[test]
    fn passages_without_beats_get_no_tempo_of_their_own() {
        let mut audio = medley(&[(140.0, 0.0, 24.0)]);
        let mut noise = Noise(99);
        // Held notes that change at irregular times.
        let mut left = 0;
        let mut pitch = 220.0;
        for i in 0..(17.3 * 44_100.0) as usize {
            if left == 0 {
                left = ((1.6 + noise.next()) * 44_100.0) as usize;
                pitch = 260.0 + 60.0 * noise.next();
            }
            left -= 1;
            audio.push((2.0 * PI * pitch * i as f32 / 44_100.0).sin() * 0.05);
        }
        let back = audio.len() as f64 / 44_100.0;
        audio.extend(medley(&[(92.0, 0.0, 26.0)]));
        let a = analyze(&audio, 44_100.0);
        println!("{:.2?}", a.sections);
        assert_eq!(a.sections.len(), 2);
        let bar = &a.sections[1];
        assert!(bar.bar == 4 && (bar.start + bar.pickup as f64 * 60.0 / bar.bpm - back).abs() < 0.04, "{back}");
    }

    /// Plucked notes on a regular subdivision, `accents` marking the loud ones in a bar.
    fn plucks(bpm: f64, per_beat: usize, accents: &[usize], bars: usize, lead: f64) -> Vec<f32> {
        let sr = 48_000.0f32;
        let unit = 60.0 / bpm / per_beat as f64;
        let per_bar = 4 * per_beat;
        let mut out = vec![0.0f32; ((lead + (bars * per_bar) as f64 * unit) * sr as f64).round() as usize];
        for i in 0..bars * per_bar {
            let place = i % per_bar;
            let level = if accents.contains(&place) { 0.3 } else { 0.07 };
            let root = [220.0f32, 174.6, 261.6, 196.0][i / per_bar % 4];
            let pitch = root * [1.0, 1.26, 1.498, 2.0][(place * 5 + 3) % 7 % 4];
            let start = ((lead + i as f64 * unit) * sr as f64) as usize;
            for n in 0..(0.3 * sr) as usize {
                let t = n as f32 / sr;
                let tone = |f: f32| (2.0 * PI * f * t).sin() + 0.4 * (4.0 * PI * f * t).sin();
                let mut v = tone(pitch) * level * (-t * 14.0).exp();
                if place == 0 {
                    v += tone(root / 4.0) * 0.2 * (-t * 6.0).exp();
                }
                if let Some(o) = out.get_mut(start + n) {
                    *o += v * (t * 400.0).min(1.0);
                }
            }
        }
        out
    }

    #[test]
    fn tells_dotted_rhythms_from_triplets() {
        // Dotted eighths over sixteenths pulse at 4/3 of the real tempo.
        for (bpm, lead) in [(90.0, 0.0), (84.0, 0.0), (96.0, 0.31)] {
            let a = analyze(&plucks(bpm, 4, &[0, 3, 6, 9, 12], 20, lead), 48_000.0);
            println!("dotted {bpm}: {:.2?}", a.sections);
            assert_eq!(a.sections.len(), 1);
            assert!((a.sections[0].bpm - bpm).abs() < 0.05 && a.sections[0].bar == 4);
            if lead == 0.0 {
                assert!(a.sections[0].start.abs() < 0.02, "a loop starts with a bar");
            }
        }
        for bpm in [120.0, 108.0] {
            let a = analyze(&plucks(bpm, 3, &[0, 3, 6, 9], 24, 0.0), 48_000.0);
            println!("triplets {bpm}: {:.2?}", a.sections);
            assert!(a.sections.len() == 1 && (a.sections[0].bpm - bpm).abs() < 0.05);
        }
    }

    /// Equally loud sixteenths throughout; only bass and chords, changing with each bar, tell the beat.
    fn sixteenths(bpm: f64, bars: usize, lead: f64) -> Vec<f32> {
        let sr = 22_050.0f32;
        let unit = 15.0 / bpm;
        let mut out = vec![0.0f32; ((lead + bars as f64 * 16.0 * unit) * sr as f64) as usize];
        for i in 0..bars * 16 {
            let start = ((lead + i as f64 * unit) * sr as f64) as usize;
            let root = [220.0, 174.6, 261.6, 196.0][i / 16 % 4];
            let tone = root * [1.0, 1.5, 1.26, 2.0, 1.5, 1.0, 2.0, 1.26, 1.5, 1.26, 1.0, 1.26, 2.0, 1.5, 1.26, 1.0][i % 16];
            for k in 0..(unit * sr as f64) as usize {
                let t = k as f32 / sr;
                if let Some(v) = out.get_mut(start + k) {
                    *v += (2.0 * PI * tone * t).sin() * 0.4 * (-t * 14.0).exp() * (t * 400.0).min(1.0);
                    // A quiet chord held through the bar.
                    let held = start as f32 / sr + t;
                    *v += [1.0, 1.26, 1.5].iter().map(|r| (2.0 * PI * root * r * held).sin()).sum::<f32>() * 0.05;
                    if i % 16 == 0 {
                        *v += (2.0 * PI * root / 4.0 * t).sin() * 0.4 * (-t * 6.0).exp();
                    }
                }
            }
        }
        out
    }

    #[test]
    fn running_sixteenths_are_counted_from_the_chords() {
        for (bpm, lead) in [(90.0, 0.0), (90.0, 0.41), (84.0, 0.23), (100.0, 0.5)] {
            let a = analyze(&sixteenths(bpm, 20, lead), 22_050.0);
            println!("sixteenths {bpm}: {:.2?}", a.sections);
            let [s] = &a.sections[..] else { panic!("{bpm}: {} sections", a.sections.len()) };
            assert!((s.bpm - bpm).abs() < 0.1 && s.bar == 4, "{bpm}: {s:?}");
            let bar = 240.0 / bpm;
            let off = (s.start - lead + bar / 2.0).rem_euclid(bar) - bar / 2.0;
            assert!(off.abs() < 0.03, "{bpm}: off by {off}");
        }
    }

    #[test]
    fn a_tempo_from_the_listener_is_used_even_if_unrelated() {
        let samples = band(22_050.0, &steady(90.0, 0.3, 40.0));
        // Not something to be found in this music, but the listener has the last word.
        let hints = Hints { bpm: Some(103.0), ..Hints::default() };
        let bpm = analyze_with(&samples, 22_050.0, hints).sections[0].bpm;
        assert!((bpm - 103.0).abs() < 0.01, "{bpm}");
        // Tapped roughly, it comes out exactly.
        let hints = Hints { bpm: Some(91.7), ..Hints::default() };
        assert_eq!(analyze_with(&samples, 22_050.0, hints).sections[0].bpm.round(), 90.0);
    }

    #[test]
    fn asks_and_uses_answers() {
        // Half-time feel: read at twice the tempo, but reported as doubtful.
        let truth = steady(72.0, 0.31, 60.0);
        let audio = band(44_100.0, &truth);
        let a = &analyze(&audio, 44_100.0).sections[0];
        assert!((a.bpm - 144.0).abs() < 0.05 && a.other_bpm.is_some_and(|b| (b - 72.0).abs() < 0.05), "{a:?}");
        let told = analyze_with(&audio, 44_100.0, Hints { bpm: Some(72.0), ..Hints::default() });
        let [a] = &told.sections[..] else { panic!("{:?}", told.sections) };
        let bar = 4.0 * 60.0 / 72.0;
        let off = (a.start - 0.31 + bar / 2.0).rem_euclid(bar) - bar / 2.0;
        assert!((a.bpm - 72.0).abs() < 0.05 && a.bar == 4 && off.abs() < 0.03 && a.other_bpm.is_none(), "{a:?}");

        // Told that nothing changes, one tempo and metre must come out.
        let (audio, starts) = song(Style::Rock, &[(120.0, 4, 16), (120.0, 3, 8)], 0, 0.0, 1);
        assert_eq!(analyze(&audio, 44_100.0).sections.len(), 2);
        let a = analyze_with(&audio, 44_100.0, Hints { constant: true, bar: Some(4), ..Hints::default() });
        assert!(a.sections.len() == 1 && a.sections[0].steady && a.sections[0].bar == 4, "{:?}", a.sections);
        assert!((a.sections[0].bpm - 120.0).abs() < 0.05 && (a.sections[0].start - starts[0]).abs() < 0.03);
        let (audio, _) = song(Style::Rock, &[(100.0, 4, 12), (140.0, 4, 24)], 0, 0.0, 1);
        let a = analyze_with(&audio, 44_100.0, Hints { constant: true, ..Hints::default() });
        assert!(a.sections.len() == 1 && a.sections[0].steady && (a.sections[0].bpm - 140.0).abs() < 0.5, "{:?}", a.sections);

        // Every beat alike: the bar start is a guess and must say so.
        let a = analyze(&plucks(100.0, 1, &[], 30, 0.31), 48_000.0);
        println!("even {:?}", a.sections);
        let a = analyze_with(&plucks(100.0, 1, &[], 30, 0.31), 48_000.0, Hints { bar: Some(3), ..Hints::default() });
        assert!(a.sections.iter().all(|s| s.bar == 3 && s.clear), "{:?}", a.sections);
        assert!(a.sections[0].lead < 0.4, "{:?}", a.sections);
    }

    #[test]
    fn silence_and_short_input() {
        assert!(analyze(&vec![0.0; 441_000], 44_100.0).sections.is_empty());
        assert!(analyze(&[0.5; 100], 44_100.0).sections.is_empty());
        assert!(analyze(&[], 44_100.0).sections.is_empty());
        let hints = Hints { constant: true, bpm: Some(100.0), bar: Some(3) };
        assert!(analyze_with(&vec![0.0; 441_000], 44_100.0, hints).sections.is_empty());
        assert!(analyze_with(&plucks(100.0, 1, &[], 2, 0.0), 48_000.0, hints).sections.len() <= 1);
    }
}
