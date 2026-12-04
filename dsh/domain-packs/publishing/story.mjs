// Older scenes sometimes omitted an explicit progress marker or mixed an
// appointment with a checkpoint. These fallbacks are confined to opt-in reads.
export const sceneAction = quote => /落在|落到|系上|扣在|收进|压进|放入|插入|放进|绣好|走到|合上|收起|打开/u.test(quote);
export const independentScene = quote => /落在|落到|掉进|钻进|嵌入|关上|推开|响了|停了|下起了|熄灭了/u.test(quote);
export const progressWitness = quote => Boolean(quote)
  && !/(?:也许|或许|假如|如果|可能|计划|打算|改约|集合点|集合地点|原约|[？?])/u.test(quote)
  && /(?:已经|已将|已把|了|完毕|一遍|一声|停在|写到)/u.test(quote);

export const meetingCheckpoint = text => '旧库有些地点摘要附有当时的停笔描述。另按来源回合，最近一次明确的动作是：'
  + text + '。只问地点时只答地点，不将较早场景说成现在的停笔点。';
