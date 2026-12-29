import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, Check, Clock3, Eye, EyeOff, ExternalLink, LockKeyhole, Maximize, MicVocal, Play, QrCode, RotateCcw, Square, Volume2, VolumeX, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { AUDIO_DELAY_MS, RESULT_MS, revealFrame } from './reveal.js';
import './style.css';

const statusText = { ready: '투표 대기', open: '투표 진행 중', closed: '투표 마감', settling: '마감 · 최종 집계 중' };
const route = location.pathname.replace(/\/+$/, '');

async function timedFetch(url, options = {}, timeout = 7000) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeout);
  options.signal?.addEventListener('abort', abort);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json();
    return { response, data };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

async function api(path, body) {
  const { response, data } = await timedFetch('/api/' + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, path === 'vote' ? 12000 : 7000);
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

function useLive(view = 'vote') {
  const [game, setGame] = useState(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (import.meta.env.VITE_STAGE_TRANSPORT === 'poll') {
      const controller = new AbortController();
      let timer, pending = false, refreshAgain = false;
      function wake() {
        if (pending) refreshAgain = true;
        else refresh();
      }
      async function refresh() {
        if (pending || controller.signal.aborted) return;
        clearTimeout(timer);
        if (view === 'vote' && document.hidden) return;
        pending = true;
        let delay = 1200 + Math.random() * 600;
        try {
          const { response, data } = await timedFetch(`/api/state?view=${view}`, {
            signal: controller.signal, cache: 'no-store',
          }, 5000);
          if (!response.ok) throw new Error('Stage unavailable');
          const age = Math.max(0, Number(response.headers.get('age')) || 0) * 1000;
          if (!controller.signal.aborted) {
            const received = performance.now();
            if (data.phase !== 'open' && data.fastUntil <= data.now) {
              delay = 2200 + Math.random() * 600;
            }
            setGame({ ...data, received, now: data.now + age });
            setConnected(true);
          }
        } catch {
          if (!controller.signal.aborted) setConnected(false);
        } finally {
          pending = false;
          if (!controller.signal.aborted) {
            timer = setTimeout(refresh, refreshAgain ? 0 : view === 'display' ? 350 : delay);
            refreshAgain = false;
          }
        }
      }
      document.addEventListener('visibilitychange', wake);
      window.addEventListener('online', wake);
      window.addEventListener('pageshow', wake);
      window.addEventListener('focus', wake);
      refresh();
      return () => {
        controller.abort();
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', wake);
        window.removeEventListener('online', wake);
        window.removeEventListener('pageshow', wake);
        window.removeEventListener('focus', wake);
      };
    }
    const feed = new EventSource('/api/events');
    feed.onmessage = event => {
      const game = JSON.parse(event.data);
      setGame({ ...game, received: performance.now() });
      setConnected(true);
    };
    feed.onerror = () => setConnected(false);
    return () => feed.close();
  }, [view]);
  return [game, connected];
}

function useSeconds(game) {
  const [clock, setClock] = useState(() => performance.now());
  useEffect(() => {
    if (!game?.endsAt) return;
    const timer = setInterval(() => setClock(performance.now()), 100);
    return () => clearInterval(timer);
  }, [game?.endsAt]);
  if (!game?.endsAt) return game?.phase === 'closed' ? 0 : game?.duration || 0;
  return Math.max(0, Math.ceil((game.endsAt - game.now - Math.max(0, clock - game.received)) / 1000));
}

function outputTime(audio, now) {
  const output = audio.getOutputTimestamp?.();
  if (output?.contextTime > 0 && Math.abs(now - output.performanceTime) < 200) {
    return output.contextTime + (now - output.performanceTime) / 1000;
  }
  return audio.currentTime - (audio.outputLatency || 0);
}

function useReveal(game, reveal) {
  const [clock, setClock] = useState(null);
  // One fixed timeline per reveal. Repeated polls must not restart the soundtrack.
  const start = useMemo(() => {
    if (!reveal) return null;
    const age = game.now - reveal.at;
    // Give a fresh cue ten full seconds on screen. Rejoin older reveals in progress.
    return age < 1000 ? game.received : game.received - age;
  }, [reveal?.at]);
  const offset = reveal?.audioOffset ?? 0;
  const sound = useRevealSound(start, offset);
  const playback = sound.playback;
  useEffect(() => {
    if (start == null || performance.now() >= start + RESULT_MS) return;
    let frame;
    let elapsed = 0;
    let lastProgress = performance.now();
    let lastAudioTime = -1;
    function tick() {
      const now = performance.now();
      const track = playback.current;
      let position = now - start;
      if (track && track.audio.state === 'running') {
        const audio = track.audio;
        if (audio.currentTime !== lastAudioTime) {
          lastProgress = now;
          lastAudioTime = audio.currentTime;
        }
        // Fall back only if the audio clock stops advancing.
        if (now - lastProgress < 1000) {
          position = (outputTime(audio, now) - track.target) * 1000 + AUDIO_DELAY_MS + offset;
        }
      }
      elapsed = Math.max(elapsed, position);
      setClock({ start, elapsed });
      if (elapsed < RESULT_MS) frame = requestAnimationFrame(tick);
    }
    tick();
    return () => cancelAnimationFrame(frame);
  }, [start, playback, offset]);

  const elapsed = clock?.start === start ? clock.elapsed : performance.now() - start;
  const frame = reveal && revealFrame(reveal, elapsed);
  return { frame, sound };
}

function useRevealSound(start, offset) {
  const context = useRef(null);
  const playback = useRef(null);
  const [running, setRunning] = useState(false);
  const [buffer, setBuffer] = useState(null);
  const [failed, setFailed] = useState(false);
  const [muted, setMuted] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let audio;
    try {
      audio = new AudioContext({ sampleRate: 48000 });
    } catch {
      setFailed(true);
      return;
    }
    context.current = audio;
    audio.onstatechange = () => setRunning(audio.state === 'running');
    audio.onstatechange();
    fetch('/4984.m4a', { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw Error('Audio unavailable');
        return response.arrayBuffer();
      })
      .then(data => audio.decodeAudioData(data))
      .then(data => { if (!controller.signal.aborted) setBuffer(data); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      audio.onstatechange = null;
      context.current = null;
      audio.close();
    };
  }, []);

  const enabled = running && !muted && !failed;
  function unlock() {
    if (!muted && !running) context.current?.resume().catch(() => setFailed(true));
  }
  function toggle() {
    setMuted(enabled);
    if (!enabled) context.current?.resume().catch(() => setFailed(true));
  }
  useEffect(() => {
    if (!enabled || !buffer || start == null) return;
    const audio = context.current;
    const now = performance.now();
    if (now >= start + RESULT_MS) return;
    const target = outputTime(audio, now) + (start + AUDIO_DELAY_MS + offset - now) / 1000;
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(audio.destination);
    const when = Math.max(audio.currentTime, target);
    source.start(when, when - target);
    playback.current = { audio, target };
    return () => {
      playback.current = null;
      source.stop();
      source.disconnect();
    };
  }, [enabled, buffer, start, offset]);
  return { enabled, unlock, toggle, failed, playback, ready: !!buffer };
}

const timerText = seconds => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

function Brand() {
  return <div className="brand"><span className="brand-mark"><MicVocal size={19} /></span><span>가면의 무대</span></div>;
}

function Status({ phase, connected = true }) {
  return <span className={`status ${connected ? phase : 'offline'}`}><i />{connected ? statusText[phase] : '연결 확인 중'}</span>;
}

function QR({ url, size = 150 }) {
  return <div className="qr"><QRCodeSVG value={url} size={size} marginSize={3} aria-label="관객 투표 QR 코드" /></div>;
}

function VoteLights({ total, choices, shownScores, rehearsal }) {
  const rehearsalChoices = useMemo(() => {
    if (!rehearsal) return null;
    const [left, right] = rehearsal.scores;
    const paired = Math.min(left, right) * 2;
    return Array.from({ length: left + right }, (_, index) => index < paired ? index % 2 : Number(right > left));
  }, [rehearsal]);
  const colors = rehearsalChoices || choices;
  const lit = rehearsalChoices?.length ?? total;
  const remaining = shownScores ? [...shownScores] : [0, 0];
  const slots = Math.max(450, Math.ceil(lit / 90) * 90);

  return <div className={`vote-lights${slots > 900 ? ' dense' : ''}`} role="img" aria-label={`접수된 투표 ${lit}표`}>
    {Array.from({ length: slots }, (_, index) => {
      const choice = colors?.[index];
      const color = choice != null && remaining[choice] > 0 ? (choice === 0 ? 'red' : 'blue') : '';
      if (color) remaining[choice]--;
      const phase = index < lit ? ` lit ${color || 'white'}` : '';
      return <i key={index} aria-hidden="true" className={`vote-light${phase}`} style={{ '--light-delay': `${index % 6 * 12}ms` }} />;
    })}
  </div>;
}

function Display() {
  const [game, connected] = useLive('display');
  const [localQR, setLocalQR] = useState(null);
  const [fullError, setFullError] = useState('');
  const seconds = useSeconds(game);
  const { contestants = [], scores, phase, visible, name, voteUrl, rehearsal } = game || {};
  const { frame: reveal, sound } = useReveal(game, rehearsal || game?.reveal);
  const scoreVisible = visible || !!rehearsal;
  const shownScores = reveal?.scores || rehearsal?.scores || scores;
  const finalCountdown = phase === 'open' && seconds > 0 && seconds <= 5;
  const qrKey = [game?.attempt, game?.qr?.id, phase === 'closed', visible, rehearsal?.at].join('/');
  const qrAllowed = !reveal && phase !== 'settling' && (phase !== 'open' || seconds > 5);
  const showQR = qrAllowed && (localQR?.key === qrKey ? localQR.show : game?.qr?.show);
  function setShowQR(show) {
    setLocalQR({ key: qrKey, show });
    // A signed-in projection browser can also update the remote controls.
    api('admin').then(admin => {
      if (admin.attempt === game.attempt && admin.qr?.id === game.qr?.id) {
        return api('admin', { action: 'qr', show, attempt: admin.attempt, revision: admin.revision });
      }
    }).catch(() => { /* Public displays retain their local controls. */ });
  }
  useEffect(() => {
    if (!showQR) return;
    const close = event => { if (event.key === 'Escape') setShowQR(false); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [showQR, qrKey]);
  useEffect(() => {
    if (!qrAllowed) setLocalQR(null);
  }, [qrAllowed]);
  async function fullscreen() {
    sound.unlock();
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
      setFullError('');
    } catch {
      setFullError('이 브라우저에서는 전체 화면을 열 수 없어요.');
    }
  }
  return <div className={scoreVisible && !reveal ? "display result-shown" : "display"} data-ratio={game?.displayRatio}>
    <VoteLights key={game?.attempt} total={game?.voteTotal ?? 0} choices={game?.voteSides}
      shownScores={scoreVisible ? shownScores : null} rehearsal={rehearsal} />
    <header className="stage-header">
      <div className="stage-tools">
        <button onClick={sound.toggle} disabled={sound.failed} aria-label="공개 음악" aria-pressed={sound.enabled}>
          {sound.enabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
          <span>{sound.failed ? "음원 오류" : !sound.enabled ? "소리 켜기" : sound.ready ? "소리 켜짐" : "음원 준비 중"}</span>
        </button>
        <button onClick={() => { sound.unlock(); setShowQR(true); }} disabled={!game || !qrAllowed}><QrCode size={18} /> <span>투표 QR</span></button>
        <button onClick={fullscreen} aria-label="전체 화면 전환"><Maximize size={18} /></button>
      </div>
    </header>
    {fullError && <p className="stage-error" role="status">{fullError}</p>}
    <main className="stage">
      <div className="stage-heading">
        <span className="stage-index">{rehearsal ? '예시 투표수 · 리허설' : game ? `대결 0${game.active + 1} / 03` : '대결 연결 중'}</span>
        <h1>{name || '가면의 무대'}</h1>
      </div>
      <div className="duel">
        {[0, 1].map(index => {
          const candidate = contestants[index];
          const winning = !reveal && scoreVisible && (phase === 'closed' || rehearsal) && shownScores?.[index] > shownScores?.[1 - index];
          return <article key={index} className={`stage-card side-${index}${winning ? ' winning' : ''}`}>
            <div className="stage-score">
              <h2>{candidate?.name || '대결 대기'}</h2>
              <div className={reveal?.holding ? 'score holding' : 'score'} aria-label={scoreVisible ? `${shownScores?.[index] ?? 0}표` : '득표수 비공개'}>
                {scoreVisible ? <>{shownScores?.[index] ?? 0}<small>표</small></> : <span className="hidden-score">‒‒</span>}
              </div>
            </div>
          </article>;
        })}
        <div className="versus" aria-hidden="true">VS</div>
      </div>
      <div className="stage-footer">
        <Status phase={phase} connected={connected} />
        <div className={`stage-timer ${phase === 'open' && seconds <= 5 ? 'urgent' : ''}`} aria-label="투표 시간">
          <Clock3 size={22} /><strong>{timerText(seconds)}</strong>
        </div>
        <div className="stage-progress"><i style={{ width: `${game ? seconds / game.duration * 100 : 0}%` }} /></div>
      </div>
    </main>
    {finalCountdown && <div className="stage-countdown" role="timer" aria-label={`투표 마감까지 ${seconds}초`}>
      <div className="countdown-face">
        <span>투표 마감까지</span>
        <strong key={seconds}>{seconds}</strong>
      </div>
    </div>}
    {reveal?.title && !finalCountdown && <div className="score-announcement" role="status">
      <strong>투표수 공개!</strong>
    </div>}
    {showQR && voteUrl && <div className="modal-backdrop" onClick={() => setShowQR(false)}>
      <section className="qr-dialog" role="dialog" aria-modal="true" aria-labelledby="qr-title" onClick={event => event.stopPropagation()}>
        <button className="dialog-close" onClick={() => setShowQR(false)} aria-label="닫기" autoFocus><X /></button>
        <h2 id="qr-title">휴대폰으로 투표하기</h2>
        <QR url={voteUrl} size={265} /><a href={voteUrl}>{voteUrl}</a>
      </section>
    </div>}
  </div>;
}

function Vote() {
  const [game, connected] = useLive();
  const seconds = useSeconds(game);
  const [choice, setChoice] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempt = game?.attempt;
  const submission = useRef(null);
  useEffect(() => {
    submission.current = null;
    setBusy(false);
    setChoice(null);
    setReceipt(null);
    setError('');
  }, [attempt]);
  const lookup = () => api('voter?attempt=' + encodeURIComponent(attempt));
  useEffect(() => {
    if (!attempt || !connected) return;
    let active = true;
    let retry;
    const load = () => lookup().then(data => {
      if (!active) return;
      if (data.attempt !== attempt) throw new Error('Round changed');
      setReceipt(previous => previous?.attempt === attempt && previous.selection ? previous : data);
    }).catch(() => {
      if (active) retry = setTimeout(load, 700 + Math.random() * 800);
    });
    load();
    return () => { active = false; clearTimeout(retry); };
  }, [attempt, connected]);
  const ready = !!attempt && receipt?.attempt === attempt;
  const submitted = ready && receipt.selection;
  const open = connected && game?.phase === 'open' && seconds > 0;
  async function submit(event) {
    event.preventDefault();
    if (!open || !ready || !choice || submitted || busy) return;
    const token = submission.current = Symbol();
    setBusy(true);
    setError('');
    try {
      for (let i = 0; i < 2 && token === submission.current; i++) {
        try {
          const data = await api('vote', { attempt, candidate: choice });
          if (token === submission.current) setReceipt(data);
          return;
        } catch (error) {
          if (token !== submission.current) return;
          if (error.status === 400 || error.status === 409) {
            setError(error.message);
            return;
          }
          const data = await lookup().catch(() => null);
          if (token !== submission.current) return;
          if (data?.attempt === attempt && data.selection) {
            setReceipt(data);
            return;
          }
          if (i === 1) setError('접수를 확인하지 못했어요. 연결 후 다시 제출해 주세요.');
        }
      }
    } finally {
      if (token === submission.current) setBusy(false);
    }
  }
  return <main className="vote-page">
    <form className="vote-form" onSubmit={submit}>
      <fieldset className="vote-options" disabled={!open || !ready || !!submitted || busy} aria-label="투표할 후보">
        {(game?.contestants || [null, null]).map((candidate, index) => {
          const selected = !!candidate && (submitted || choice) === candidate.id;
          return <label key={index} className={`vote-option side-${index} ${selected ? 'selected' : ''}`}>
            <input type="radio" name="candidate" value={candidate?.id || ''} checked={selected}
              disabled={!candidate} onChange={() => setChoice(candidate?.id)} />
            <span className="vote-caption">{candidate?.name || '대결 대기'}<i aria-hidden="true">{selected && <Check size={14} />}</i></span>
          </label>;
        })}
      </fieldset>
      <button className="vote-submit" type="submit" disabled={!open || !ready || !choice || !!submitted || busy}>
        {submitted ? <><Check size={19} /> 제출 완료</> : busy ? '제출 중' : !connected || !ready ? '연결 확인 중' : open ? '제출' : game?.phase !== 'ready' ? '투표 마감' : '투표 시작 대기'}
      </button>
      {error && !submitted && <p className="error" role="alert">{error}</p>}
    </form>
  </main>;
}

const backupLabels = { reset: '초기화', revote: '재투표', next: '다음 대결', restore: '복원' };
function exportResults(game) {
  const rows = game.rounds.map((round, i) => {
    const scores = i === game.active ? game.scores : round.scores;
    return [round.name, statusText[round.phase], ...round.contestants.flatMap((c, j) => [c?.name, scores?.[j]]), round.winner?.name];
  });
  const csv = ['대결,상태,왼쪽,득표,오른쪽,득표,승자', ...rows.map(row => row.join(','))].join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  link.download = '투표결과-' + game.now + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

function Admin() {
  const [game, setGame] = useState(null);
  const [locked, setLocked] = useState(false);
  const [code, setCode] = useState('');
  const [seconds, setSeconds] = useState(20);
  const [example, setExample] = useState(['241', '159']);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const timeLeft = useSeconds(game);
  const [online, setOnline] = useState(true);
  const update = data => {
    const received = performance.now();
    setOnline(true);
    setGame(previous => previous?.now > data.now ? previous : { ...data, received });
  };
  useEffect(() => {
    let active = true;
    let timer;
    async function refresh() {
      try {
        const data = await api('admin');
        if (active) { update(data); setLocked(false); }
      } catch (error) {
        if (active) setOnline(false);
        if (active && error.status === 401) { setLocked(true); setGame(null); }
      } finally {
        if (active) timer = setTimeout(refresh, 650);
      }
    }
    refresh();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (game?.attempt) setSeconds(game.duration);
  }, [game?.attempt, game?.duration]);
  async function login(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try { update(await api('login', { code })); setLocked(false); setCode(''); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  async function action(action, options = {}) {
    if (busy || !online) return;
    if (action === 'revote' && !confirm('현재 대결의 결과를 무효로 하고 다시 투표할까요? 이전 대결은 유지됩니다.')) return;
    if (action === 'reset' && !confirm('현재 진행 상황을 자동 저장하고 전체 대결을 초기화할까요?')) return;
    if (action === 'restore' && !confirm('선택한 시점으로 대진과 집계를 되돌릴까요? 강당에는 결과가 숨겨집니다.')) return;
    setBusy(true);
    setError('');
    try {
      update(await api('admin', { action, seconds: Number(seconds), attempt: game.attempt,
        revision: game.revision, confirmed: ['revote', 'restore'].includes(action),
        ...(action === 'rehearse' && { scores: example.map(Number) }), ...options }));
    }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  if (!game || locked) return <div className="admin-page">
    <header className="admin-header"><Brand /><a href="/display">강당 화면 <ExternalLink size={15} /></a></header>
    <main className="login-panel">
      <LockKeyhole size={23} />
      <h1>관리자 로그인</h1>
      <p>{locked ? '서버를 실행한 터미널의 관리자 코드를 입력하세요.' : '서버에 연결하는 중이에요.'}</p>
      {locked && <form onSubmit={login}>
        <label htmlFor="admin-code">관리자 코드</label>
        <input id="admin-code" type="password" value={code} onChange={event => setCode(event.target.value)} required />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>로그인 <ArrowRight size={17} /></button>
      </form>}
    </main>
  </div>;

  const { phase, scores, contestants, visible, name, rounds, winner, voteUrl, rehearsal, revealSpeed } = game;
  const total = scores.reduce((sum, score) => sum + score, 0);
  const finished = phase === 'closed';
  const counting = phase === 'settling';
  return <div className="admin-page">
    <header className="admin-header">
      <Brand /><nav><a href="/vote" target="_blank" rel="noreferrer">투표 화면 <ExternalLink size={15} /></a><a href="/display" target="_blank" rel="noreferrer">강당 화면 <ExternalLink size={15} /></a></nav>
    </header>
    <main className="admin-main" data-ui>
      <div className="admin-title"><h1>대결 운영</h1><button className="muted-button" onClick={() => action('reset')} disabled={busy || phase === 'open' || counting || !online}><RotateCcw size={15} /> 전체 초기화</button></div>
      <div className="admin-grid">
        <div className="admin-stack">
          <section className="admin-panel control-panel">
            <div className="panel-title"><h2>{name}</h2><Status phase={phase} connected={online} /></div>
            <div className="admin-actions">
              <button className={game.qr?.show ? '' : 'primary'} disabled={busy || !online || counting || (rehearsal ?? game.reveal)?.at > game.now - RESULT_MS || (phase === 'open' && timeLeft <= 5)}
                onClick={() => action('qr', { show: true })}><QrCode size={17} />강당 QR 띄우기</button>
              <button disabled={busy || !online || counting} onClick={() => action('qr', { show: false })}><X size={17} />강당 QR 닫기</button>
            </div>
            <div className="metrics"><div><span>현재 집계</span><strong>{total}<small>표</small></strong></div><div><span>남은 시간</span><strong>{timerText(timeLeft)}</strong></div><div><span>강당 득표수</span><strong>{rehearsal ? '예시 공개' : visible ? '공개' : '숨김'}</strong></div></div>
            <div className="admin-candidates">{contestants.map((candidate, index) => <div className="admin-candidate" key={index}>
              <strong>{candidate?.name || '대결 대기'}</strong><span>{scores[index]}표</span>
            </div>)}</div>
            {finished && <p className="result-line">{winner ? `${game.active === 2 ? '우승' : '결승 진출'} · ${winner.name}` : total ? '동점이에요. 재투표할 수 있어요.' : '접수된 표가 없어요. 다시 투표를 열 수 있어요.'}</p>}
            {error && <p className="error" role="alert">{error}</p>}
            {phase === 'ready' && <p className="result-line">{game.fastUntil > game.now
              ? (game.fastUntil - game.now > 44000 ? '관객 화면을 동기화하고 있어요. 잠시 기다려 주세요.' : '빠른 갱신 중 · 지금 투표를 시작하세요.')
              : '관객 화면은 자동으로 갱신됩니다. 더 빠른 전환을 원하면 동기화를 누르세요. 권장 투표 시간은 40초입니다.'}</p>}
            <p className="result-line">강당에서 소리가 늦게 들리면 앞당기세요. 다음 예시와 실제 공개부터 적용됩니다.</p>
            <div className="admin-actions">
              <label className="time-input">강당 화면 비율
                <select value={game.displayRatio ?? 'auto'} disabled={busy || counting || !online}
                  onChange={event => action('displayRatio', { ratio: event.target.value })}>
                  <option value="auto">화면에 맞춤</option>
                  <option value="4:3">4:3</option>
                </select>
              </label>
              <label className="time-input">소리 타이밍
                <select value={game.audioOffset ?? 0} disabled={busy || counting} onChange={event => action('audioOffset', { ms: Number(event.target.value) })}>
                  {Array.from({ length: 21 }, (_, i) => (i - 10) * 50).map(ms =>
                    <option key={ms} value={ms}>{ms === 0 ? '기본 (0초)' : `${(Math.abs(ms) / 1000).toFixed(2)}초 ${ms < 0 ? '앞당김' : '늦춤'}`}</option>)}
                </select>
              </label>
              <label className="time-input">막판 집계 속도
                <select value={revealSpeed ?? 1} disabled={busy || counting} onChange={event => action('revealSpeed', { speed: Number(event.target.value) })}>
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map(speed => <option key={speed} value={speed}>{speed}배</option>)}
                </select>
              </label>
              {phase === 'ready' && <><label className="time-input">투표 시간 <input type="number" value={seconds} min="5" max="180" onChange={event => setSeconds(event.target.value)} /> 초</label><button className="primary" onClick={() => action('start')} disabled={busy}><Play size={16} /> 투표 시작</button></>}
              {phase === 'ready' && <button disabled={busy || game.fastUntil > game.now} onClick={() => action('prepare')}>관객 화면 동기화</button>}
              {phase === 'open' && game.duration <= 165 && <button onClick={() => action('extend')} disabled={busy}>15초 연장</button>}
              {phase === 'open' && <button className="primary" onClick={() => action('close')} disabled={busy}><Square size={15} /> 지금 마감</button>}
              {finished && !rehearsal && <button onClick={() => action('visibility')} disabled={busy}>{visible ? <EyeOff size={17} /> : <Eye size={17} />}{visible ? '투표수 숨기기' : '투표수 공개'}</button>}
              {finished && !rehearsal && <button onClick={() => action('revote')} disabled={busy}><RotateCcw size={16} /> 재투표 준비</button>}
              {finished && !rehearsal && winner && game.active < 2 && <button className="primary" onClick={() => action('next')} disabled={busy || !visible}>다음 대결 <ArrowRight size={17} /></button>}
            </div>
          </section>
          <section className="admin-panel rehearsal">
            <h2>예시 투표수</h2>
            <p>{phase === 'open' || counting ? '투표 마감 후 예시를 공개할 수 있어요.' : '강당 화면에서 공개 연출을 미리 볼 수 있어요. 실제 집계에는 반영되지 않아요.'}</p>
            <form onSubmit={event => { event.preventDefault(); action('rehearse'); }}>
              <div className="rehearsal-fields">
                {contestants.map((candidate, index) => <label key={index}>
                  {candidate?.name || `후보 ${index + 1}`}
                  <input type="number" min="0" max="999" step="1" required value={example[index]}
                    disabled={phase === 'open' || counting} onChange={event => setExample(values => values.map((value, position) => position === index ? event.target.value : value))} />
                </label>)}
              </div>
              <div className="admin-actions">
                <button type="submit" disabled={busy || phase === 'open' || counting}><Eye size={17} /> 예시 투표수 공개</button>
                {rehearsal && <button type="button" onClick={() => action('endRehearsal')} disabled={busy}><Square size={15} /> 예시 종료</button>}
              </div>
            </form>
          </section>
          <section className="admin-panel schedule">
            <h2>대진표</h2>
            {rounds.map((round, index) => <div className={index === game.active ? 'current-match' : ''} key={round.name}>
              <strong>{round.name}</strong><span>{round.contestants.map(candidate => candidate?.name || '준결승 승자').join('  /  ')}</span><small>{round.winner ? `${round.winner.name} 승` : index === game.active ? statusText[phase] : '대기'}</small>
            </div>)}
          </section>
          <section className="admin-panel rehearsal">
            <div className="panel-title"><h2>결과 저장 및 복원</h2>
              <button disabled={!online || counting} onClick={() => exportResults(game)}>CSV 저장</button>
            </div>
            <p>초기화, 재투표, 다음 대결, 복원 직전의 기록을 최근 8개까지 보관합니다. 투표를 마감한 뒤 복원할 수 있어요.</p>
            <div className="admin-actions">
              {game.history?.map(item => <button key={item.id} disabled={!online || busy || phase === 'open' || counting}
                onClick={() => action('restore', { id: item.id })}>
                {new Date(item.at).toLocaleTimeString('ko-KR')} · {item.name} {item.scores?.join(' 대 ')} · {backupLabels[item.action]} 전 복원
              </button>)}
            </div>
          </section>
        </div>
        <aside className="admin-panel admin-qr"><h2>관객 투표 QR</h2><QR url={voteUrl} size={176} /><a href={voteUrl} target="_blank" rel="noreferrer">{voteUrl}<ExternalLink size={14} /></a></aside>
      </div>
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(route === '/admin' ? <Admin /> : route === '/vote' ? <Vote /> : <Display />);
