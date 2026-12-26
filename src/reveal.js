export const RESULT_MS = 10000;
// The first sharp transient in the unmodified 4984.m4a starts at 8.817 s.
export const AUDIO_DELAY_MS = RESULT_MS - 8817;

export function revealFrame({ scores, speed = 1 }, elapsed) {
  if (elapsed >= RESULT_MS) return null;
  const low = Math.min(...scores);
  const gap = Math.abs(scores[0] - scores[1]);
  // Shorten the solo count for close matches. A one-vote lead only appears at impact.
  const soloMs = low === 0 ? RESULT_MS - AUDIO_DELAY_MS : Math.min(4500, 2600 / speed, gap * 120);
  const soloStart = RESULT_MS - soloMs;
  const togetherMs = soloStart - AUDIO_DELAY_MS;
  const shared = togetherMs > 0 ? Math.floor(low * Math.min(1, Math.max(0, elapsed - AUDIO_DELAY_MS) / togetherMs)) : 0;
  const lead = soloMs > 0 ? Math.floor(gap * Math.max(0, elapsed - soloStart) / soloMs) : 0;
  return {
    title: elapsed < AUDIO_DELAY_MS,
    scores: scores.map(score => shared + (score > low ? lead : 0)),
  };
}
