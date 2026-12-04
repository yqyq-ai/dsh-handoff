/**
 * t6 接线分支自测（隔离，不碰真实窗口 / 不发真实请求）。
 * 覆盖：AI 精炼成功 / 硬失败不发半成品 / statement 校验回退 / P15 覆盖回退 /
 *       mode=off / 能力缺失降级 / 取消 / 进度文案（第 x/y 批 + 已用时）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

let captured = null
const reactShim = { createElement: () => null, useState: () => [null, () => {}], useEffect: () => {}, useCallback: (f) => f, useRef: (v) => ({ current: v }), useMemo: (f) => f() }
const store = new Map()
globalThis.window = {
  __ModuleLoader__: { load: (def) => { captured = def } },
  localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  setTimeout, clearTimeout, CSS: { escape: (s) => s },
}
globalThis.document = { getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, remove() {} }), head: { appendChild() {} }, body: { appendChild() {} } }
new Function('window', 'React', 'console', 'AbortController', src)(globalThis.window, reactShim, console, AbortController)
const api = captured.factory((n) => (n === 'react' ? reactShim : {}))

let pass = 0, fail = 0
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, detail === undefined ? '' : ':: ' + String(detail).slice(0, 300)) }
}

const SOURCE = 'session-src-0001'
const MODEL = { provider: 'p-x', model: 'm-x' }
const STRONG = '必须保留原文，一个字都不许改'
const GOAL = '把 refine 接进 buildHandoverPack'
const GOOD_REPLY = {
  entries: [
    { kind: 'constraint', statement: STRONG, rationale: '用户铁律', blocking: true },
    { kind: 'goal', statement: GOAL, rationale: '本次目标', blocking: false },
  ],
  learnings: ['发现 X'], pointers: ['lib/client.js'], nextSteps: ['跑 CDP 验收'],
}
const BAD_REPLY = { entries: [{ kind: 'constraint', statement: '必须保留原文（改写过的）', rationale: 'x', blocking: true }], learnings: [], pointers: [], nextSteps: [] }
const P15_REPLY = { entries: [{ kind: 'goal', statement: GOAL, rationale: 'x', blocking: false }], learnings: [], pointers: [], nextSteps: [] }

function makeHost(cfg) {
  cfg = cfg || {}
  const reply = cfg.reply !== undefined ? cfg.reply : GOOD_REPLY
  const sourceEvents = [
    { type: 'session', seq: 0, time: 1, data: {}, version: 4, id: SOURCE },
    { type: 'session/title', seq: 1, time: 2, data: { title: '接线测试会话' } },
    { type: 'user/message', seq: 2, time: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留原文，一个字都不许改。继续完成接线。' }] } },
    { type: 'goal/change', seq: 3, time: 4, data: { goal: { objective: GOAL } } },
    { type: 'turn/end', seq: 4, time: 5, data: { reason: { kind: 'stop' } } },
  ]
  const srcRecs = sourceEvents.map((e) => ({ type: 'event', event: e }))
  let refineRecords = []
  let refineId = ''
  let seqRefine = 0
  const log = { create: 0, prompt: 0, selectModel: 0, cancel: 0, archive: 0, events: 0 }
  const push = (type, data) => { seqRefine += 1; refineRecords.push({ type: 'event', event: { type, seq: seqRefine, time: 1000 + seqRefine, data } }) }
  const session = {
    async events(req) {
      log.events++
      const sid = req && req.address ? req.address.sessionId : ''
      if (refineId !== '' && sid === refineId) return { ok: true, value: { records: refineRecords.slice(), hasMore: false, cursor: seqRefine } }
      return { ok: true, value: { records: srcRecs, hasMore: false, cursor: 4 } }
    },
    async state(req) {
      const cur = req && req.sessionId === refineId ? seqRefine : 4
      return { ok: true, value: { cursor: cur, active: true, running: false, queue: [], pendingInput: [] } }
    },
    async projections(req) {
      if (cfg.abort) cfg.abort()
      return { ok: true, value: { kind: 'sequenced', values: { modelSelection: { lastUsed: MODEL, next: MODEL }, workingDirectory: 'C:\\work\\demo', contextPressure: { contextWindow: 1000000 } } } }
    },
    async create(req) {
      log.create++
      if (cfg.presetMissing) return { ok: false, error: { code: 'agent-preset/not-found', details: { available: ['standard', 'minimal'] } } }
      refineId = req.sessionId
      return { ok: true, value: { sessionId: refineId, agentPreset: 'handoff-refine' } }
    },
    async selectModel(req) { log.selectModel++; return { ok: true, value: { selected: { provider: req.provider, model: req.model } } } },
    async prompt(req) {
      log.prompt++
      const turn = log.prompt
      push('turn/start', { turn })
      const body = typeof reply === 'string' ? reply : JSON.stringify(reply)
      push('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: body }] } })
      push('turn/end', { turn, reason: { kind: 'completed' } })
      return { ok: true, value: { accepted: true } }
    },
    async cancel(req) { log.cancel++; return { ok: true, value: { accepted: true } } },
  }
  const workspace = {
    async create(req) { return { ok: true, value: { workspace: { workspaceId: 'ws-1', path: req.path }, created: false } } },
    async archiveSession(req) { log.archive++; return { ok: true, value: { archivedSessionIds: [req.sessionId] } } },
  }
  const ctx = {
    remote: { session },
    get(name) {
      if (name === 'remote.session') return session
      if (name === 'remote.workspace') return workspace
      if (name === 'remote') return { session, workspace }
      return undefined
    },
  }
  if (cfg.noCapability) { delete session.create; delete session.prompt; delete session.state }
  return { ctx, log }
}

async function run(cfg, opts) {
  cfg = cfg || {}; opts = opts || {}
  store.clear()
  if (opts.mode) store.set('dsh-session-handoff:model-mode', opts.mode)
  if (opts.abort) { const ac = new AbortController(); cfg.abort = () => ac.abort(); opts.signal = ac.signal }
  const host = makeHost(cfg)
  const details = []
  const unsub = api.subscribeHandoverProgress(SOURCE, (e) => {
    if (e && e.stage === 'refine' && typeof e.detail === 'string') details.push(e.detail)
    // v0.3.2：点「交接对话」现在每次都会弹「AI / 规则版」询问。
    // 自测里没人点按钮 —— 这里模拟使用者按 opts.answer（默认 'ai'）应答，
    // 否则询问会等到 10 分钟兜底超时。各段语义不变。
    if (e && e.stage === 'ask') api.answerBigSession(SOURCE, opts.answer || 'ai')
  })
  const pack = await api.buildHandoverPack(host.ctx, SOURCE, '请继续做完', opts.signal)
  unsub()
  return { pack, log: host.log, details }
}

const isRulePack = (pack) => pack.ok === true && pack.markdown.indexOf('AI 精修未启用') !== -1 && !pack.stats.aiUsed
const noHalf = () => api.__internals.pendingHandovers.size === 0

console.log('=== A. AI 精炼成功 ===')
{
  const { pack, log, details } = await run()
  check('A 成功：ok=true', pack.ok === true, JSON.stringify(pack).slice(0, 200))
  check('A 成功：markdown 声明走 AI 精修', pack.ok && pack.markdown.indexOf('AI 精修挑句') !== -1)
  check('A 成功：BINDING RECORD 含逐字强约束', pack.ok && pack.markdown.indexOf(STRONG) !== -1)
  check('A 成功：blocking:true 用 ! 开头', pack.ok && /^! \[E1\]/m.test(pack.markdown))
  check('A 成功：补了 source: seq-2', pack.ok && pack.markdown.indexOf('source: seq-2') !== -1)
  check('A 成功：AI learnings 落进 LEARNINGS', pack.ok && pack.markdown.indexOf('[AI] 发现 X') !== -1)
  check('A 成功：AI pointers 落进 POINTERS', pack.ok && pack.markdown.indexOf('[AI] lib/client.js') !== -1)
  check('A 成功：AI nextSteps 落进 NEXT STEPS', pack.ok && pack.markdown.indexOf('跑 CDP 验收') !== -1)
  check('A 成功：固定小节顺序仍成立', pack.ok && (function () {
    const order = ['## TASK', '## BINDING RECORD', '## STATE OF PLAY', '## LEARNINGS & LANDMINES', '## POINTERS', '## NEXT STEPS', '## OPEN QUESTIONS']
    let last = -1
    for (const hd of order) { const i = pack.markdown.indexOf(hd); if (i < 0 || i <= last) return false; last = i }
    return true
  })())
  check('A 成功：用户要求段逐字保留', pack.ok && pack.markdown.indexOf('请继续做完') !== -1)
  check('A 成功：用户要求段前缀不变', pack.ok && pack.markdown.indexOf('以下是我对新会话的要求：') !== -1)
  check('A 成功：八级标题顺序固定不变', pack.ok && (function () {
    const order = ['## TASK', '## BINDING RECORD', '## STATE OF PLAY', '## LEARNINGS & LANDMINES', '## POINTERS', '## NEXT STEPS', '## OPEN QUESTIONS', '以下是我对新会话的要求：']
    let last = -1
    for (const hd of order) { const i = pack.markdown.indexOf(hd); if (i < 0 || i <= last) return false; last = i }
    return true
  })(), pack.ok ? pack.markdown.slice(0, 400) : '')
  check('A 成功：BINDING 七个 kind 小节都在', pack.ok && (function () {
    for (const k of ['### goal', '### prohibition', '### constraint', '### decision', '### rejected_option', '### tool_schema', '### permission']) if (pack.markdown.indexOf(k) < 0) return false
    return true
  })())
  check('A 成功：空小节写「（无）」不省略', pack.ok && pack.markdown.indexOf('### prohibition\n（无）') !== -1)
  check('A 成功：每条都保留 rationale', pack.ok && (pack.markdown.match(/    rationale: /g) || []).length === 2, String((pack.markdown.match(/    rationale: /g) || []).length))
  check('A 成功：rationale 内容逐字', pack.ok && pack.markdown.indexOf('rationale: 用户铁律') !== -1 && pack.markdown.indexOf('rationale: 本次目标') !== -1)
  check('A 成功：AI learnings 落在 LEARNINGS 段内（injectAfterHeading 生效）', pack.ok && (function () {
    const i = pack.markdown.indexOf('## LEARNINGS & LANDMINES')
    const j = pack.markdown.indexOf('## POINTERS', i)
    const seg = pack.markdown.slice(i, j < 0 ? undefined : j)
    return seg.indexOf('- [AI] 发现 X') !== -1
  })(), pack.ok ? pack.markdown.slice(pack.markdown.indexOf('## LEARNINGS'), pack.markdown.indexOf('## POINTERS')) : '')
  check('A 成功：POINTERS 规则版「（无）」占位被 AI 条目替换', pack.ok && (function () {
    const i = pack.markdown.indexOf('## POINTERS'); const j = pack.markdown.indexOf('## NEXT STEPS', i)
    const seg = pack.markdown.slice(i, j < 0 ? undefined : j)
    return seg.indexOf('- [AI] lib/client.js') !== -1 && !/^（无）$/m.test(seg)
  })())
  check('A 成功：POINTERS 段含 AI 条目且无占位', pack.ok && pack.markdown.indexOf('## POINTERS\n- [AI] lib/client.js') !== -1)
  check('A 成功：stats.aiUsed=true / refineEntries=2', pack.ok && pack.stats.aiUsed === true && pack.stats.refineEntries === 2, JSON.stringify(pack.stats))
  check('A 成功：create/selectModel/prompt 各跑一次', log.create === 1 && log.selectModel === 1 && log.prompt === 1, JSON.stringify(log))
  check('A 成功：临时会话已归档', log.archive === 1, String(log.archive))
  check('A 成功：进度含 "第 1/1 批"', details.some((d) => d.indexOf('第 1/1 批') !== -1), JSON.stringify(details))
  check('A 成功：进度含 "已用时"', details.some((d) => d.indexOf('已用时') !== -1), JSON.stringify(details))
  check('A 成功：失败路径未误登记', noHalf())
}

console.log('=== B. 硬失败：preset 不存在 ===')
{
  const { pack } = await run({ presetMissing: true })
  check('B 硬失败：ok=false', pack.ok === false, JSON.stringify(pack).slice(0, 200))
  check('B 硬失败：code=REFINE_PRESET_MISSING', pack.code === 'REFINE_PRESET_MISSING', pack.code)
  check('B 硬失败：不返回 markdown（不发半成品）', !('markdown' in pack) || !pack.markdown)
  check('B 硬失败：绝不 setPendingHandover', noHalf())
}

console.log('=== C. statement 校验不过 → 回退规则版 + 黄字 ===')
{
  const { pack } = await run({ reply: BAD_REPLY })
  check('C 回退：ok=true（不报错）', pack.ok === true, JSON.stringify(pack).slice(0, 200))
  check('C 回退：是纯规则版', isRulePack(pack))
  check('C 回退：warnings 有回退黄字', Array.isArray(pack.warnings) && pack.warnings.some((w) => w.indexOf('回退纯规则版') !== -1), JSON.stringify(pack.warnings))
  check('C 回退：warnings 带具体 code', Array.isArray(pack.warnings) && pack.warnings.some((w) => w.indexOf('REFINE_STATEMENT_NOT_FOUND') !== -1), JSON.stringify(pack.warnings))
}

console.log('=== D. P15 漏 strongWords 基线 → 回退规则版 ===')
{
  const { pack } = await run({ reply: P15_REPLY })
  check('D P15 回退：ok=true', pack.ok === true, JSON.stringify(pack).slice(0, 200))
  check('D P15 回退：是纯规则版', isRulePack(pack))
  // A+C 放宽后（2026-11-08）：文案从「漏了 N 条」改成「覆盖率 X% 低于阈值」，
// 断言相应改为检查「覆盖率」语义，同时保留 P15 字样以便回溯到原判据。
check('D P15 回退：warnings 说明覆盖率低于阈值', Array.isArray(pack.warnings) && pack.warnings.some((w) => w.indexOf('覆盖率') !== -1 && w.indexOf('阈值') !== -1), JSON.stringify(pack.warnings))
}

console.log('=== E. 老版本残留 mode=off → 归一为 session，仍然弹窗；选规则版 → 纯规则 ===')
{
  // v0.3.3：'off' 已废弃。这里同时验证两件事：
  //   ① 残留值不会让弹窗被跳过（不传 answer 会等 10 分钟超时 → 测试会挂住，本身就是判据）；
  //   ② 弹窗里选「规则版」后不碰模型、warnings 说明原因。
  const { pack, log } = await run({}, { mode: 'off', answer: 'rule' })
  check('E off 残留：ok=true 且是纯规则版', isRulePack(pack), JSON.stringify(pack).slice(0, 200))
  check('E off 残留：create/prompt/selectModel 全 0', log.create === 0 && log.prompt === 0 && log.selectModel === 0, JSON.stringify(log))
  check('E off 残留：warnings 说明未调用模型', Array.isArray(pack.warnings) && pack.warnings.some((w) => w.indexOf('未调用模型') !== -1), JSON.stringify(pack.warnings))
}

console.log('=== F. 能力缺失（老宿主）→ 静默降级纯规则，不报错 ===')
{
  const { pack, log } = await run({ noCapability: true })
  check('F 能力缺失：ok=true 且是纯规则版', isRulePack(pack), JSON.stringify(pack).slice(0, 200))
  check('F 能力缺失：不抛错、不登记', noHalf())
  check('F 能力缺失：warnings 留可读降级原因', Array.isArray(pack.warnings) && pack.warnings.some((w) => w.indexOf('未提供完整精炼链路') !== -1), JSON.stringify(pack.warnings))
}

console.log('=== G. 取消 → HANDOFF_CANCELLED，输入框内容保留 ===')
{
  const { pack } = await run({}, { abort: true })
  check('G 取消：ok=false', pack.ok === false, JSON.stringify(pack).slice(0, 200))
  check('G 取消：code=HANDOFF_CANCELLED', pack.code === 'HANDOFF_CANCELLED', pack.code)
  check('G 取消：message 说明输入框内容保留', String(pack.message || '').indexOf('输入框内容保留') !== -1, pack.message)
  check('G 取消：不发半成品', !pack.markdown && noHalf())
}

console.log('---')
console.log('total', pass + fail, 'pass', pass, 'fail', fail)
process.exit(fail === 0 ? 0 : 1)
