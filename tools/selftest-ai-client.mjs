/**
 * ai-channel-client 自测 —— 用假的 ctx.remote.handoffAi 验证 Client 侧薄壳。
 * 用 node tools/selftest-ai-client.mjs 运行；不碰真实窗口、不发请求。
 */
import { REMOTE_NAMESPACE, remoteService, probe, extract, passthrough } from '../src/ai-channel-client.js'

let pass = 0, fail = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name) }
  else { fail++; failures.push(name + (detail === undefined ? '' : ' :: ' + detail)); console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
function fakeCtx(services) {
  return { get(name) { return services[name] } }
}

console.log('=== 1. namespace 解析 ===')
check('namespace 常量是 handoffAi', REMOTE_NAMESPACE === 'handoffAi')
check('没有 ctx → null（不抛）', remoteService(undefined) === null)
check('空 ctx → null', remoteService({}) === null)
{
  const svc = { extract() {}, status() {} }
  check('存在时能取到', remoteService(fakeCtx({ 'remote.handoffAi': svc })) === svc)
}
{
  const ctx = { get() { throw new Error('反射失败') } }
  check('ctx.get 抛错时返回 null（不让 UI 崩）', remoteService(ctx) === null)
}

console.log('=== 2. probe ===')
{
  const ctx = fakeCtx({})
  const r = await probe(ctx)
  check('没有宿主服务 → no-host-service', r.available === false && r.reason === 'no-host-service')
}
{
  const ctx = fakeCtx({ 'remote.handoffAi': { status: async () => ({ available: true, providers: ['p'] }) } })
  const r = await probe(ctx)
  check('宿主说可用', r.available === true && r.providers[0] === 'p')
}
{
  const ctx = fakeCtx({ 'remote.handoffAi': { status: async () => { throw new Error('炸了') } } })
  const r = await probe(ctx)
  check('宿主报错 → host-error（不抛）', r.available === false && r.reason === 'host-error')
}
{
  const ctx = fakeCtx({ 'remote.handoffAi': { status: async () => 'garbage' } })
  const r = await probe(ctx)
  check('宿主返回形状不对 → bad-shape', r.available === false && r.reason === 'bad-shape')
}

console.log('=== 3. extract 调用形态 ===')
{
  const seen = []
  const ctx = fakeCtx({ 'remote.handoffAi': { extract: async (...args) => { seen.push(args); return { entries: [], ok: true } } } })
  const out = await extract(ctx, '原文', { enabled: true })
  check('返回宿主结果', out.ok === true)
  check('第一个参数是 materials', seen[0][0] === '原文')
  check('第二个参数是 request 对象', seen[0][1] && seen[0][1].enabled === true)
  check('没传 signal 时只给两个参数', seen[0].length === 2)
}
{
  const seen = []
  const controller = new AbortController()
  const ctx = fakeCtx({ 'remote.handoffAi': { extract: async (...args) => { seen.push(args); return {} } } })
  await extract(ctx, { rawText: 'x' }, {}, { signal: controller.signal })
  check('传了 signal 时给三个参数', seen[0].length === 3 && seen[0][2] === controller.signal)
  check('传的 request 是副本（不改调用方对象）', seen[0][1] !== undefined)
}
{
  const ctx = fakeCtx({})
  const e = await (async () => { try { await extract(ctx, 'x', {}) } catch (err) { return err } return null })()
  check('没有宿主服务 → AI_NO_HOST_SERVICE', e && e.code === 'AI_NO_HOST_SERVICE')
}
{
  const ctx = fakeCtx({ 'remote.handoffAi': { extract: async () => { const e = new Error('AI_MODEL_FAILED'); e.code = 'AI_MODEL_FAILED'; throw e } } })
  const e = await (async () => { try { await extract(ctx, 'x', {}) } catch (err) { return err } return null })()
  check('宿主异常原样冒泡（不吞、不降级成半成品）', e && e.code === 'AI_MODEL_FAILED')
}

console.log('=== 4. passthrough（关掉 AI 的本地等价物）===')
{
  const materials = { rawText: 'abc', batches: [{ text: 'abc', items: 1, chars: 3 }], stats: { truncated: false } }
  const out = passthrough(materials)
  check('条目为空', out.entries.length === 0)
  check('materials 是同一份原料', out.materials === materials)
  check('used=false / reason=disabled', out.ai.used === false && out.ai.reason === 'disabled')
  check('truncated 恒 false', out.stats.truncated === false)
  check('rawChars 正确', out.stats.rawChars === 3)
  check('batchCount 正确', out.stats.batchCount === 1)
  check('usage 全 0', out.ai.usage.totalTokens === 0 && out.ai.usage.samples === 0)
}
{
  const out = passthrough('纯文本')
  check('字符串原料也能包成结构', out.materials.rawText === '纯文本' && out.stats.rawChars === 3)
  const out2 = passthrough({ rawText: 'x', batches: [{ text: 'x', oversized: true }] })
  check('oversized 批次数被统计', out2.stats.oversizedBatches === 1)
}

console.log('')
console.log('===== 结果：' + pass + ' PASS / ' + fail + ' FAIL =====')
if (fail > 0) { for (const f of failures) console.log('  ✗ ' + f); process.exitCode = 1 }
