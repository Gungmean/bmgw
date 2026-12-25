import { randomUUID } from 'node:crypto';
import { candidates, matches } from './candidates.js';

export function freshState() {
  return {
    active: 0, durations: [20, 20, 20], revealSpeed: 1,
    rounds: matches.map(match => ({
      attempt: randomUUID(), phase: 'ready', visible: false, winner: null, endsAt: null,
      contestants: match.sides || [null, null],
    })),
  };
}

export const currentRound = state => state.rounds[state.active];
export const roundSides = (state, index = state.active) =>
  matches[index].sides || state.rounds.slice(0, 2).map(round => round.winner);
const roundContestants = (state, index) => roundSides(state, index).map(id => candidates[id] || null);

export function closeRound(state, scores) {
  const round = currentRound(state);
  const [left, right] = roundSides(state);
  round.phase = 'closed';
  round.endsAt = null;
  round.winner = scores[0] === scores[1] ? null : scores[0] > scores[1] ? left : right;
}

export function commandConflict(state, body) {
  const round = currentRound(state);
  if (body.attempt !== round.attempt || body.revision !== (state.revision ?? 0))
    return '대결 상태가 바뀌었어요. 최신 화면을 확인하고 다시 시도하세요.';
  if (body.action === 'reset' && round.phase === 'open') return '먼저 투표를 마감하세요.';
  if (body.action === 'revote' && round.winner && body.confirmed !== true) return '재투표 여부를 확인하세요.';
  return null;
}

export function applyCommand(state, body, scores, now) {
  const round = currentRound(state);
  switch (body.action) {
    case 'start':
      if (round.phase !== 'ready' || !roundSides(state).every(Boolean)) break;
      if (!Number.isInteger(body.seconds) || body.seconds < 5 || body.seconds > 180) return '시간은 5~180초로 설정하세요.';
      state.durations[state.active] = body.seconds;
      round.contestants = roundSides(state);
      Object.assign(round, { phase: 'open', endsAt: now + body.seconds * 1000, rehearsal: null });
      return null;
    case 'close':
      if (round.phase !== 'open') break;
      closeRound(state, scores);
      return null;
    case 'visibility':
      if (round.phase !== 'closed' || round.rehearsal) break;
      round.rehearsal = null;
      round.visible = !round.visible;
      round.reveal = round.visible ? { at: now, speed: state.revealSpeed ?? 1, scores } : null;
      return null;
    case 'revealSpeed':
      if (!Number.isFinite(body.speed) || body.speed < 0.5 || body.speed > 2) return '공개 연출 속도는 0.5~2배로 설정하세요.';
      state.revealSpeed = body.speed;
      return null;
    case 'rehearse':
      if (round.phase === 'open' || !roundSides(state).every(Boolean)) break;
      if (!Array.isArray(body.scores) || body.scores.length !== 2 ||
          !body.scores.every(score => Number.isInteger(score) && score >= 0 && score <= 999)) {
        return '예시 투표수는 후보별로 0~999표를 입력하세요.';
      }
      round.rehearsal = { at: now, speed: state.revealSpeed ?? 1, scores: body.scores };
      return null;
    case 'endRehearsal':
      round.rehearsal = null;
      return null;
    case 'next':
      if (round.rehearsal || !round.winner || !round.visible || state.active >= matches.length - 1) break;
      state.active++;
      return null;
    case 'revote':
      if (round.phase !== 'closed' || round.rehearsal) break;
      Object.assign(round, { attempt: randomUUID(), phase: 'ready', winner: null, endsAt: null, visible: false, rehearsal: null, reveal: null });
      return null;
  }
  return '현재 대결에서는 이 작업을 진행할 수 없어요.';
}

export function stageSnapshot(state, { scores, voteTotal, voteSides, now, voteUrl, admin, showDisplay = true }) {
  const round = currentRound(state);
  return {
    active: state.active, attempt: round.attempt, name: matches[state.active].name, phase: round.phase,
    visible: round.visible, endsAt: round.endsAt, duration: state.durations[state.active], now,
    contestants: roundContestants(state, state.active), scores: admin || round.visible && showDisplay ? scores : null,
    voteTotal, voteUrl,
    ...(showDisplay && !admin && round.visible && { voteSides }),
    reveal: showDisplay && round.visible ? round.reveal || null : null,
    rehearsal: showDisplay ? round.rehearsal || null : null,
    ...(admin && {
      revision: state.revision ?? 0,
      revealSpeed: state.revealSpeed ?? 1,
      rounds: state.rounds.map((item, index) => ({
        name: matches[index].name, phase: item.phase, contestants: roundContestants(state, index),
        winner: candidates[item.winner] || null,
      })),
      winner: candidates[round.winner] || null,
    }),
  };
}
