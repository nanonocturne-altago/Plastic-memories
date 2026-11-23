import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { findLocalSession, readLocalDshSessions, readStageSessions } from '../src/stage-sessions.mjs';
import { tempDir } from './helpers.mjs';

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
  assert.deepEqual((await readLocalDshSessions()).map(row => row.sessionId), ['normal-session', 'standalone']);
  assert.equal((await findLocalSession('standalone')).agentName, 'DSH');
});
