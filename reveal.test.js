import test from 'node:test';
import assert from 'node:assert/strict';
import { revealFrame, AUDIO_DELAY_MS, RESULT_MS } from './src/reveal.js';

test('both scores hold for 1.5 seconds before the final count', () => {
  for (const speed of [0.5, 1, 2]) {
    const reveal = { scores: [159, 241], speed };
    const resume = 10000 - 2000 / speed;
    assert.equal(revealFrame(reveal, resume - 1501).holding, false);
    for (const ms of [resume - 1500, resume - 750, resume - 1]) {
      assert.equal(revealFrame(reveal, ms).holding, true);
      assert.deepEqual(revealFrame(reveal, ms).scores, [159, 159]);
    }
    assert.equal(revealFrame(reveal, resume).holding, false);
    assert.deepEqual(revealFrame(reveal, (resume + 10000) / 2).scores, [159, 200]);
  }
});

test('the unmodified impact and the score finish together at ten seconds', () => {
  assert.equal(AUDIO_DELAY_MS + 8817, 10000);
  assert.equal(RESULT_MS, 10000);
  for (const speed of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
    for (const scores of [[241,159],[199,201],[10,11],[0,400],[400,0],[200,200],[0,0]]) {
      const reveal = { scores, speed };
      assert.equal(revealFrame(reveal, 0).title, true);
      assert.equal(revealFrame(reveal, AUDIO_DELAY_MS).title, false);
      let previous = [0,0];
      for (let ms = 0; ms < RESULT_MS; ms += 17) {
        const frame = revealFrame(reveal, ms);
        assert.ok(frame.scores.every((value, i) => previous[i] <= value && value <= scores[i]));
        if (frame.scores[0] !== frame.scores[1]) assert.equal(Math.min(...frame.scores), Math.min(...scores));
        previous = frame.scores;
      }
      if (Math.max(...scores)) assert.notDeepEqual(revealFrame(reveal, 9999.99).scores, scores);
      assert.equal(revealFrame(reveal, 10000), null);
    }
  }
});
