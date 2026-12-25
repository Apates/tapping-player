import type { AnalysisResult, Hints } from './analysis.worker.ts';

export type Topic = 'change' | 'tempo' | 'metre' | 'one';
export interface Question {
  topic: Topic;
  text: string;
  /**
   * Each answer adds to the hints; none for "one", which is settled by moving the bar. Those for
   * tempo and metre can be listened to, and the one found by the detection is marked.
   */
  answers: { label: string; hints: Hints; detected?: boolean }[];
}

/** A smaller lead over the next best beat means the bar start is a guess. Clear songs reach 0.6 and more. */
const SURE_LEAD = 0.4;

/** How many tempi or metres to compare. */
const CHOICES = 3;
/** Other ways to count the same music, the likeliest first. */
const RELATED = [1 / 2, 2, 3 / 4, 4 / 3];

/** The first few distinct values, in ascending order. */
const choose = (values: number[]) =>
  values.filter((v, i) => values.findIndex((w) => Math.abs(w / v - 1) < 0.03) === i).slice(0, CHOICES).sort((a, b) => a - b);

/**
 * The most important thing the detection is unsure about and has not asked yet. If it was wrong
 * before, its confidence means little, so `thorough` asks about everything.
 */
export function nextQuestion({ sections }: AnalysisResult, asked: ReadonlySet<Topic>, thorough = false): Question | null {
  const [first] = sections;
  if (!first) return null;
  const changes = sections.length - 1;
  if (!asked.has('change') && (changes || !first.steady)) {
    return {
      topic: 'change',
      text: changes
        ? `I found ${changes} tempo or metre ${changes === 1 ? 'change' : 'changes'}. Does this song really change?`
        : 'The tempo seems to drift. Is that right?',
      answers: [{ label: changes ? 'Yes, it changes' : 'Yes, it drifts', hints: {} }, { label: 'No, it stays the same', hints: { constant: true } }],
    };
  }
  // With several sections, the list of changes is the better place to correct details.
  if (changes) return null;
  if (!asked.has('tempo') && (thorough || first.otherBpm)) {
    const related = RELATED.map((r) => first.bpm * r).filter((bpm) => bpm >= 40 && bpm <= 240);
    return {
      topic: 'tempo',
      text: 'Which click fits the tempo best? Tap to listen.',
      answers: choose([first.bpm, first.otherBpm || first.bpm, ...related])
        .map((bpm) => ({ label: `${Math.round(bpm)} BPM`, hints: { bpm }, detected: bpm === first.bpm })),
    };
  }
  if (!asked.has('metre') && (thorough || !first.clear)) {
    return {
      topic: 'metre',
      text: 'Which click fits the bars best? The high one marks the “one”.',
      // The tempo is settled, so it must not change along.
      answers: choose([first.beatsPerBar, 4, 3, 6])
        .map((n) => ({ label: `${n}/4`, hints: { bpm: first.bpm, beatsPerBar: n }, detected: n === first.beatsPerBar })),
    };
  }
  if (!asked.has('one') && (thorough || first.lead < SURE_LEAD)) {
    return { topic: 'one', text: 'Is the high click on the “one”?', answers: [] };
  }
  return null;
}
