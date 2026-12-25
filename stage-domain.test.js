import test from 'node:test';
import assert from 'node:assert/strict';
import { freshState, currentRound, commandConflict, applyCommand, roundSides, stageSnapshot } from './stage-domain.js';

function tournament() {
  const state = freshState();
  const request = (action, options) => ({
    attempt: currentRound(state).attempt, revision: state.revision ?? 0, action, seconds: 20, ...options,
  });
  const send = (body, scores = [241, 159]) => {
    const error = commandConflict(state, body) || applyCommand(state, body, scores, Date.now());
    if (!error) state.revision = (state.revision ?? 0) + 1;
    return error;
  };
  return { state, request, send, run: action => assert.equal(send(request(action)), null) };
}

test('open ballots stay hidden and a duplicate reveal cannot hide them again', () => {
  const { state, request, run, send } = tournament();
  run('start');
  for (const action of ['visibility', 'reset', 'next', 'revote', 'rehearse']) assert.ok(send(request(action)));
  run('close');
  const hidden = stageSnapshot(state, { scores: [241, 159], voteSides: [0, 1] });
  assert.equal(hidden.scores, null);
  assert.equal(hidden.voteSides, undefined);
  const reveal = request('visibility');
  assert.equal(send(reveal), null);
  assert.ok(send(reveal));
  assert.equal(currentRound(state).visible, true);
});

test('redoing the final preserves both semifinal winners and invalidates the old attempt', () => {
  const { state, request, run, send } = tournament();
  for (let i = 0; i < 2; i++) ['start', 'close', 'visibility', 'next'].forEach(run);
  const sides = roundSides(state);
  assert.ok(sides.every(Boolean));
  run('start');
  run('close');
  const old = request('revote');
  assert.ok(send(old));
  assert.equal(send(request('revote', { confirmed: true })), null);
  assert.notEqual(currentRound(state).attempt, old.attempt);
  assert.deepEqual(roundSides(state), sides);
  assert.equal(currentRound(state).winner, null);
  assert.equal(currentRound(state).phase, 'ready');
  assert.ok(send({ ...request('start'), attempt: old.attempt }));
});

test('ties and empty ballots cannot advance', () => {
  for (const count of [0, 200]) {
    const { request, run, send } = tournament();
    run('start');
    assert.equal(send(request('close'), [count, count]), null);
    assert.equal(send(request('visibility'), [count, count]), null);
    assert.ok(send(request('next')));
    run('revote');
  }
});
