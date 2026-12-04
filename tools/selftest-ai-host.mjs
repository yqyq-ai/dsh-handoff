/**
 * ai-host 自测 —— 用假的 ctx / 假的 llm 流验证 Host 半胶水层。
 * 用 node tools/selftest-ai-host.mjs 运行；不碰真实宿主、不碰网络、不发请求。
 *
 * 验的是：collectStream 的分片聚合 / finish 语义 / usage 捕获；
 *        resolveCallModel 的回落顺序；
 *        HandoffAiServiceBase.extract 的整链（含一次多批 + 失败即报错）；
 *        apply() 在协议包缺失时**不抛**（只降级）。
 */
import { collectStream, resolveCallModel, apply, __internals } from '../lib/index.js'
import { AiChannelError, AiModelError } from '../src/ai-channel.js'

let pass = 0, fail = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name) }
  else { fail++; failures.push(name + (detail === undefined ? '' : ' :: ' + detail)); console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}

/** 造一个假 chunk 流。 */
function fakeStream(chunks) {
  return {
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }
}

/** 造一个假 llm 服务。 */
function fakeLlm(opts) {
  const options = opts || {}
  const calls = []
  return {
    calls: calls,
    stream(request) {
      calls.push(request)
      if (options.throwOnStream) throw new Error('boom')
      const script = options.chunksByCall ? options.chunksByCall(calls.length - 1, request) : options.chunks
      return fakeStream(script)
    },
    listProviders() { return Promise.resolve(options.providers || []) },
    listModels(provider) { return Promise.resolve(options.models ? options.models(provider) : []) },
  }
}

/** 造一个假 ctx。 */
function fakeCtx(services) {
  const logs = { info: [], warn: [] }
  return {
    logs: logs,
    get(name) { return services[name] },
    logger: {
      info(msg) { logs.info.push(msg) },
      warn(msg) { logs.warn.push(msg) },
    },
  }
}

console.log('=== 1. collectStream ===')
{
  const llm = fakeLlm({ chunks: [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '你' },
    { type: 'text-delta', index: 0, text: '好' },
    { type: 'reasoning-delta', index: 1, text: '（思考，不收）' },
    { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } },
    { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] })
  const out = await collectStream(llm, { provider: 'p', model: 'm', messages: [{ role: 'user', content: [] }] })
  check('只拼 text-delta', out.text === '你好', out.text)
  check('usage 被捕获', out.usage && out.usage.inputTokens === 7)
  check('finish 被捕获', out.finish && out.finish.kind === 'stop')
  check('块元数据不混进正文', out.text.indexOf('思考') === -1)
  check('chunk 计数正确', out.chunks === 7, String(out.chunks))
}
{
  const llm = fakeLlm({ chunks: [
    { type: 'text-delta', index: 0, text: '半截' },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '限流' } } },
  ] })
  const out = await collectStream(llm, { provider: 'p', model: 'm', messages: [] })
  check('错误 finish 原样带出（不吞）', out.finish.kind === 'error' && out.finish.failure.code === 'RATE_LIMIT')
  check('错误时也已收集到半截文本（由上层决定不发）', out.text === '半截')
}
{
  const out = await (async () => { try { await collectStream(null, { provider: 'p', model: 'm', messages: [] }) } catch (e) { return e } return null })()
  check('没有 llm 服务 → AI_NO_LLM', out instanceof AiChannelError && out.code === 'AI_NO_LLM')
}
{
  const llm = fakeLlm({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }] })
  await collectStream(llm, { provider: 'p', model: 'm', messages: [], maxTokens: 100, temperature: 0.2 })
  check('可选参数透传给 stream', llm.calls[0].maxTokens === 100 && llm.calls[0].temperature === 0.2)
  check('必填参数在', llm.calls[0].provider === 'p' && llm.calls[0].model === 'm')
}

console.log('=== 2. resolveCallModel ===')
{
  const r = await resolveCallModel(fakeLlm({}), { provider: 'x', model: 'y' })
  check('显式指定优先', r.provider === 'x' && r.model === 'y' && r.source === 'explicit')
}
{
  const r = await resolveCallModel(fakeLlm({ providers: ['p1', 'p2'], models: (p) => (p === 'p2' ? ['m1'] : []) }), {})
  check('没指定时取第一个可用', r.provider === 'p2' && r.model === 'm1' && r.source === 'first-available')
  check('回落时带 warning', typeof r.warning === 'string' && r.warning.length > 0)
}
{
  const e = await (async () => { try { await resolveCallModel(fakeLlm({ providers: [] }), {}) } catch (err) { return err } return null })()
  check('没有可用模型 → AI_NO_MODEL', e instanceof AiChannelError && e.code === 'AI_NO_MODEL')
}

console.log('=== 3. extract 整链（假 llm）===')
const BaseClass = __internals.HandoffAiServiceBase
function makeService(services) {
  const instance = Object.create(BaseClass.prototype)
  instance.ctx = fakeCtx(services)
  return instance
}
{
  const llm = fakeLlm({
    chunksByCall: (i) => i === 0
      ? [
          { type: 'text-delta', index: 0, text: '[{"kind":"constraint","statement":"不许删除文件","source":{"ref":"seq-1"},"blocking":true}]' },
          { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
          { type: 'finish', reason: { kind: 'stop' } },
        ]
      : [
          { type: 'text-delta', index: 0, text: '[{"kind":"goal","statement":"把插件做完","source":{"ref":"seq-2"},"blocking":false}]' },
          { type: 'usage', usage: { inputTokens: 50, outputTokens: 10 } },
          { type: 'finish', reason: { kind: 'stop' } },
        ],
  })
  const service = makeService({ llm: llm })
  const materials = {
    rawText: '第一条\n第二条',
    batches: [{ text: '第一条\n', items: 1, chars: 4 }, { text: '第二条', items: 1, chars: 3 }],
    goals: [], failures: [], suspects: [], todos: null, environment: null,
  }
  const out = await service.extract(materials, { provider: 'pp', model: 'mm' })
  check('两批各调一次 stream', llm.calls.length === 2, String(llm.calls.length))
  check('条目合并成功', out.entries.length === 2)
  check('token 累加两批', out.ai.usage.inputTokens === 150 && out.ai.usage.samples === 2)
  check('模型来源记为 explicit', out.ai.model.source === 'explicit')
  check('truncated 恒 false', out.stats.truncated === false)
  check('调用用的是指定模型', llm.calls[0].model === 'mm')
}
{
  // 第二批报错 → extract 整体失败，不返回任何条目
  const llm = fakeLlm({
    chunksByCall: (i) => i === 0
      ? [{ type: 'text-delta', index: 0, text: '[]' }, { type: 'finish', reason: { kind: 'stop' } }]
      : [{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: '鉴权失败' } } }],
  })
  const service = makeService({ llm: llm })
  const materials = { rawText: 'a\nb', batches: [{ text: 'a\n', items: 1 }, { text: 'b', items: 1 }] }
  let thrown = null
  try { await service.extract(materials, { provider: 'p', model: 'm' }) } catch (e) { thrown = e }
  check('第二批 AUTH 失败 → 抛 AiModelError', thrown instanceof AiModelError)
  check('错误里带 provider 稳定 code', thrown && thrown.details && thrown.details.code === 'AUTH')
}
{
  const service = makeService({ llm: fakeLlm({}) })
  const e = await (async () => { try { await service.extract('x', {}) } catch (err) { return err } return null })()
  check('没有可用模型时 extract 报 AI_NO_MODEL（不返回半成品）', e instanceof AiChannelError && e.code === 'AI_NO_MODEL')
}
{
  const service = makeService({ llm: fakeLlm({ providers: [] }) })
  const out = await service.status()
  check('status: 没有 provider → available=false', out.available === false)
}
{
  const service = makeService({ llm: fakeLlm({ providers: ['p1'] }) })
  const out = await service.status()
  check('status: 有 provider → available=true', out.available === true && out.providers[0] === 'p1')
  check('status 带批次上限', out.batchCharLimit === 400000)
}
{
  const service = makeService({})
  const out = await service.status()
  check('status: 没有 llm → no-llm-service', out.available === false && out.reason === 'no-llm-service')
}

console.log('=== 4. apply 的行为（按当前环境分支）===')
{
  // 协议包能不能解析，取决于运行环境：
  //   · 本机没装 profile / 环境变量缺失 → 解析失败 → 应降级；
  //   · 装了 DSH profile → 解析成功（apply 会走正常挂载）。
  // 所以不能假设一定是哪一种，必须按实际结果分支断言。
  const protocol = await __internals.resolveProtocol()
  if (protocol === null) {
    console.log('   （本环境解析不到协议包 → 验降级路径）')
    const ctx = fakeCtx({})
    let thrown = null
    let returned
    try { returned = await apply(ctx) } catch (e) { thrown = e }
    check('协议包缺失时 apply 不抛', thrown === null, thrown && thrown.message)
    check('协议包缺失时 apply 返回 undefined（降级）', returned === undefined)
    check('降级时写了一条 warn 日志', ctx.logs.warn.length === 1, JSON.stringify(ctx.logs.warn))
  } else {
    console.log('   （本环境能解析到协议包 → 验正常挂载路径）')
    const ctx = fakeCtx({})
    // Service 构造器会调 ctx.reflect.provide() 自行注册
    ctx.reflect = { provide: () => {} }
    let thrown = null
    let returned
    try { returned = await apply(ctx) } catch (e) { thrown = e }
    check('协议包可用时 apply 不抛', thrown === null, thrown && thrown.message)
    check('协议包可用时 apply 返回 undefined（不能返回 Service 实例）', returned === undefined)
    check('协议包可用时写了 mount 日志', ctx.logs.info.length === 1, JSON.stringify(ctx.logs.info))
  }
}
{
  const protocol = await __internals.resolveProtocol()
  check('resolveProtocol 结果被缓存（不是每次重新 import）', await __internals.resolveProtocol() === protocol)
}

console.log('')
console.log('===== 结果：' + pass + ' PASS / ' + fail + ' FAIL =====')
if (fail > 0) { for (const f of failures) console.log('  ✗ ' + f); process.exitCode = 1 }
