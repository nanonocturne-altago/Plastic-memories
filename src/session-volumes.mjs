import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { localDate, localTimestamp, utcOffset } from './date.mjs';
import { historyId } from './history-store.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
function safeTitle(value) {
  const cleaned = String(value).normalize('NFC').replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
  const short = Array.from(cleaned).slice(0,46).join('').trim() || '会话';
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(short) ? '_' + short : short;
}
const folder = key => key === 'real' ? 'real' : historyId('scope', key);
export const volumeStates = { active: '续写中', compression: '会话压缩', full: '已满 100 轮' };

export function openSessionVolumes(db, transaction, config) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_volumes (
    session TEXT, scope TEXT, number INTEGER, title TEXT NOT NULL, day TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active', closed_at TEXT, path TEXT UNIQUE NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(session,scope,number));
    CREATE TABLE IF NOT EXISTS session_volume_turns (
    session TEXT, turn TEXT, scope TEXT NOT NULL, number INTEGER NOT NULL, seqs TEXT NOT NULL,
    PRIMARY KEY(session,turn));
    CREATE TABLE IF NOT EXISTS session_archive_text (
    session TEXT, turn TEXT, user_text TEXT, assistant_text TEXT, PRIMARY KEY(session,turn));
    CREATE INDEX IF NOT EXISTS volume_members ON session_volume_turns(session,scope,number);
    CREATE TABLE IF NOT EXISTS archive_compactions (
    session TEXT, event TEXT, PRIMARY KEY(session,event));
    CREATE TABLE IF NOT EXISTS compressed_messages (
    session TEXT, seq INTEGER, event_at TEXT NOT NULL, PRIMARY KEY(session,seq));`);
  const latest = db.prepare('SELECT * FROM session_volumes WHERE session=? AND scope=? ORDER BY number DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO session_volumes(session,scope,number,title,day,path) VALUES(?,?,?,?,?,?)');
  const members = db.prepare(`SELECT t.*,m.seqs,a.user_text AS full_user,a.assistant_text AS full_assistant FROM session_volume_turns m JOIN turns t
    ON t.session_id=m.session AND t.turn_id=m.turn LEFT JOIN session_archive_text a ON a.session=m.session AND a.turn=m.turn WHERE m.session=? AND m.scope=? AND m.number=? ORDER BY m.rowid`);
  const mark = db.prepare('UPDATE session_volumes SET dirty=1 WHERE session=? AND scope=? AND number=?');
  const close = db.prepare('UPDATE session_volumes SET state=?,closed_at=?,dirty=1 WHERE session=? AND scope=? AND number=?');
  const titleFor = id => config.titles?.get(id) || '会话 ' + id;
  function create(session, scope, number, title, timestamp) {
    const day = localDate(timestamp);
    const name = safeTitle(title) + ' - ' + day.replaceAll('-', '.') + ' - ' + String(number).padStart(5, '0') + '.md';
    const path = ['contexts', folder(scope), 'sessions', digest(session), name].join('/');
    insert.run(session, scope, number, title, day, path);
    return number;
  }
  function add(row, archive = {}) {
    if (row.scope_key === 'legacy' || db.prepare('SELECT 1 FROM session_volume_turns WHERE session=? AND turn=?').get(row.session_id,row.turn_id)) return;
    const { session_id: session, scope_key: scope } = row;
    const last = latest.get(session, scope);
    const number = last?.state === 'active' ? last.number : create(session, scope, (last?.number || 0) + 1,
      last?.title || archive.title?.trim() || titleFor(session), last?.state === 'compression' ? last.closed_at : row.event_at);
    const seqs = archive.seqs || [];
    db.prepare('INSERT INTO session_volume_turns VALUES(?,?,?,?,?)').run(session,row.turn_id,scope,number,JSON.stringify(seqs));
    if (archive.fullUser || archive.fullAssistant) db.prepare('INSERT INTO session_archive_text VALUES(?,?,?,?)')
      .run(session,row.turn_id,archive.fullUser ?? null,archive.fullAssistant ?? null);
    mark.run(session,scope,number);
    if (seqs.length && seqs.some(seq => covered.get(session,seq))) sealCovered(session,scope);
    if (!seqs.length || db.prepare("SELECT 1 FROM session_volume_turns WHERE session=? AND scope=? AND number=? AND seqs='[]' LIMIT 1").get(session,scope,number)) {
      const size = db.prepare('SELECT count(*) n FROM session_volume_turns WHERE session=? AND scope=? AND number=?').get(session,scope,number).n;
      if (size >= 100) close.run('full',row.event_at,session,scope,number);
    }
  }
  const covered = db.prepare('SELECT event_at FROM compressed_messages WHERE session=? AND seq=?');
  function sealCovered(session, scope) {
    const last = latest.get(session,scope);
    if (last?.state !== 'active') return;
    const rows = members.all(session,scope,last.number);
    let count = 0, closedAt;
    for (const row of rows) {
      const dates = JSON.parse(row.seqs).map(seq => covered.get(session,seq)?.event_at);
      if (!dates.length || dates.some(date => !date)) break;
      for (const date of dates) if (!closedAt || date > closedAt) closedAt = date;
      count++;
    }
    if (!count) return;
    close.run('compression',closedAt,session,scope,last.number);
    if (count < rows.length) {
      const number = create(session,scope,last.number+1,last.title,closedAt);
      const move = db.prepare('UPDATE session_volume_turns SET number=? WHERE session=? AND turn=?');
      for (const row of rows.slice(count)) move.run(number,session,row.turn_id);
    }
  }
  function compact(session, event, timestamp, shadowed) {
    transaction(() => {
      if (!db.prepare('INSERT OR IGNORE INTO archive_compactions VALUES(?,?)').run(session,event).changes) return;
      const insertSeq = db.prepare('INSERT OR IGNORE INTO compressed_messages VALUES(?,?,?)');
      for (const seq of shadowed) insertSeq.run(session,seq,timestamp);
      const scopes = db.prepare("SELECT scope FROM session_volumes WHERE session=? AND state='active'").all(session);
      for (const { scope } of scopes) sealCovered(session,scope);
    });
  }
  function target(path) {
    if (!/^contexts\/(?:real|[a-f0-9]{64})\/sessions\/[a-f0-9]{64}\/[^/\\:\p{Cc}]+ - \d{4}\.\d{2}\.\d{2} - \d{5,}\.md$/u.test(path)) {
      throw Error('会话归档路径无效');
    }
    let current = realpathSync(config.archiveDir);
    for (const piece of dirname(path).split('/')) {
      current = join(current,piece);
      try { mkdirSync(current,{mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (!lstatSync(current).isDirectory()) throw Error('会话归档目录不可用');
    }
    return join(current,basename(path));
  }
  const info = db.prepare(`SELECT v.*,
      coalesce((SELECT prev.closed_at FROM session_volumes prev WHERE prev.session=v.session AND prev.scope=v.scope
        AND prev.number=v.number-1 AND prev.state='compression'), (SELECT t.event_at FROM session_volume_turns m JOIN turns t
        ON t.session_id=m.session AND t.turn_id=m.turn WHERE m.session=v.session AND m.scope=v.scope AND m.number=v.number
        ORDER BY m.rowid LIMIT 1)) AS opened_at,
      coalesce(v.closed_at,(SELECT t.event_at FROM session_volume_turns m JOIN turns t
      ON t.session_id=m.session AND t.turn_id=m.turn WHERE m.session=v.session AND m.scope=v.scope AND m.number=v.number ORDER BY m.rowid DESC LIMIT 1)) AS last_event,
      (SELECT max(t.event_at) FROM session_volume_turns m JOIN turns t ON t.session_id=m.session AND t.turn_id=m.turn
        WHERE m.session=v.session AND m.scope=v.scope AND m.number=v.number) AS latest_content_at,
      (SELECT count(*) FROM session_volume_turns m WHERE
      m.session=v.session AND m.scope=v.scope AND m.number=v.number) AS turns FROM session_volumes v WHERE path=?`);
  function describe(path) {
    const row = info.get(path);
    return row && { number: row.number, title: row.title, state: row.state, label: volumeStates[row.state],
      turns: row.turns, date: localDate(row.opened_at), openedAt: row.opened_at, latestContentDate: localDate(row.latest_content_at), eventAt: row.last_event, sessionId: row.session };
  }
  function flush() {
    for (const v of db.prepare('SELECT * FROM session_volumes WHERE dirty=1 ORDER BY number').all()) {
      const file = target(v.path), temp = join(dirname(file), '.' + randomUUID() + '.tmp');
      const rows = members.all(v.session,v.scope,v.number);
      const volume = describe(v.path);
      const lines = ['# ' + safeTitle(v.title), '', '第 ' + String(v.number).padStart(5,'0') + ' 卷 · ' + volume.date + '（' + utcOffset(volume.openedAt) + '） · ' + volumeStates[v.state] + ' · ' + rows.length + ' 轮', ''];
      for (const row of rows) {
        lines.push('## 回合 ' + row.turn_id + ' · ' + localTimestamp(row.event_at), '', '### 用户', '', row.full_user ?? row.user_text, '',
          '### 助手', '', row.full_assistant ?? row.assistant_text, '');
        if ((row.user_truncated && !row.full_user) || (row.assistant_truncated && !row.full_assistant)) lines.push('（该回合的已保存副本有截断。）','');
      }
      try {
        writeFileSync(temp,lines.join('\n'),{flag:'wx',mode:0o600,flush:true});
        renameSync(temp,file);
      } finally { if (existsSync(temp)) unlinkSync(temp); }
      db.prepare('UPDATE session_volumes SET dirty=0 WHERE path=?').run(v.path);
    }
  }
  transaction(() => {
    const old = db.prepare(`SELECT t.* FROM turns t LEFT JOIN session_volume_turns m
      ON m.session=t.session_id AND m.turn=t.turn_id WHERE m.turn IS NULL AND t.scope_key!='legacy' ORDER BY t.event_at,t.rowid`);
    for (const row of old.all()) add(row);
    for (const v of db.prepare('SELECT path FROM session_volumes WHERE dirty=0').all()) {
      if (!existsSync(join(config.archiveDir,v.path))) db.prepare('UPDATE session_volumes SET dirty=1 WHERE path=?').run(v.path);
    }
  });
  return { add, compact, flush, describe, hasSession: session => Boolean(db.prepare('SELECT 1 FROM session_volumes WHERE session=? LIMIT 1').get(session)) };
}
