import type { AnalysisResult, Hints } from './analysis.worker.ts';

export type Topic = 'change' | 'tempo' | 'metre' | 'one';
export interface Question {
  topic: Topic;
  text: string;
  /** Each answer adds to the hints; none for "one", which is settled by shifting the bar. */
  answers: { label: string; hints: Hints }[];
}

/** A smaller lead over the next best beat means the bar start is a guess. Clear songs reach 0.6 and more. */
const SURE_LEAD = 0.4;

/** The most important thing the detection is unsure about and has not asked yet. */
export function nextQuestion({ sections }: AnalysisResult, asked: ReadonlySet<Topic>): Question | null {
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
  if (!asked.has('tempo') && first.otherBpm) {
    return {
      topic: 'tempo',
      text: 'How fast do you count along?',
      answers: [first.bpm, first.otherBpm].sort((a, b) => a - b).map((bpm) => ({ label: `${Math.round(bpm)} BPM`, hints: { bpm } })),
    };
  }
  if (!asked.has('metre') && !first.clear) {
    return {
      topic: 'metre',
      text: 'How many beats do you count per bar?',
      answers: [...new Set([3, 4, first.beatsPerBar])].sort((a, b) => a - b).map((n) => ({ label: `${n}`, hints: { beatsPerBar: n } })),
    };
  }
  if (!asked.has('one') && first.lead < SURE_LEAD) {
    return { topic: 'one', text: 'Is the high click on the “one”?', answers: [] };
  }
  return null;
}
