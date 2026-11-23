import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createFishMemoryProvider } from '../dsh/provider.mjs';

const { values } = parseArgs({ options: {
  config: { type: 'string' }, db: { type: 'string' },
  'agent-id': { type: 'string', default: 'hermes' }, watch: { type: 'boolean', default: false },
} });
if (!values.config || !values.db) throw new Error('请通过 --config 和 --db 指定 Plastic memories 配对文件和 Hermes profile 的 state.db。');

function readSessions() {
  const db = new DatabaseSync(values.db, { readOnly: true });
  try {
    const columns = db.prepare('PRAGMA table_info(sessions)').all();
    const lastActivity = columns.some(column => column.name === 'last_activity_at')
      ? 'COALESCE(s.last_activity_at, s.ended_at, s.started_at)'
      : 'COALESCE((SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id), s.ended_at, s.started_at)';
    return db.prepare(`SELECT s.id, s.title, ${lastActivity} AS activity FROM sessions s`).all()
      .map(row => ({ sessionId: row.id, title: Array.from(row.title ?? '').slice(0, 480).join(''),
        updatedAt: Number.isFinite(row.activity) ? Math.trunc(row.activity * 1000) : null }));
  } finally {
    db.close();
  }
}

do {
  try {
    const { serviceUrl, token } = JSON.parse(await readFile(values.config, 'utf8'));
    const provider = createFishMemoryProvider({ serviceUrl, token, getBinding: () => null });
    await provider.publishSessions({ agentId: values['agent-id'], agentName: 'Hermes', sessions: readSessions() });
  } catch (error) {
    if (!values.watch) throw error;
    console.error('Hermes 会话目录同步失败，下次同步时会重试。');
  }
  if (values.watch) await setTimeout(30_000);
} while (values.watch);
