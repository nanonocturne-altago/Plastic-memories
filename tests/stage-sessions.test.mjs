import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { findLocalSession, readLocalDshSessions, readStageSessions } from '../src/stage-sessions.mjs';
import { startMemory, startSetup, tempDir, token } from './helpers.mjs';

test('会话读取支持显式合并默认与自定义目录，并保留隔离模式', async t => {
  const home = await tempDir();
  const custom = join(home, 'test-chat');
  const appData = { darwin: join(home, 'Library', 'Application Support'), win32: join(home, 'AppData') }[process.platform]
    ?? join(home, '.config');
  const normal = join(appData, 'live2d-stage-chat');
  const env = { HOME: home, USERPROFILE: home, APPDATA: appData, XDG_CONFIG_HOME: appData,
    DSH_HOME: join(home, 'dsh'), FISH_MEMORY_STAGE_DATA_DIR: custom, FISH_MEMORY_STAGE_INCLUDE_DEFAULT: '0' };
  const previous = Object.entries(env).map(([name]) => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, env);

  const records = [{ sessionId: 'test-session', title: '测试会话', updatedAt: 20 },
    { sessionId: 'normal-session', title: '日常会话', updatedAt: 30 }];
  for (const [root, record] of [[custom, records[0]], [normal, records[1]]]) {
    const directory = join(root, 'profile', 'conversations');
    await mkdir(directory, { recursive: true });
    const id = randomUUID();
    await writeFile(join(directory, `${id}.json`), JSON.stringify({ id, version: 1, ...record, turns: [] }));
  }

  assert.deepEqual(await readStageSessions(), [records[0]]);
  await assert.rejects(findLocalSession(records[1].sessionId), /未找到这个本机会话/u);
  process.env.FISH_MEMORY_STAGE_INCLUDE_DEFAULT = '1';
  assert.deepEqual(await readStageSessions(), records);
  assert.deepEqual(await findLocalSession(records[1].sessionId), { ...records[1], agentId: 'dsh', agentName: 'DSH' });
  assert.deepEqual(await readStageSessions(custom), [records[0]]);
  process.env.FISH_MEMORY_STAGE_DATA_DIR = normal;
  assert.deepEqual(await readStageSessions(), [records[1]]);

  const journal = join(env.DSH_HOME, 'sessions', 'workspace', 'session-standalone');
  await mkdir(journal, { recursive: true });
  await writeFile(join(journal, 'session.v4.jsonl.zstd'), 'fixture');
  assert.deepEqual((await readLocalDshSessions()).map(row => row.sessionId), ['normal-session', 'session-standalone']);
  assert.equal((await findLocalSession('session-standalone')).agentName, 'DSH');
  await assert.rejects(findLocalSession('standalone'), /未找到这个本机会话/u);
});

test('控制台按完整 DSH ID 查找会话，同一 UUID 带前缀和不带前缀时独立列出', async t => {
  const root = await tempDir();
  const config = join(root, 'fish-buddy-memory.json');
  const { base } = await startSetup(t, root, config);
  const api = (name, args = {}) => fetch(base + '/api/' + name, {
    method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ useInstalled: true, ...args }),
  });
  const bare = randomUUID();
  const full = 'session-' + bare;
  const journal = async id => {
    const folder = join(root, 'sessions', 'workspace', id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'session.v4.jsonl.zstd'), 'fixture');
  };
  await journal(full);
  // First pairing uses the local directory before a DSH configuration exists.
  const first = await api('lookup-session', { sessionId: full });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).session.sessionId, full);
  const memory = await startMemory(t, join(root, 'store'));
  await writeFile(config, JSON.stringify({ serviceUrl: memory.base, token, sessionIds: [full] }));
  assert.equal((await api('lookup-session', { sessionId: bare })).status, 400);
  await journal(bare);
  const list = await api('local-sessions');
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).sessions.map(row => row.sessionId).sort(), [bare, full].sort());
  for (const sessionId of [bare, full]) {
    const found = await api('lookup-session', { sessionId });
    assert.equal(found.status, 200);
    assert.equal((await found.json()).session.sessionId, sessionId);
  }
});
