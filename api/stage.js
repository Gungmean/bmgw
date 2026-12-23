import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import postgres from 'postgres';
import { applyCommand, closeRound, currentRound, freshState, roundSides, stageSnapshot } from '../stage-domain.js';

let database;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const day = 86_400_000;
const errors = {
  400: '후보를 다시 선택해 주세요.',
  409: '대결이 바뀌었어요. 화면을 다시 확인해 주세요.',
  410: '투표가 마감되었어요.',
};

function db() {
  if (!database) {
    const url = new URL(process.env.SUPABASE_DB_URL);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ca = process.env.SUPABASE_DB_CA_BASE64
      ? Buffer.from(process.env.SUPABASE_DB_CA_BASE64, 'base64').toString('utf8')
      : undefined;
    database = postgres(url.href, { prepare: false, max: 1, max_pipeline: 1, idle_timeout: 15, connect_timeout: 6,
      ssl: local ? false : { rejectUnauthorized: true, ca } });
  }
  return database;
}

const same = (a, b) => {
  const lhs = Buffer.from(a || '');
  const rhs = Buffer.from(b || '');
  return lhs.length === rhs.length && timingSafeEqual(lhs, rhs);
};
const signature = (name, value) => createHmac('sha256', process.env.ADMIN_CODE)
  .update(`${name}:${value}`).digest('base64url');
const readCookie = (request, name) => {
  const raw = request.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1];
  if (!raw) return null;
  const [value, mac, extra] = raw.split('.');
  return !extra && mac && same(mac, signature(name, value)) ? value : null;
};
const cookie = (request, name, value) =>
  `${name}=${value}.${signature(name, value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;

function response(status, data, headers = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

async function bodyOf(request) {
  if (Number(request.headers.get('content-length')) > 2048) throw new SyntaxError('Request too large');
  const text = await request.text();
  if (text.length > 2048) throw new SyntaxError('Request too large');
  const body = JSON.parse(text);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SyntaxError('Expected an object');
  return body;
}

async function initialize(sql) {
  await sql`insert into bmgw.event (id, state) values (1, ${sql.json(freshState())})
    on conflict (id) do nothing`;
}

async function readState(sql, lock = false) {
  const lockClause = lock ? sql`for update` : sql``;
  let [row] = await sql`select state from bmgw.event where id = 1 ${lockClause}`;
  if (!row) {
    await initialize(sql);
    [row] = await sql`select state from bmgw.event where id = 1 ${lockClause}`;
  }
  return row.state;
}

function readPublic(sql, showDisplay) {
  return sql`
    select e.state, clock_timestamp() as now,
      ${showDisplay ? sql`(select count(*)::int from bmgw.ballots b where b.attempt = (r.active ->> 'attempt')::uuid)` : sql`0`} as total,
      case when ${showDisplay} and r.active ->> 'visible' = 'true' then
        (select array_agg(b.candidate order by b.sequence) from bmgw.ballots b where b.attempt = (r.active ->> 'attempt')::uuid)
      end as ballots
    from bmgw.event e
    cross join lateral (select e.state -> 'rounds' -> ((e.state ->> 'active')::int) as active) r
    where e.id = 1`;
}

function makeSnapshot(state, now, voteUrl, ballots, total, admin, showDisplay) {
  const [left] = roundSides(state);
  const voteSides = ballots.map(candidate => candidate === left ? 0 : 1);
  const leftScore = voteSides.reduce((count, side) => count + Number(side === 0), 0);
  const scores = [leftScore, ballots.length - leftScore];
  const round = currentRound(state);
  if (round.phase === 'open' && now >= round.endsAt) closeRound(state, scores);
  return stageSnapshot(state, { scores, voteTotal: total, voteSides, now, voteUrl, admin, showDisplay });
}

async function publicState(request, voteUrl) {
  const sql = db();
  const showDisplay = new URL(request.url).searchParams.get('view') === 'display';
  let [row] = await readPublic(sql, showDisplay);
  if (!row) {
    await initialize(sql);
    [row] = await readPublic(sql, showDisplay);
  }
  const snapshot = makeSnapshot(row.state, row.now.getTime(), voteUrl, row.ballots || [], row.total, false, showDisplay);
  return response(200, snapshot, showDisplay ? {} : { 'Vercel-CDN-Cache-Control': 'public, s-maxage=1' });
}

async function adminState(voteUrl, body) {
  return db().begin(async sql => {
    let state = await readState(sql, true);
    const active = currentRound(state);
    const [row] = await sql`select
      array(select candidate from bmgw.ballots where attempt = ${active.attempt} order by sequence) as ballots,
      clock_timestamp() as now`;
    const now = row.now.getTime();
    const [left, right] = roundSides(state);
    const scores = [left, right].map(candidate => row.ballots.filter(ballot => ballot === candidate).length);
    const expired = active.phase === 'open' && now >= active.endsAt;
    if (expired) closeRound(state, scores);

    if (body) {
      if (body.attempt !== active.attempt) return response(409, { error: errors[409] });
      if (body.action === 'reset') {
        await sql`delete from bmgw.ballots`;
        state = freshState();
      } else {
        const error = applyCommand(state, body, scores, now);
        if (error) return response(409, { error });
      }
    }
    if (body || expired) await sql`update bmgw.event set state = ${sql.json(state)} where id = 1`;

    const ballots = currentRound(state).attempt === active.attempt && body?.action !== 'revote' ? row.ballots : [];
    return response(200, makeSnapshot(state, now, voteUrl, ballots, ballots.length, true, true));
  });
}

async function handle(request) {
  const url = new URL(request.url);
  const operation = url.searchParams.get('operation') || url.pathname.split('/').at(-1);
  const origin = process.env.PUBLIC_ORIGIN || (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : url.origin);
  const voteUrl = new URL('/vote', origin).href;

  try {
    if (!process.env.ADMIN_CODE || process.env.ADMIN_CODE.length < 16) {
      return response(503, { error: '서버에 관리자 코드를 설정해 주세요.' });
    }
    if (request.method === 'GET' && operation === 'state') return await publicState(request, voteUrl);
    if (request.method === 'GET' && operation === 'voter') {
      const existing = readCookie(request, 'stage_voter');
      const voter = existing && uuid.test(existing) ? existing : randomUUID();
      const sql = db();
      const { attempt } = currentRound(await readState(sql));
      const [ballot] = await sql`select candidate from bmgw.ballots where attempt = ${attempt} and voter = ${voter}`;
      const headers = voter === existing ? {} : { 'Set-Cookie': cookie(request, 'stage_voter', voter) };
      return response(200, { attempt, selection: ballot?.candidate || null }, headers);
    }
    if (request.method === 'POST' && operation === 'vote') {
      const voter = readCookie(request, 'stage_voter');
      if (!voter || !uuid.test(voter)) return response(400, { error: '브라우저에서 쿠키를 허용해 주세요.' });
      const { attempt, candidate } = await bodyOf(request);
      if (typeof attempt !== 'string' || !uuid.test(attempt) || typeof candidate !== 'string') return response(400, { error: errors[400] });
      const sql = db();
      const [result] = await sql`select * from bmgw.cast_ballot(${attempt}, ${voter}, ${candidate})`;
      return result.status === 200
        ? response(200, { attempt, selection: result.selection })
        : response(result.status === 410 ? 409 : result.status, { error: errors[result.status] });
    }
    if (request.method === 'POST' && operation === 'login') {
      const { code } = await bodyOf(request);
      if (typeof code !== 'string' || !same(code, process.env.ADMIN_CODE)) return response(401, { error: '관리자 코드가 일치하지 않아요.' });
      const result = await adminState(voteUrl);
      result.headers.set('Set-Cookie', cookie(request, 'stage_admin', String(Date.now() + day)));
      return result;
    }
    if (operation === 'admin') {
      if (!(Number(readCookie(request, 'stage_admin')) > Date.now())) return response(401, { error: '관리자 로그인이 필요해요.' });
      if (request.method === 'GET') return await adminState(voteUrl);
      if (request.method === 'POST') return await adminState(voteUrl, await bodyOf(request));
    }
    return response(404, { error: '주소를 찾을 수 없어요.' });
  } catch (error) {
    if (error instanceof SyntaxError) return response(400, { error: '요청 형식을 확인해 주세요.' });
    console.error('Stage request failed', error.code || error.name);
    return response(500, { error: '서버에서 문제가 발생했어요.' });
  }
}

export default { fetch: handle };
