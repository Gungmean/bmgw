import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { changeStage, retainedAttempts, closeRound, currentRound, freshState, roundSides, stageSnapshot } from './stage-domain.js';

const port = Number(process.env.PORT || 5173);
const adminCode = process.env.ADMIN_LOGIN_CODE || process.env.ADMIN_CODE ||
  (existsSync('.data/vercel-admin-code.txt') && readFileSync('.data/vercel-admin-code.txt', 'utf8').trim()) ||
  randomBytes(6).toString('hex');
const adminSession = randomBytes(32).toString('hex');
const lanIp = Object.values(networkInterfaces()).flat().find(ip => ip.family === 'IPv4' && !ip.internal && !ip.address.startsWith('169.254.'))?.address;
const lanUrl = lanIp && `http://${lanIp}:${port}`;
const voteUrl = (process.env.PUBLIC_ORIGIN || lanUrl || `http://localhost:${port}`).replace(/\/$/, '') + '/vote';
const databasePath = process.env.DB_PATH || '.data/stage.sqlite';
mkdirSync(resolve(databasePath, '..'), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS event (id INTEGER PRIMARY KEY, state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS votes (
    attempt TEXT NOT NULL,
    voter TEXT NOT NULL,
    candidate TEXT NOT NULL,
    PRIMARY KEY (attempt, voter)
  );
`);

let state = JSON.parse(db.prepare('SELECT state FROM event WHERE id = 1').get()?.state || 'null') || freshState();
const save = db.prepare('INSERT OR REPLACE INTO event VALUES (1, ?)');
const countVotes = db.prepare('SELECT candidate, count(*) AS total FROM votes WHERE attempt = ? GROUP BY candidate');
const countAllVotes = db.prepare('SELECT count(*) AS total FROM votes WHERE attempt = ?');
const orderedVotes = db.prepare('SELECT candidate FROM votes WHERE attempt = ? ORDER BY rowid');
const insertVote = db.prepare('INSERT OR IGNORE INTO votes VALUES (?, ?, ?)');
const getVote = db.prepare('SELECT candidate FROM votes WHERE attempt = ? AND voter = ?');
const clients = new Set();
let deadline;
let pendingBroadcast;
const current = () => currentRound(state);
const scoresFor = round => {
  const counts = Object.fromEntries(countVotes.all(round.attempt).map(row => [row.candidate, row.total]));
  return roundSides(state).map(id => counts[id] || 0);
};

function snapshot(admin = false) {
  const round = current();
  const scores = admin || round.visible ? scoresFor(round) : null;
  const voteTotal = scores ? scores[0] + scores[1] : countAllVotes.get(round.attempt).total;
  const voteSides = !admin && round.visible
    ? orderedVotes.all(round.attempt).map(vote => Number(vote.candidate === roundSides(state)[1]))
    : undefined;
  return stageSnapshot(state, { scores, voteTotal, voteSides, now: Date.now(), voteUrl, admin });
}

function broadcast() {
  clearTimeout(pendingBroadcast);
  pendingBroadcast = null;
  if (!clients.size) return;
  const frame = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const client of clients) {
    if (client.writableLength > 64_000) client.destroy();
    else client.write(frame);
  }
}

function persist() {
  save.run(JSON.stringify(state));
  broadcast();
}

function closeVote() {
  clearTimeout(deadline);
  closeRound(state, scoresFor(current()));
  persist();
}

function expireVote() {
  if (current().phase === 'open' && Date.now() >= current().endsAt) closeVote();
}

function scheduleDeadline() {
  clearTimeout(deadline);
  if (current().phase === 'open') deadline = setTimeout(expireVote, Math.max(0, current().endsAt - Date.now()));
}

function command(body) {
  const next = structuredClone(state);
  const error = changeStage(next, body, scoresFor(current()), Date.now());
  if (error) return error;
  db.exec('BEGIN IMMEDIATE');
  try {
    save.run(JSON.stringify(next));
    if (['reset', 'restore', 'revote', 'next'].includes(body.action)) {
      const ids = retainedAttempts(next);
      db.prepare('DELETE FROM votes WHERE attempt NOT IN (' + ids.map(() => '?').join(',') + ')').run(...ids);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  state = next;
  scheduleDeadline();
  broadcast();
  return null;
}

const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
const cookie = (req, name) => req.headers.cookie?.match(new RegExp(`(?:^|; )${name}=([^;]*)`))?.[1];
const authorized = req => cookie(req, 'stage_admin') === adminSession;
const setCookie = (res, name, value) => res.setHeader('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`);

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2048) throw new Error('Request too large');
  }
  return JSON.parse(body);
}

const vite = process.argv.includes('--dev')
  ? await (await import('vite')).createServer({
    server: { middlewareMode: true, fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.data/**', '**/server.mjs'] } },
  })
  : null;
const dist = resolve('dist');
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2', '.m4a': 'audio/mp4' };

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (!path.startsWith('/api/')) {
    if (vite) return vite.middlewares(req, res);
    const isPage = ['/', '/display', '/vote', '/admin'].includes(path.replace(/\/$/, '') || '/');
    const file = resolve(dist, isPage ? 'index.html' : '.' + path);
    if (!file.startsWith(dist + sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream' });
    createReadStream(file).pipe(res);
    return;
  }

  try {
    expireVote();
    if (req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && path === '/api/voter') {
      let voter = cookie(req, 'stage_voter');
      if (!voter) {
        voter = randomUUID();
        setCookie(res, 'stage_voter', voter);
      }
      return json(res, 200, { attempt: current().attempt, selection: getVote.get(current().attempt, voter)?.candidate || null });
    }
    if (req.method === 'POST' && path === '/api/vote') {
      const { attempt, candidate } = await readBody(req);
      expireVote();
      if (attempt !== current().attempt) return json(res, 409, { error: '대결이 바뀌었어요. 다시 선택해 주세요.' });
      const voter = cookie(req, 'stage_voter');
      if (!voter) return json(res, 400, { error: '브라우저에서 쿠키를 허용해 주세요.' });
      const existing = getVote.get(attempt, voter);
      if (existing) return json(res, 200, { attempt, selection: existing.candidate });
      if (current().phase !== 'open') return json(res, 409, { error: '투표가 마감되었어요.' });
      if (!roundSides(state).includes(candidate)) return json(res, 400, { error: '후보를 다시 선택해 주세요.' });
      insertVote.run(attempt, voter, candidate);
      if (!pendingBroadcast) pendingBroadcast = setTimeout(broadcast, 120);
      return json(res, 200, { attempt, selection: candidate });
    }
    if (req.method === 'POST' && path === '/api/login') {
      const { code } = await readBody(req);
      const input = Buffer.from(typeof code === 'string' ? code : '');
      const expected = Buffer.from(adminCode);
      if (input.length !== expected.length || !timingSafeEqual(input, expected)) return json(res, 401, { error: '관리자 코드가 일치하지 않아요.' });
      setCookie(res, 'stage_admin', adminSession);
      return json(res, 200, snapshot(true));
    }
    if (path === '/api/admin') {
      if (!authorized(req)) return json(res, 401, { error: '관리자 로그인이 필요해요.' });
      if (req.method === 'GET') return json(res, 200, snapshot(true));
      if (req.method === 'POST') {
        const body = await readBody(req);
        expireVote();
        const error = command(body);
        if (error) return json(res, 409, { error });
        return json(res, 200, snapshot(true));
      }
    }
    return json(res, 404, { error: '주소를 찾을 수 없어요.' });
  } catch (error) {
    if (error instanceof SyntaxError || error.message === 'Request too large') return json(res, 400, { error: '요청 형식을 확인해 주세요.' });
    console.error(error);
    return json(res, 500, { error: '서버에서 문제가 발생했어요.' });
  }
});

setInterval(() => {
  for (const client of clients) client.write(': keepalive\n\n');
}, 15_000).unref();
save.run(JSON.stringify(state));
expireVote();
scheduleDeadline();
server.listen(port, '0.0.0.0', () => {
  console.log(`화면 http://localhost:${port}/display · 관리자 http://localhost:${port}/admin`);
  console.log(`투표 ${(lanUrl || `http://localhost:${port}`) + '/vote'}`);
  console.log(`관리자 코드 ${adminCode}`);
});
