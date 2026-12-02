import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewWrites } from '../dsh/write-review.mjs';
import { sourceStatements } from '../dsh/source-statements.mjs';
import { groundedMetadata, sourceBasisOf } from '../dsh/memory-contract.mjs';

const real = { mode: 'real' };
const rp = { mode: 'roleplay', worldId: 'fable', timelineId: 'harbor' };
function llm(result) {
  return { prepareCall: async () => ({ config: {}, async *stream(req) {
    const input = JSON.parse(req.messages[0].content[0].text);
    yield { type: 'block-end', block: { type: 'text', text: JSON.stringify(result(input)) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }) };
}
const accept = llm(({ candidates }) => ({ approved: candidates.map((_, i) => i), userSupported: [] }));
const signal = new AbortController().signal;
const e = (speaker, quote) => ({ speaker, quote });

test('两条写入路径都用原句表述次数和共同命名，并带上单独一句的累计限定', async () => {
  const user = '昨天我们一起核过两遍录音。这段练习叫「空谷」。以前做过多少没有清点。我们一起把这份目录取名为「秋扇」。';
  const candidates = [
    { key: 'count', kind: 'fact', text: '截至现在，用户和搭子已经核过两遍录音。', evidence: [e('user','一起核过两遍录音')] },
    { key: 'name', kind: 'fact', text: '用户给这份目录取名叫「秋扇」。', evidence: [e('user','这份目录取名为「秋扇」')] },
  ];
  for (const automatic of [false,true]) {
    const facts = await reviewWrites(accept, {}, real, { user, assistant: '' }, candidates, signal, false, automatic);
    assert(facts.some(f => f.text.includes('昨天双方一起核过两遍录音。这段练习叫「空谷」。以前做过多少没有清点。')));
    assert(facts.some(f => f.text.includes('双方一起把这份目录取名为')));
    assert(facts.every(f => f.metadata.subject === 'pair' && f.metadata.sourceBasis === 'user_statement'));
    for (const f of facts) assert.doesNotThrow(() => groundedMetadata(f.kind, f.metadata, f.evidence, real));
    assert(!facts.some(f => /截至现在|用户给这份/u.test(f.text)));
  }
  const known = sourceStatements({ user: '今天我们在聊天里对过一次版。历来一共对过九次。' }, real);
  assert(known.some(f => f.text.includes('历来一共对过九次')));
});

test('搭子的扩写可以按来源辨认，追问不形成事实，用户采纳可建立用户来源', async () => {
  const user = '本段只改约定，不写抵达。';
  const assistant = '我替你拉开了铜门。我们是在铜门碰面的吗？';
  const proposal = { key: 'door', kind: 'event', text: '搭子拉开铜门。', evidence: [e('assistant','我替你拉开了铜门。')] };
  const question = { key: 'ask', kind: 'fact', text: '碰面场次未定。', evidence: [e('assistant','我们是在铜门碰面的吗？')] };
  const rows = await reviewWrites(accept, {}, rp, { user, assistant }, [proposal,question],signal);
  assert.deepEqual(rows.map(r => [r.key,r.metadata.sourceBasis]), [['door','assistant_narration']]);
  const endorsed = '我确认两人已经打开铜门。';
  const yes = await reviewWrites(accept, {}, rp, { user:endorsed, assistant: '' },
    [{...proposal,text:'用户确认两人已打开铜门。',evidence:[e('user',endorsed)]}],signal);
  assert.equal(yes[0].metadata.sourceBasis,'user_statement');
  assert.equal(sourceBasisOf({ evidence:[{...e('assistant','我们要开门吗？'),status:'verified'}] }), 'assistant_proposal');
  assert.equal(sourceBasisOf({ manualAction:'manual_correct', metadata:rows[0].metadata }), undefined);
});

test('即使核对模型误批，多写出来的动作与道具也不能出现在用户陈述正文', async () => {
  const user = '这一幕，莺山铺开了图纸。'; const assistant = '图纸上有三枚红印，莺山把第一枚划掉了。';
  const candidate = { key:'scene', kind:'event', text:'莺山铺开了图纸，划掉第一枚红印。', evidence:[e('user','莺山铺开了图纸')] };
  const rows = await reviewWrites(accept, {}, rp, {user,assistant}, [candidate], signal);
  assert.equal(rows[0].text, user); assert.deepEqual(rows[0].evidence,[e('user',user)]);
});
