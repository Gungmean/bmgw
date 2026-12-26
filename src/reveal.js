export const RESULT_MS = 10000;
// The first sharp transient in the unmodified 4984.m4a starts at 8.817 s.
export const AUDIO_DELAY_MS = RESULT_MS - 8817;
const HOLD_MS = 1500;

export function revealFrame({ scores, speed = 1 }, elapsed) {
  if (elapsed >= RESULT_MS) return null;
  const low = Math.min(...scores);
  const gap = Math.abs(scores[0] - scores[1]);
  const hasHold = low > 0 && gap > 0;
  const resume = hasHold ? RESULT_MS - 2000 / speed : RESULT_MS;
  const holdStart = hasHold ? resume - HOLD_MS : RESULT_MS;
  const progress = (from, to) => Math.min(1, Math.max(0, (elapsed - from) / (to - from)));
  const shared = Math.floor(low * progress(AUDIO_DELAY_MS, holdStart));
  const lead = Math.floor(gap * progress(hasHold ? resume : AUDIO_DELAY_MS, RESULT_MS));
  return {
    title: elapsed < AUDIO_DELAY_MS,
    holding: elapsed >= holdStart && elapsed < resume,
    scores: scores.map(score => shared + (score > low ? lead : 0)),
  };
}
