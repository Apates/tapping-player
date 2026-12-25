import test from 'node:test';
import assert from 'node:assert/strict';
import { nextQuestion, type Topic } from '../src/questions.ts';

const sure = { start: 0, pickup: 0, bpm: 90, beatsPerBar: 4, steady: true, clear: true, lead: Infinity, otherBpm: 0 };
const ask = (sections: Partial<typeof sure>[], ...asked: Topic[]) =>
  nextQuestion({ sections: sections.map((s) => ({ ...sure, ...s })), beats: [] }, new Set(asked));

test('a clear song raises no questions', () => {
  assert.equal(ask([{}]), null);
  assert.equal(ask([{ lead: 0.6 }]), null);
  assert.equal(ask([]), null);
});

test('questions come one at a time, the most far-reaching first', () => {
  const doubtful = { steady: false, clear: false, lead: 0.1, otherBpm: 120 };
  assert.equal(ask([doubtful])!.topic, 'change');
  assert.deepEqual(ask([doubtful], 'change')!.answers.map((a) => a.hints), [{ bpm: 45 }, { bpm: 90 }, { bpm: 120 }]);
  assert.equal(ask([doubtful], 'change', 'tempo')!.topic, 'metre');
  assert.equal(ask([doubtful], 'change', 'tempo', 'metre')!.topic, 'one');
  assert.equal(ask([doubtful], 'change', 'tempo', 'metre', 'one'), null);
});

test('changes are confirmed or ruled out, then left to the list', () => {
  assert.deepEqual(ask([{}, { start: 9 }])!.answers.map((a) => a.hints), [{}, { constant: true }]);
  assert.equal(ask([{ lead: 0 }, { start: 9 }], 'change'), null);
});

test('three metres can be compared, among them the detected one', () => {
  const labels = (beatsPerBar: number) => ask([{ clear: false, beatsPerBar }])!.answers.map((a) => a.label + (a.detected ? '*' : ''));
  assert.deepEqual(labels(4), ['3/4', '4/4*', '6/4']);
  assert.deepEqual(labels(7), ['3/4', '4/4', '7/4*']);
  // Comparing metres must not change the tempo.
  assert.ok(ask([{ clear: false }])!.answers.every((a) => a.hints.bpm === 90));
});

test('three different tempi can be compared, among them the detected one', () => {
  for (const bpm of [52, 75.5, 90, 151, 196]) for (const otherBpm of [0, bpm / 2, bpm * 2, bpm * 0.75]) {
    const { answers } = nextQuestion({ sections: [{ ...sure, bpm, otherBpm }], beats: [] }, new Set(), true)!;
    assert.equal(new Set(answers.map((a) => a.label)).size, 3, `${bpm} ${otherBpm}`);
    assert.equal(answers.filter((a) => a.detected).length, 1);
    assert.ok(!otherBpm || answers.some((a) => a.hints.bpm === otherBpm));
  }
});

test('after an answer of their own, the user is asked about the rest', () => {
  const again = (...asked: Topic[]) => nextQuestion({ sections: [sure], beats: [] }, new Set(asked), true);
  assert.equal(again('tempo')!.topic, 'metre');
  assert.equal(again('tempo', 'metre')!.topic, 'one');
  assert.equal(again('tempo', 'metre', 'one'), null);
});
