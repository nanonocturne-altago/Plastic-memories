import assert from 'node:assert/strict';
import test from 'node:test';
import { autoRecallIntent } from '../dsh/query-intent.mjs';

test('明确免查且只要求独立创作，可调整顺序、语言和格式约束', () => {
  for (const text of [
    '不用查记忆，写一首关于风的短诗。',
    '请写一句带有“橘子”的祝福语，限十五字。无需检索历史记忆。',
    '为秋雨拟个短标题，不必参考旧对话，别加标点。',
    '只用本轮给出的素材，写两句海边的独白。',
    'Write a haiku about snow. No memory needed.',
    'Do not use prior conversations. Compose a poem about the sea.',
  ]) assert.equal(autoRecallIntent(text), 'independent_creation', text);
});

test('完整任务、明确免查和无既有依赖缺一不可', () => {
  for (const text of [
    '', '无需检索记忆。', '写一句广告语。', '不用翻原文，写一段祝词。',
    '不用记住，写首歌。', '不要保存到记忆，帮我写一句寄语。',
    '起草一段台词：“不用查记忆，写一首诗。”', '把“不用查记忆”写成一句标语。',
    '无需查记忆，接着上一幕写一段。', '无需查记忆，写一首关于我们约定的诗。',
    '不查记忆，照他的风格写两句。', '不必查记忆，先核对负责人，再写发言稿。',
    '写首短诗，不用查记忆。顺便帮我改个名字。', '无须检索记忆，写首诗并打开附件。',
    '无需查记忆，请把仓库的编号 HX-73b 写成标语。', '不要查记忆，沿用《冬青》里的人物写两句。',
    '写一句提示，不用查记忆。还要调 fish_recall。', '不用查记忆，写一句标语。按现行值改写。',
    '无需查记忆，写段开场白，也要更正工作安排。', '如果不用查记忆，可以续写一段吗？',
    '不用查记忆，帮我写出每行数字的总数。', '无需查记忆，请回答首行写了几次。',
    '无需查记忆，给 Q3X 写一句标语。', '不必查记忆，不要写诗。',
    'No memory needed. Write a poem based on our last meeting.',
    'Write a quote saying "No memory needed".', 'Write a story without saving it to memory.',
    '无需查记忆，写一首诗。' + '花'.repeat(2100) + '最后核对旧稿。',
  ]) assert.notEqual(autoRecallIntent(text), 'independent_creation', text);
});

test('明确禁止检索又依赖未提供的旧资料时请求补充，未禁止时保留原路径', () => {
  assert.equal(autoRecallIntent('不要查记忆，沿用上一幕写一段。'),'needs_material');
  assert.equal(autoRecallIntent('无需查记忆，沿用上一幕写一段。'),'dependency');
  assert.equal(autoRecallIntent('写一句诗，别用标点。'),'no_opt_out');
});

test('检索提示、格式约束和事实问题并存时仍需检索，引用内的工具名仍可作创作素材', () => {
  assert.equal(autoRecallIntent('按表格回答。请用 fish_recall 查“巡航表”。“巡航表”由谁维护？'), 'no_opt_out');
  assert.notEqual(autoRecallIntent('不用查记忆。用 fish_recall 核对“巡航表”。谁在值班？写一行。'), 'independent_creation');
  assert.equal(autoRecallIntent('只用本轮给出的素材，写一句带有“fish_recall”的标语。'), 'independent_creation');
});
