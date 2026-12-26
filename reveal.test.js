import test from 'node:test';
import assert from 'node:assert/strict';
import { revealFrame, AUDIO_DELAY_MS, RESULT_MS } from './src/reveal.js';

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
