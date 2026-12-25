import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('restart mid-vote, restore after reset, and preserve ballot order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bmgw-test-'));
  const code = randomUUID();
  let server, cookie, state;
  const request = (path, body, token) => fetch('http://127.0.0.1:5198/api/' + path, {
    headers: token ? { cookie: token } : {},
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  async function boot() {
    server = spawn(process.execPath, ['server.mjs'], { windowsHide: true,
      env: { ...process.env, PORT: '5198', ADMIN_CODE: code, DB_PATH: join(dir, 'test.db') } });
    await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Test server exited'); })]);
    const login = await request('login', { code });
    cookie = login.headers.get('set-cookie').split(';')[0];
    state = await login.json();
  }
  async function stop() {
    if (!server || server.exitCode !== null) return;
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  }
  async function action(action, options = {}) {
    const response = await request('admin', { action, attempt: state.attempt, revision: state.revision, ...options }, cookie);
    assert.equal(response.status, 200);
    state = await response.json();
  }
  try {
    await boot();
    await action('prepare');
    await action('start', { seconds: 40 });
    const endsAt = state.endsAt;
    await action('extend');
    const attempt = state.attempt;
    for (const candidate of ['raven', 'fox', 'fox']) {
      const voter = (await request('voter')).headers.get('set-cookie').split(';')[0];
      const response = await request('vote', { attempt, candidate }, voter);
      assert.equal(response.status, 200);
    }
    await stop();
    await boot();
    assert.equal(state.endsAt, endsAt + 15000);
    assert.deepEqual(state.scores, [2, 1]);
    await action('close');
    await action('visibility');
    await action('next');
    const stale = state.attempt;
    await action('reset');
    await action('restore', { id: state.history.find(x => x.action === 'next').id, confirmed: true });
    assert.equal(state.visible, false);
    assert.deepEqual(state.scores, [2, 1]);
    await action('visibility');
    const feed = await request('events');
    const reader = feed.body.getReader();
    const snapshot = JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
    await reader.cancel();
    assert.deepEqual(snapshot.voteSides, [1, 0, 0]);
    assert.equal(snapshot.history, undefined);
    await action('next');
    assert.notEqual(state.attempt, stale);
    for (let i = 0; i < 10; i++) await action('reset');
    assert.equal(state.history.length, 8);
  } finally {
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
});
