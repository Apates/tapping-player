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
  assert.deepEqual(ask([doubtful], 'change')!.answers.map((a) => a.hints), [{ bpm: 90 }, { bpm: 120 }]);
  assert.equal(ask([doubtful], 'change', 'tempo')!.topic, 'metre');
  assert.equal(ask([doubtful], 'change', 'tempo', 'metre')!.topic, 'one');
  assert.equal(ask([doubtful], 'change', 'tempo', 'metre', 'one'), null);
});

test('changes are confirmed or ruled out, then left to the list', () => {
  assert.deepEqual(ask([{}, { start: 9 }])!.answers.map((a) => a.hints), [{}, { constant: true }]);
  assert.equal(ask([{ lead: 0 }, { start: 9 }], 'change'), null);
});

test('an unusual detected metre is among the answers', () => {
  assert.deepEqual(ask([{ clear: false, beatsPerBar: 5 }])!.answers.map((a) => a.label), ['3', '4', '5']);
});
