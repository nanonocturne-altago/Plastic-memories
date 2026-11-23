// A small, auditable real-model comparison. Both variants get the same synthetic
// conversations and generation budget. Baseline code comes from the sealed ZIP.
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { extractFacts } from '../dsh/extract.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const baseline = process.env.FISH_MEMORY_BASELINE_DIR;
assert(baseline, 'FISH_MEMORY_BASELINE_DIR must name source extracted from the sealed ZIP');
const old = (await import(pathToFileURL(join(resolve(baseline), 'dsh/extract.mjs')).href)).extractFacts;
const endpoint = process.env.FISH_MEMORY_EVAL_MODEL_URL || 'http://127.0.0.1:18440/v1';
const model = process.env.FISH_MEMORY_EVAL_MODEL || 'qwen3-0.6b';
const output = resolve(process.env.FISH_MEMORY_EVAL_REPORT || join(root, '../coding_records/2026-11-19_fish-memory-dialogue-context/comparison'));
const samples = JSON.parse(await readFile(join(root, 'eval/dialogue-memory.json'), 'utf8'));
const runs = [];
for (const sample of samples) {
  for (const variant of ['baseline', 'upgraded']) {
    let usage = null, raw = '', elapsedMs;
    const llm = { prepareCall: async () => ({ config: {}, async *stream(request) {
      const started = performance.now();
      const response = await fetch(endpoint + '/chat/completions', { method: 'POST', signal: AbortSignal.timeout(45000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, temperature: 0, seed: 42,
          max_tokens: 650, stream: false, chat_template_kwargs: { enable_thinking: false }, response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: request.system }, ...request.messages.map(message => ({ role: message.role,
            content: message.content.map(block => block.text).join('\n') }))] }) });
      if (!response.ok) throw new Error('evaluation model HTTP ' + response.status);
      const body = await response.json(); usage = body.usage; raw = body.choices?.[0]?.message?.content ?? '';
      elapsedMs = Math.round(performance.now() - started);
      yield { type: 'block-end', block: { type: 'text', text: raw } };
      yield { type: 'finish', reason: { kind: body.choices?.[0]?.finish_reason === 'stop' ? 'stop' : 'length' } };
    } }) };
    let memories = [], error = null;
    try { memories = await (variant === 'baseline' ? old : extractFacts)(llm, { provider: 'local', model },
      variant === 'baseline' ? sample.user : { user: sample.user, assistant: sample.assistant, scope: sample.scope, turnId: sample.id },
      sample.known ?? [], new AbortController().signal); }
    catch (failure) { error = failure.message; }
    const hits = sample.required.map(patterns => memories.some(memory => patterns.every(pattern => new RegExp(pattern, 'u').test(memory.text))));
    const forbidden = memories.filter(memory => sample.forbidden.some(pattern => new RegExp(pattern, 'u').test(memory.text)));
    const falseAgreement = Boolean(sample.noConfirmedPair && memories.some(memory => memory.kind === 'open_thread'
      && (memory.metadata?.subject ?? 'pair') === 'pair' && (memory.metadata?.status ?? 'confirmed') === 'confirmed'));
    const completion = !sample.completionKey || memories.some(memory => memory.key === sample.completionKey
      && memory.kind === 'open_thread' && memory.metadata?.status === 'completed');
    runs.push({ sample: sample.id, variant, scope: sample.scope, memories, hits, forbidden: forbidden.length,
      falseAgreement, completion, usage, elapsedMs, error, raw });
    console.log(JSON.stringify({ sample: sample.id, variant, retained: hits.filter(Boolean).length, expected: hits.length,
      forbidden: forbidden.length, falseAgreement, completion, elapsedMs, error }));
  }
}
const totals = Object.fromEntries(['baseline', 'upgraded'].map(variant => {
  const selected = runs.filter(run => run.variant === variant);
  return [variant, { requiredRetained: selected.flatMap(run => run.hits).filter(Boolean).length,
    requiredTotal: selected.flatMap(run => run.hits).length, forbiddenMemories: selected.reduce((n, run) => n + run.forbidden, 0),
    falseAgreements: selected.filter(run => run.falseAgreement).length, completionPassed: selected.find(run => run.sample === 'completed-agreement')?.completion,
    errors: selected.filter(run => run.error).length, meanMs: Math.round(selected.reduce((n, run) => n + (run.elapsedMs ?? 0), 0) / selected.length),
    promptTokens: selected.reduce((n, run) => n + (run.usage?.prompt_tokens ?? 0), 0),
    completionTokens: selected.reduce((n, run) => n + (run.usage?.completion_tokens ?? 0), 0) }];
}));
await mkdir(output, { recursive: true });
await writeFile(join(output, 'results.json'), JSON.stringify({ model, endpoint, maxOutputTokens: 650, temperature: 0, seed: 42,
  source: resolve(baseline), generatedAt: new Date().toISOString(), limitations: 'Ten synthetic cases; local small model; exact-content scoring; not a general recall-accuracy benchmark.', totals, runs }, null, 2) + '\n');
await writeFile(join(output, 'report.md'), `# 双边记忆提取对照\n\n模型：${model}；每次输出预算 650 tokens；temperature=0，seed=42。旧版源码取自封存包，均不使用私人对话。\n\n| 指标 | 0.2 基线 | 升级版 |\n| --- | ---: | ---: |\n` + [
  ['目标信息保留', 'requiredRetained'], ['目标信息总数', 'requiredTotal'], ['不应保存的记忆', 'forbiddenMemories'],
  ['把提议当作共识', 'falseAgreements'], ['已完成约定状态正确', 'completionPassed'], ['提取错误', 'errors'],
  ['平均耗时 ms', 'meanMs'], ['输入 tokens', 'promptTokens'], ['输出 tokens', 'completionTokens'],
].map(([title, key]) => `| ${title} | ${totals.baseline[key]} | ${totals.upgraded[key]} |`).join('\n') + '\n\n限制：仅 10 个合成样本和本机小模型，目标信息按固定内容匹配评分。用于检查双方信息是否进入记忆、提议与完成状态是否保存，不能据此推断日常聊天的总体准确率。详见 results.json 的逐样本输入标识、输出、证据和错误。\n');
console.log(JSON.stringify({ report: output, totals }));
