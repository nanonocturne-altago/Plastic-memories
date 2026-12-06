import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { startTestQdrant, tempDir } from '../tests/helpers.mjs';
import { memories, extraTurns, runProbes } from './rp-relaxed-corpus.mjs';

test('RP 放宽档使用指定版本产品入口和独立的 Qdrant', async t => {
  const root = resolve(process.env.PM_BENCH_REPO || '.');
  const moduleAt = name => import(pathToFileURL(join(root, name)));
  const { openStore } = await moduleAt('src/store.mjs');
  const { createVectorIndex } = await moduleAt('src/vector.mjs');
  const { buildContext } = await moduleAt('src/context.mjs');
  const { defaultBudgets } = await moduleAt('src/config.mjs');
  const { manualRevisionLabel, sourceLabel } = await moduleAt('dsh/memory-contract.mjs');
  const limits = defaultBudgets.roleplay;
  const dir = await tempDir();
  const qdrantUrl = await startTestQdrant(t, join(dir, 'qdrant'));
  const scope = { mode: 'roleplay', worldId: 'elrios', timelineId: 'laby_nisha_merge' };
  const identityPath = join(dir, 'identities', 'elrios', 'laby_nisha_merge.md');
  const store = openStore(join(dir, 'test.sqlite'));
  const config = { dataDir: dir, identityPath, companion: 'rpbench', qdrantUrl,
    embedUrl: process.env.PM_BENCH_EMBED_URL || 'http://127.0.0.1:18435/v1',
    embedModel: process.env.PM_BENCH_EMBED_MODEL || 'qwen3-embedding-8b',
    embedKey: process.env.PM_BENCH_EMBED_KEY_FILE ? (await readFile(process.env.PM_BENCH_EMBED_KEY_FILE, 'utf8')).trim() : '',
    dimensions: Number(process.env.PM_BENCH_DIMENSIONS || 4096), vectorTimeout: 20000,
    rerankUrl: process.env.PM_BENCH_RERANK_URL || 'http://127.0.0.1:18436', rerankProtocol: 'rerank',
    rerankModel: process.env.PM_BENCH_RERANK_MODEL || 'qwen3-reranker-0.6b', rerankTimeout: 20000 };
  const index = createVectorIndex(config, store);
  t.after(async () => { await index.close(); store.close(); });
  const probes = [];
  const count = text => Array.from(text).length;
  const rowLabel = row => {
    const status = row.metadata?.status === 'proposed' ? '【待确认提议】' : row.metadata?.status === 'completed' ? '【已完成】' : '';
    const role = row.metadata?.relation === 'character.setting' ? '【用户写入的角色设定】' : '';
    return status + role + sourceLabel(row) + manualRevisionLabel(row);
  };

  const eventAt = day => new Date(Date.UTC(2026, 10, day, 4, 0)).toISOString();

  await mkdir(join(dir, 'identities', 'elrios'), { recursive: true });
  await writeFile(identityPath, [
    '【身份摘要】艾里奥斯 · 娜薇妮莎合流线。',
    '娜薇：星耀魂灵者，来自黑色森林的元气少女，拳法大师盖亚的弟子；以“娜薇”第三人称自称，笑容明亮，正在学习悲伤。',
    '妮莎：夜暝魂梦者，从娜薇的悲伤中诞生、与她共享情感的镜之半身；安静清冷，以“我”自称，对外称娜薇为“那个孩子”。',
    '两人是镜的两侧，共享喜悦与悲伤；用户是旅途中结识、被她们认真放进身边位置的人。',
    '本记录仅属于当前虚构世界与剧情线；所有内容严格 SFW。',
  ].join('\n'), 'utf8');

  let seq = 0;
  const sessionId = `rp-laby-nisha-relaxed`;
  const makeTurn = async ({ user, assistant, day }) => {
    const turnId = `t${String(++seq).padStart(4, '0')}`;
    const at = eventAt(day);
    const result = store.saveTurn({ sessionId, turnId, user, assistant, eventAt: at, scope });
    if (result.conflict) throw new Error(`turn conflict ${turnId}`);
    return { turnId, eventAt: at, sessionId };
  };

  const addMemory = async entry => {
    const turn = await makeTurn({
      user: entry.user,
      assistant: entry.assistant ?? '妮莎安静地听着，娜薇把这件事记在了镜子边上。',
      day: entry.day,
    });
    const evidence = [
      { speaker: 'user', quote: entry.user, status: 'verified' },
      ...(entry.assistant ? [{ speaker: 'assistant', quote: entry.assistant, status: 'verified' }] : []),
    ];
    const result = store.remember({
      requestId: `req-${entry.key}-${seq}`,
      key: entry.key, text: entry.text, kind: entry.kind,
      importance: entry.kind === 'open_thread' ? 0.95 : 0.8,
      origin: 'dsh-extracted', eventAt: turn.eventAt,
      sessionId: turn.sessionId, turnId: turn.turnId, scope,
      metadata: entry.meta ?? {}, evidence,
    });
    if (result.pendingObjectReview || result.conflict || result.precondition || result.objectMismatch) {
      throw new Error(`remember failed: ${entry.key} ${JSON.stringify(result)}`);
    }
    if (entry.correct) {
      const detail = store.detail(entry.key, { scope });
      const corrected = store.correctManual({
        requestId: `req-correct-${entry.key}-${seq}`,
        key: entry.key, text: entry.correct, expectedRevision: detail.current.revision, scope,
      });
      if (!corrected.changed) throw new Error(`manual correction failed: ${entry.key} ${JSON.stringify(corrected)}`);
    }
    return result;
  };

  const stageOfDay = day => day <= 6 ? 1 : day <= 11 ? 2 : day <= 18 ? 3 : day <= 24 ? 4 : 5;

  const metaByKey = new Map(memories.map(item => [item.key, item]));
  const probe = async (stage, name, query, expected) => {
    const start = performance.now();
    const res = await buildContext(query, config, store, index, null, scope);
    if (!res.reranked || res.strategy !== 'broad_then_rerank') {
      throw new Error(`rerank not active: ${name} ${res.strategy} ${JSON.stringify(res.trace?.rerankDiagnostic)}`);
    }
    const memChars = res.memories.reduce((sum, row) => sum + 14 + count(rowLabel(row)) + count(row.text), 0);
    const openChars = res.openThreads.reduce((sum, row) => sum + 14 + count(rowLabel(row)) + count(row.text), 0);
    if (memChars > limits.recallChars) throw new Error(`memory overflow ${name}: ${memChars} > ${limits.recallChars}`);
    if (openChars > limits.openChars) throw new Error(`open overflow ${name}: ${openChars} > ${limits.openChars}`);
    if (res.memories.length > limits.recallCount) throw new Error(`memory item overflow ${name}`);
    if (res.openThreads.length > limits.openCount) throw new Error(`open item overflow ${name}`);

    const evidenceLines = res.context.split('\n').filter(line => /^\s{2}(?:用户|搭子)证据「/u.test(line));
    const evidenceChars = evidenceLines.reduce((sum, line) => sum + count(line) + 1, 0);
    const selected = [...res.memories, ...res.openThreads];
    const hit = new Set(selected.map(row => row.key));
    const missing = expected.filter(key => !hit.has(key));
    const truncated = [];
    const charBudget = [];
    const itemLimit = [];
    for (const row of selected) {
      const entry = res.trace.candidates.find(candidate => candidate.key === row.key);
      if (entry?.truncated) {
        truncated.push({ key: row.key, kind: row.kind, original: metaByKey.get(row.key)?.correct ?? metaByKey.get(row.key)?.text ?? '', injected: row.text });
      }
    }
    for (const entry of res.trace.candidates) {
      if (entry.reason === 'char_budget') charBudget.push({ key: entry.key, kind: metaByKey.get(entry.key)?.kind ?? null, original: metaByKey.get(entry.key)?.correct ?? metaByKey.get(entry.key)?.text ?? '' });
      if (entry.reason === 'item_limit') itemLimit.push({ key: entry.key, kind: metaByKey.get(entry.key)?.kind ?? null, original: metaByKey.get(entry.key)?.correct ?? metaByKey.get(entry.key)?.text ?? '' });
    }
    const record = {
      stage, name, query, expected, missing,
      hitCount: expected.length - missing.length, expectedCount: expected.length,
      hitRate: `${expected.length - missing.length}/${expected.length}`,
      memCount: res.memories.length, memMax: limits.recallCount, memChars, memLimit: limits.recallChars,
      openCount: res.openThreads.length, openMax: limits.openCount, openChars, openLimit: limits.openChars,
      contextChars: count(res.context), evidenceChars, evidenceLimit: limits.evidenceChars,
      truncated, charBudget, itemLimit,
      selectedMemories: res.memories.map(row => ({ key: row.key, chars: 14 + count(rowLabel(row)) + count(row.text), text: row.text })),
      selectedOpen: res.openThreads.map(row => ({ key: row.key, chars: 14 + count(rowLabel(row)) + count(row.text), text: row.text })),
    };
    record.ms = performance.now() - start;
    record.bm25 = res.trace.candidates.filter(c => c.bm25Rank >= 0).length;
    assert(evidenceChars <= limits.evidenceChars);
    probes.push(record);
    console.log(
      `[${stage}] ${name} | mem ${record.memCount}/${record.memMax} (${record.memChars}/${record.memLimit}) ` +
      `| open ${record.openCount}/${record.openMax} (${record.openChars}/${record.openLimit}) ` +
      `| hit ${record.hitRate} | ctx ${record.contextChars} | ev ${record.evidenceChars}/${record.evidenceLimit} ` +
      `| trunc ${truncated.length} | drop ${charBudget.length}`
    );
    return record;
  };

  for (const stage of [1, 2, 3, 4, 5]) {
    for (const entry of memories.filter(item => item.stage === stage)) await addMemory(entry);
    for (const [day, user, assistant] of extraTurns.filter(([day]) => stageOfDay(day) === stage)) {
      await makeTurn({ user, assistant, day });
    }
    do {
      await index.sync();
      assert.equal(index.status().state, 'ready');
    } while (store.pendingCount());
    await runProbes(stage, probe);
  }


  const times = probes.map(p => p.ms).sort((a,b) => a-b);
  const summary = { probes: probes.length, hits: probes.reduce((n,p) => n+p.hitCount,0),
    expected: probes.reduce((n,p) => n+p.expectedCount,0), p95: times[Math.ceil(times.length * 0.95) - 1],
    bm25: index.status().bm25 ?? false };
  console.log(summary);
  if (process.env.PM_BENCH_REPORT) await writeFile(process.env.PM_BENCH_REPORT, JSON.stringify({summary, probes}, null, 2));
});
