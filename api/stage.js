import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';
import { changeStage, retainedAttempts, closeRound, currentRound, freshState, roundSides, stageSnapshot } from '../stage-domain.js';

const pools = new Map();
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const day = 86_400_000;
const errors = {
  400: '후보를 다시 선택해 주세요.',
  409: '대결이 바뀌었어요. 화면을 다시 확인해 주세요.',
  410: '투표가 마감되었어요.',
};

function pool(mode = 'transaction') {
  if (!pools.has(mode)) {
    const url = new URL(process.env.SUPABASE_DB_URL);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (mode === 'session') url.port = '5432';
    const ca = process.env.SUPABASE_DB_CA_BASE64
      ? Buffer.from(process.env.SUPABASE_DB_CA_BASE64, 'base64').toString('utf8')
      : undefined;
    const database = new pg.Pool({
      connectionString: url.href,
      max: 1,
      idleTimeoutMillis: 5000,
      connectionTimeoutMillis: 6000,
      ssl: local ? false : { rejectUnauthorized: true, ca },
    });
    database.on('error', error => console.error('Stage idle connection failed', error.code || error.name));
    if (process.env.VERCEL) attachDatabasePool(database);
    pools.set(mode, database);
  }
  return pools.get(mode);
}

function canUseSessionPool(error) {
  const url = new URL(process.env.SUPABASE_DB_URL);
  return url.hostname.endsWith('.pooler.supabase.com') && url.port === '6543' &&
    error.code === 'XX000' && /EMAXCONN|max client connections/i.test(error.message);
}

async function connect() {
  try { return await pool().connect(); }
  catch (error) {
    if (!canUseSessionPool(error)) throw error;
    return pool('session').connect();
  }
}

const database = {
  async query(statement, parameters) {
    const client = await connect();
    try { return await client.query(statement, parameters); }
    finally { client.release(); }
  },
};

async function ballotGateway(attempt, voter, candidate, receivedAt = Date.now()) {
  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_BALLOT_GATEWAY_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || !SUPABASE_BALLOT_GATEWAY_KEY) {
    if (candidate === null) {
      const [row] = (await database.query('select candidate from bmgw.ballots where attempt = $1 and voter = $2', [attempt, voter])).rows;
      return { status: 200, selection: row?.candidate ?? null };
    }
    const [ballot] = (await database.query('select * from bmgw.cast_ballot($1, $2, $3)', [attempt, voter, candidate])).rows;
    return ballot;
  }

  const endpoint = new URL('/rest/v1/rpc/bmgw_submit_ballot', SUPABASE_URL);
  const result = await fetch(endpoint, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
      'x-bmgw-ballot-key': SUPABASE_BALLOT_GATEWAY_KEY,
      'x-bmgw-received-ms': String(receivedAt),
    },
    body: JSON.stringify({ expected_attempt: attempt, voter_id: voter, candidate_id: candidate }),
    signal: AbortSignal.timeout(10000),
  });
  if (!result.ok) throw new Error(`Ballot gateway HTTP ${result.status}`);
  const [ballot] = await result.json();
  if (!ballot || ![200, 400, 409, 410].includes(ballot.status)) throw new Error('Invalid ballot gateway response');
  return ballot;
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
  await sql.query('insert into bmgw.event (id, state) values (1, $1) on conflict (id) do nothing', [freshState()]);
}

async function readState(sql, lock = false) {
  const statement = 'select state from bmgw.event where id = 1' + (lock ? ' for update' : '');
  let [row] = (await sql.query(statement)).rows;
  if (!row) {
    await initialize(sql);
    [row] = (await sql.query(statement)).rows;
  }
  return row.state;
}

async function readPublic(sql, showDisplay) {
  const { rows } = await sql.query(`
    select e.state, clock_timestamp() as now,
      case when $1 then
        (select count(*)::int from bmgw.ballots b where b.attempt = (r.active ->> 'attempt')::uuid)
      else 0 end as total,
      case when $1 and r.active ->> 'visible' = 'true' then
        (select array_agg(b.candidate order by b.sequence) from bmgw.ballots b where b.attempt = (r.active ->> 'attempt')::uuid)
      end as ballots
    from bmgw.event e
    cross join lateral (select e.state -> 'rounds' -> ((e.state ->> 'active')::int) as active) r
    where e.id = 1`, [showDisplay]);
  return rows;
}

function makeSnapshot(state, now, voteUrl, ballots, total, admin, showDisplay) {
  const [left] = roundSides(state);
  const voteSides = ballots.map(candidate => candidate === left ? 0 : 1);
  const leftScore = voteSides.reduce((count, side) => count + Number(side === 0), 0);
  const scores = [leftScore, ballots.length - leftScore];
  const round = currentRound(state);
  if (round.phase === 'open' && now >= (round.settleUntil ?? round.endsAt)) closeRound(state, scores);
  return stageSnapshot(state, { scores, voteTotal: total, voteSides, now, voteUrl, admin, showDisplay });
}

async function publicState(request, voteUrl) {
  const sql = database;
  const showDisplay = new URL(request.url).searchParams.get('view') === 'display';
  let [row] = await readPublic(sql, showDisplay);
  if (!row) {
    await initialize(sql);
    [row] = await readPublic(sql, showDisplay);
  }
  const snapshot = makeSnapshot(row.state, row.now.getTime(), voteUrl, row.ballots || [], row.total, false, showDisplay);
  return response(200, snapshot, showDisplay ? {} : { 'Vercel-CDN-Cache-Control': 'public, s-maxage=1' });
}

async function transaction(operation) {
  const client = await connect();
  try {
    await client.query('begin');
    const result = await operation(client);
    await client.query('commit');
    return result;
  } catch (error) {
    try { await client.query('rollback'); } catch { /* Preserve the original error. */ }
    throw error;
  } finally {
    client.release();
  }
}

async function adminState(voteUrl, body) {
  return transaction(async sql => {
    const state = await readState(sql, true);
    const active = currentRound(state);
    const [row] = (await sql.query(`select
      array(select candidate from bmgw.ballots where attempt = $1 order by sequence) as ballots,
      clock_timestamp() as now`, [active.attempt])).rows;
    const now = row.now.getTime();
    const [left, right] = roundSides(state);
    const scores = [left, right].map(candidate => row.ballots.filter(ballot => ballot === candidate).length);
    const expired = active.phase === 'open' && now >= (active.settleUntil ?? active.endsAt);
    if (expired) closeRound(state, scores);

    if (body) {
      if (active.phase === 'open' && now >= active.endsAt) return response(409, { error: '마감 직전 접수된 표를 집계하고 있어요.' });
      const error = changeStage(state, body, scores, now);
      if (error) return response(409, { error });
      if (body.action === 'start' || body.action === 'extend') {
        if (body.action === 'start') active.startedAt = now;
        active.settleUntil = active.endsAt + 4000;
      }
      if (['reset', 'restore', 'revote', 'next'].includes(body.action)) {
        await sql.query('delete from bmgw.ballots where not (attempt = any($1::uuid[]))', [retainedAttempts(state)]);
      }
    }
    if (body || expired) await sql.query('update bmgw.event set state = $1 where id = 1', [state]);

    const ballots = body?.action === 'restore'
      ? (await sql.query('select candidate from bmgw.ballots where attempt = $1 order by sequence', [currentRound(state).attempt])).rows.map(b => b.candidate)
      : currentRound(state).attempt === active.attempt && body?.action !== 'revote' ? row.ballots : [];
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
      const requestedAttempt = url.searchParams.get('attempt');
      const attempt = uuid.test(requestedAttempt || '') ? requestedAttempt : currentRound(await readState(database)).attempt;
      const ballot = voter === existing ? await ballotGateway(attempt, voter, null) : null;
      if (ballot && ballot.status !== 200) throw new Error('Receipt lookup failed');
      const headers = voter === existing ? {} : { 'Set-Cookie': cookie(request, 'stage_voter', voter) };
      return response(200, { attempt, selection: ballot?.selection || null }, headers);
    }
    if (request.method === 'POST' && operation === 'vote') {
      const voter = readCookie(request, 'stage_voter');
      if (!voter || !uuid.test(voter)) return response(400, { error: '브라우저에서 쿠키를 허용해 주세요.' });
      const { attempt, candidate } = await bodyOf(request);
      if (typeof attempt !== 'string' || !uuid.test(attempt) || typeof candidate !== 'string') return response(400, { error: errors[400] });
      const result = await ballotGateway(attempt, voter, candidate);
      return result.status === 200
        ? response(200, { attempt, selection: result.selection })
        : response(result.status === 410 ? 409 : result.status, { error: errors[result.status] });
    }
    if (request.method === 'POST' && operation === 'login') {
      const { code } = await bodyOf(request);
      const loginCode = process.env.ADMIN_LOGIN_CODE || process.env.ADMIN_CODE;
      if (typeof code !== 'string' || !same(code, loginCode)) return response(401, { error: '관리자 코드가 일치하지 않아요.' });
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
