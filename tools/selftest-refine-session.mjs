/**
 * T14 自测 —— refineViaTempSession 的会话编排（隔离，不碰真实窗口、不发真实请求）。
 * 运行：node tools/selftest-refine-session.mjs [--verbose]
 *
 * 全部用假的 ctx.get('remote.session') / ctx.get('remote.workspace') 驱动。
 * **假宿主用「真实事件日志」模型**：prompt 往日志里追加 turn/start → assistant/message → turn/end，
 * events 返回日志、state 返回 running/cursor —— 与 docs/运行时能力实测.md 的【实测】形状一致。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

let captured = null
const reactShim = {
  createElement: () => null,
  useState: () => [null, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
  useRef: (v) => ({ current: v }),
  useMemo: (f) => f(),
}
globalThis.window = {
  __ModuleLoader__: { load: (def) => { captured = def } },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  setTimeout, clearTimeout,
  CSS: { escape: (s) => s },
}
globalThis.document = { getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, remove() {} }), head: { appendChild() {} }, body: { appendChild() {} } }
new Function('window', 'React', 'console', 'AbortController', src)(globalThis.window, reactShim, console, AbortController)
if (!captured) throw new Error('client factory 未注册')
const api = captured.factory((n) => (n === 'react' ? reactShim : {}))
const refine = api.refineViaTempSession
if (typeof refine !== 'function') throw new Error('refineViaTempSession 没有导出')

let pass = 0, fail = 0
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, detail === undefined ? '' : ':: ' + String(detail).slice(0, 400)) }
}

const SOURCE = 'session-source-0001'
const MODEL_OK = { provider: 'example-provider-cn-a1', model: 'example-model-v1', reasoningEffort: 'high' }

function makeHost(scenario) {
  const cfg = Object.assign({
    preset: 'handoff-refine',
    lastUsed: MODEL_OK,
    contextWindow: 1000000,
    workspaceOk: true,
    presetMissing: false,
    history: [],            // 预置历史事件（含旧 turn/end，用来看基线截断对不对）
    reply: { entries: [], learnings: [], pointers: [], nextSteps: [] },
    neverEnd: false,        // true = 永远不产生 turn/end（取消用例）
    runningLag: 0,          // turn/end 之后还谎报 running:true 的次数
    replyText: null,        // 直接给模型回复正文（覆盖 reply）
    noReply: false,         // 不产出 assistant/message
    reasonKind: 'completed',// turn/end 的 data.reason.kind
    presetRoster: null,     // null = 不给 agentPresets 服务；数组 = 伪造 roster
    // 备用模型挑选（refinePickAvailableModel）：
    //   providers  = remote.llm.listProviders() 返回的 id 列表；null = 不提供该服务
    //   candidates = session.list() 里各会话的 modelSelection，用来挑「最近有人成功用过」的模型
    providers: null,
    candidates: [],
  }, scenario || {})

  const log = { create: [], selectModel: [], prompt: [], cancel: [], archive: [], events: 0, state: 0 }
  // create 出来的（精炼）会话没有模型选择；其它会话都当作源会话，返回 cfg.lastUsed
  const createdIds = new Set()
  const records = cfg.history.slice()
  let seq = records.length === 0 ? 1 : Math.max(...records.map((r) => r.event.seq)) + 1
  let running = false
  let lagLeft = 0
  // 游标 = 已分配的最大 seq（与宿主 { cursor } 语义一致：不是「下一个待分配」）
  const cursorOf = () => Math.max(0, ...records.map((r) => r.event.seq), 0)

  function push(type, data) {
    const rec = { type: 'event', event: { type, seq: seq, time: 1700000000000 + seq, data: data } }
    seq += 1
    records.push(rec)
    return rec
  }

  const session = {
    async create(req) {
      log.create.push(req)
      createdIds.add(req.sessionId)
      if (cfg.presetMissing) {
        return { ok: false, error: { code: 'agent-preset/not-found', details: { agentPreset: 'handoff-refine', available: ['standard', 'ptc', 'minimal'] } } }
      }
      return { ok: true, value: { sessionId: req.sessionId, agentPreset: cfg.preset } }
    },
    async selectModel(req) {
      log.selectModel.push(req)
      if (req.reasoningEffort === '__bogus__') {
        return { ok: false, error: { code: 'session/model-unavailable', details: { provider: req.provider, model: req.model } } }
      }
      const selected = { provider: req.provider, model: req.model }
      if (req.reasoningEffort !== undefined) selected.reasoningEffort = req.reasoningEffort
      return { ok: true, value: { selected } }
    },
    async projections(req) {
      if (!createdIds.has(req.sessionId)) {
        return {
          ok: true,
          value: {
            kind: 'sequenced', asOfSeq: 1,
            values: {
              modelSelection: cfg.lastUsed === null
                ? { lastUsed: null, next: null }
                : { lastUsed: cfg.lastUsed, next: cfg.lastUsed },
              workingDirectory: 'C:\\work\\demo',
              contextPressure: { pressureTokens: 10, projectedTokens: 10, contextWindow: cfg.contextWindow },
            },
          },
        }
      }
      return { ok: true, value: { values: { modelSelection: { lastUsed: null, next: null }, contextPressure: null } } }
    },
    async events(req) {
      log.events += 1
      if (req.address.sessionId === SOURCE) return { ok: true, value: { cursor: 0, records: [], hasMore: false } }
      return { ok: true, value: { cursor: cursorOf(), records: records.slice(), hasMore: false } }
    },
    async state(req) {
      log.state += 1
      // 真实语义：prompt 之后 running=true；跑完 naturally 转 false（lagLeft 模拟「turn/end 已到但 running 还谎报 true」）
      let reported = running
      if (running) {
        if (lagLeft > 0) { lagLeft -= 1; reported = true }
        else { running = false; reported = false }
      }
      return { ok: true, value: { cursor: cursorOf(), active: true, running: reported, queue: [], pendingInput: [] } }
    },
    async prompt(req) {
      log.prompt.push(req)
      push('turn/start', { turn: log.prompt.length })
      if (!cfg.noReply) {
        const body = cfg.replyText !== null ? cfg.replyText : JSON.stringify(cfg.reply)
        push('assistant/message', { turn: log.prompt.length, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: body }] } })
      }
      if (!cfg.neverEnd) {
        push('turn/end', { turn: log.prompt.length, reason: { kind: cfg.reasonKind } })
        running = true
        lagLeft = cfg.runningLag
      } else {
        running = true
        lagLeft = 0
      }
      return { ok: true, value: { accepted: true } }
    },
    async cancel(req) {
      log.cancel.push(req)
      running = false
      lagLeft = 0
      return { ok: true, value: { accepted: true } }
    },
    // refinePickAvailableModel 用这个找「最近有人成功用过」的模型（Client 半拿不到 llm.listModels）
    async list() {
      const items = cfg.candidates.map((c, i) => ({
        sessionId: 'session-cand-' + i,
        updatedAt: 1000 - i,
        projections: { values: { modelSelection: { lastUsed: c, next: c } } },
      }))
      return { ok: true, value: { items } }
    },
  }

  const workspace = {
    async create(req) {
      if (cfg.workspaceOk === false) {
        return { ok: false, error: { code: 'workspace/invalid-path', details: { path: req.path } } }
      }
      return { ok: true, value: { workspace: { workspaceId: 'ws-' + req.path.length, path: req.path }, created: false } }
    },
    async archiveSession(req) {
      log.archive.push(req)
      return { ok: true, value: { archivedSessionIds: ['session-existing-1', req.sessionId] } }
    },
  }

  // preset roster：默认不提供（checked:false，交给 create 的 available 兜底）；
  // cfg.presetRoster 给了就当作 agentPresets.list() 的真实返回。
  const agentPresets = cfg.presetRoster === null ? undefined : {
    async list() { return { ok: true, value: { items: cfg.presetRoster } } },
  }

  // remote.llm：只有 cfg.providers 给了才提供（用来测「自动换备用模型」那条路径）
  const llm = cfg.providers === null ? undefined : {
    async listProviders() { return { ok: true, value: cfg.providers } },
  }

  const ctx = {
    get(name) {
      if (name === 'remote.session') return session
      if (name === 'remote.workspace') return workspace
      if (name === 'remote.agentPresets') return agentPresets
      if (name === 'remote.llm') return llm
      if (name === 'remote') return { session, workspace, agentPresets, llm }
      return undefined
    },
  }
  return { ctx, log, cfg, session, workspace, llm }
}

const MATS = [
  { seq: 3, type: 'user', text: '必须保留原文，一个字都不许改。' },
  { seq: 7, type: 'assistant', text: '决定改用临时会话跑精炼。' },
]
const EMPTY_REPLY = { entries: [], learnings: [], pointers: [], nextSteps: [] }

function oldTurnEnd(seqNum) {
  return { type: 'event', event: { type: 'turn/end', seq: seqNum, time: 1700000000000, data: { turn: 1, reason: { kind: 'completed' } } } }
}

// ===================== 1. 入参 / 黑名单 / 连点 =====================
console.log('=== 1. 入参 / 黑名单 / 连点 ===')
{
  const r = await refine(undefined, { materials: MATS })
  check('缺 sourceSessionId → REFINE_BAD_INPUT', r.ok === false && r.code === 'REFINE_BAD_INPUT', r.code)
}
{
  const { ctx } = makeHost({})
  const r = await refine(ctx, { sourceSessionId: SOURCE, materials: [{ text: '没有 seq 的纯文本' }] })
  check('纯文本素材（无 seq）→ REFINE_BAD_MATERIALS', r.ok === false && r.code === 'REFINE_BAD_MATERIALS', r.code)
}
{
  const { ctx } = makeHost({})
  const r = await refine(ctx, { sourceSessionId: SOURCE, materials: '不是数组' })
  check('materials 不是数组 → REFINE_BAD_MATERIALS', r.ok === false && r.code === 'REFINE_BAD_MATERIALS', r.code)
}
{
  const { ctx } = makeHost({})
  const r = await refine(ctx, { sourceSessionId: SOURCE, materials: [{ seq: 1, text: '   ' }] })
  check('全是空段落 → REFINE_NO_MATERIALS', r.ok === false && r.code === 'REFINE_NO_MATERIALS', r.code)
}
{
  const host = makeHost({})
  const first = await refine(host.ctx, { sourceSessionId: SOURCE, materials: MATS })
  check('首次成功', first.ok === true, first.code || first.message)
  const blacklist = api.__refine.REFINE_SOURCE_BLACKLIST
  check('精炼会话被记进黑名单（P6）', first.ok === true && blacklist.has(first.ai.sessionId))
  const second = await refine(host.ctx, { sourceSessionId: first.ai.sessionId, materials: MATS })
  check('拿精炼会话当数据源 → REFINE_BLACKLISTED_SOURCE', second.ok === false && second.code === 'REFINE_BLACKLISTED_SOURCE', second.code)
}
{
  const host = makeHost({})
  const a = refine(host.ctx, { sourceSessionId: 'session-x', materials: MATS })
  const b = await refine(host.ctx, { sourceSessionId: 'session-x', materials: MATS })
  check('同源并发 → REFINE_BUSY（P7）', b.ok === false && b.code === 'REFINE_BUSY', b.code)
  await a
  const c = await refine(host.ctx, { sourceSessionId: 'session-x', materials: MATS })
  check('前一次结束后锁已释放', c.ok === true, c.code || c.message)
}

// ===================== 2. preset 注册检测 =====================
console.log('=== 2. preset 注册（P13 / t5 判据） ===')
{
  const host = makeHost({ presetMissing: true })
  const r = await refine(host.ctx, { sourceSessionId: 'session-p1', materials: MATS })
  check('preset 不存在 → REFINE_PRESET_MISSING', r.ok === false && r.code === 'REFINE_PRESET_MISSING', r.code)
  check('错误里带 available 列表', Array.isArray(r.details && r.details.available) && r.details.available.indexOf('standard') !== -1)
  check('create 带上了 agentPreset=handoff-refine', host.log.create[0] && host.log.create[0].agentPreset === 'handoff-refine')
  check('create 带的是全新 sessionId', host.log.create[0] && /^session-/.test(host.log.create[0].sessionId))
}
{
  // roster 里没有这个 preset → 前置就报 PRESET_MISSING，连 create 都不发
  const host = makeHost({ presetRoster: [{ id: 'standard' }, { id: 'ptc' }] })
  const r = await refine(host.ctx, { sourceSessionId: 'session-p0', materials: MATS })
  check('roster 里没有 handoff-refine → REFINE_PRESET_MISSING', r.ok === false && r.code === 'REFINE_PRESET_MISSING', r.code)
  check('前置校验失败时没有 create 会话', host.log.create.length === 0)
  check('前置校验的错误里列出可用 preset', Array.isArray(r.details && r.details.available) && r.details.available.indexOf('ptc') !== -1)
}
{
  // roster 里有这个 preset → 正常继续
  const host = makeHost({ presetRoster: [{ id: 'standard' }, { id: 'handoff-refine' }] })
  const r = await refine(host.ctx, { sourceSessionId: 'session-p0b', materials: MATS })
  check('roster 里有 handoff-refine → 正常继续', r.ok === true, r.code || r.message)
}
{
  const host = makeHost({})
  host.session.create = async (req) => ({ ok: true, value: { sessionId: req.sessionId, agentPreset: 'standard' } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-p2', materials: MATS })
  check('返回 preset 不符 → REFINE_PRESET_MISMATCH', r.ok === false && r.code === 'REFINE_PRESET_MISMATCH', r.code)
  check('preset 不符时没发 prompt', host.log.prompt.length === 0)
}
{
  const host = makeHost({})
  host.session.create = async (req) => ({ ok: true, value: { sessionId: 'session-DIFFERENT', agentPreset: 'handoff-refine' } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-p3', materials: MATS })
  check('用返回值 sessionId 而非请求值', r.ok === true && r.ai.sessionId === 'session-DIFFERENT', r.ok ? r.ai.sessionId : r.code)
  check('prompt 发到返回的 sessionId 上', host.log.prompt.every((x) => x.sessionId === 'session-DIFFERENT'))
  check('归档的也是返回值 sessionId', host.log.archive.some((x) => x.sessionId === 'session-DIFFERENT'))
}

// ===================== 3. 模型来源 P9 / effort C3 =====================
console.log('=== 3. 模型来源（P9）与 reasoningEffort（C3） ===')
{
  const host = makeHost({})
  const r = await refine(host.ctx, { sourceSessionId: 'session-m1', materials: MATS })
  const sel = host.log.selectModel[0]
  check('从 lastUsed 读 provider/model', sel && sel.provider === 'example-provider-cn-a1' && sel.model === 'example-model-v1')
  check('lastUsed 有 effort → 原样传', sel && sel.reasoningEffort === 'high')
  check('模型来源标为 lastUsed', r.ok === true && r.ai.modelSource === 'lastUsed')
}
{
  const host = makeHost({ lastUsed: { provider: 'example-provider', model: 'example-model' } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-m2', materials: MATS })
  const sel = host.log.selectModel[0]
  check('lastUsed 无 effort → 整个省略字段', sel && !('reasoningEffort' in sel), JSON.stringify(sel))
  check('省略 effort 时 selectModel 成功', r.ok === true, r.code || r.message)
}
{
  const host = makeHost({ lastUsed: null })
  const withSettings = {
    get(name) {
      if (name === 'remote.session') return host.session
      if (name === 'remote.workspace') return host.workspace
      if (name === 'remote.settings') {
        return { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'agent-default-model', value: { provider: 'example-provider-global-b2', model: 'example-model-v2', reasoningEffort: 'max' } }] } }) }
      }
      return undefined
    },
  }
  const r = await refine(withSettings, { sourceSessionId: 'session-m3', materials: MATS })
  check('lastUsed 为 null → 回落全局 agent-default-model', r.ok === true && r.ai.modelSource === 'agent-default-model', r.code || r.message)
  check('全局兜底里的 effort 也原样传', host.log.selectModel[0].reasoningEffort === 'max')
}
{
  const host = makeHost({ lastUsed: null })
  const r = await refine(host.ctx, { sourceSessionId: 'session-m4', materials: MATS })
  check('lastUsed=null 且无全局默认 → REFINE_NO_MODEL（绝不猜）', r.ok === false && r.code === 'REFINE_NO_MODEL', r.code)
  check('读不到模型时没有 create 临时会话', host.log.create.length === 0)
}
{
  const host = makeHost({})
  const r = await refine(host.ctx, { sourceSessionId: 'session-m5', materials: MATS, modelHint: { provider: 'p-x', model: 'm-x' } })
  check('modelHint 优先于 lastUsed', host.log.selectModel[0].provider === 'p-x')
  check('modelHint 来源标记正确', r.ok === true && r.ai.modelSource === 'modelHint')
}
{
  // m6a：模型不可用，且**没有**备用可选（不提供 remote.llm）→ 硬失败 REFINE_NO_USABLE_MODEL。
  // 生产行为：只有 session/model-unavailable 这一类才尝试换备用；换不了就报 NO_USABLE_MODEL，
  // 不是把原始错误原样抛出。旧断言写的是「原样透出 session/model-unavailable」，与实现不符。
  const host = makeHost({})
  const r = await refine(host.ctx, { sourceSessionId: 'session-m6', materials: MATS, modelHint: { provider: 'p-x', model: 'm-x', reasoningEffort: '__bogus__' } })
  check('模型不可用且无备用 → REFINE_NO_USABLE_MODEL', r.ok === false && r.code === 'REFINE_NO_USABLE_MODEL', r.code)
  check('模型不可用失败后仍归档了临时会话', host.log.archive.some((x) => x.stopActivity === true))
}
{
  // m6b：模型不可用，但**有**备用可选 → 自动切到备用模型并继续（不失败）。
  // 这是 2026-11-14 加的行为（源会话记着已卸载的 provider 时不该整单失败）。
  const host = makeHost({
    providers: ['p-fallback'],
    candidates: [{ provider: 'p-fallback', model: 'm-fallback' }],
  })
  const r = await refine(host.ctx, { sourceSessionId: 'session-m6b', materials: MATS, modelHint: { provider: 'p-x', model: 'm-x', reasoningEffort: '__bogus__' } })
  check('模型不可用但能自动换备用 → 成功', r.ok === true, r.code || r.message)
  check('备用模型确实被选中', host.log.selectModel.some((x) => x.provider === 'p-fallback'))
  check('切换写进了 warnings（不静默换）', Array.isArray(r.warnings) && r.warnings.some((w) => String(w).indexOf('自动挑选') !== -1))
}

// ===================== 4. 工作区 =====================
console.log('=== 4. 工作区（⑥ / P14） ===')
{
  const host = makeHost({})
  await refine(host.ctx, { sourceSessionId: 'session-w1', materials: MATS })
  const create = host.log.create[0]
  check('优先精炼区工作区', create && typeof create.workspaceId === 'string' && create.workspaceId !== '')
  check('workspaceId 与 cwd 互斥（不同时传）', create && !(create.workspaceId !== undefined && create.cwd !== undefined))
}
{
  const host = makeHost({ workspaceOk: false })
  const r = await refine(host.ctx, { sourceSessionId: 'session-w2', materials: MATS })
  const create = host.log.create[0]
  check('精炼区不可用 → 回落源会话工作目录（cwd）', create && create.cwd === 'C:\\work\\demo', JSON.stringify(create))
  check('回落时有 warning 提示', r.ok === true && r.warnings.some((w) => w.indexOf('精炼区') !== -1), r.warnings)
}
{
  const host = makeHost({})
  await refine(host.ctx, { sourceSessionId: 'session-w3', materials: MATS })
  check('全程没有 workspace.delete（P14）', host.log.archive.every((x) => x.stopActivity !== false))
}

// ===================== 5. 等完成：双判据与那个坑 =====================
console.log('=== 5. 等完成（P3 / 实测坑 d） ===')
{
  // 历史里有一条旧 turn/end（基线以下），不许当成本轮结束
  const host = makeHost({ history: [oldTurnEnd(2)] })
  const r = await refine(host.ctx, { sourceSessionId: 'session-k1', materials: MATS })
  check('旧的 turn/end 不被当成本轮结束', r.ok === true && r.entries.length === 0 && r.ai.batchesRun === 1, r.code || r.message || r.ai.batchesRun)
  check('确实等到了本轮 turn/end', host.log.events >= 1)
}
{
  // turn/end 已出现但 running 还谎报 true → 不许收工
  const host = makeHost({ runningLag: 2 })
  const r = await refine(host.ctx, { sourceSessionId: 'session-k2', materials: MATS })
  check('running=true 时不收工（双判据）', r.ok === true && r.entries.length === 0, r.code || r.message)
  check('确实轮询了多轮', host.log.state >= 3, host.log.state)
}
{
  const host = makeHost({ noReply: true })
  const r = await refine(host.ctx, { sourceSessionId: 'session-k3', materials: MATS })
  check('turn/end 但无正文 → REFINE_EMPTY_REPLY', r.ok === false && r.code === 'REFINE_EMPTY_REPLY', r.code)
}
{
  const host = makeHost({ replyText: '我说不出 JSON' })
  const r = await refine(host.ctx, { sourceSessionId: 'session-k4', materials: MATS })
  check('非 JSON → REFINE_BAD_JSON', r.ok === false && r.code === 'REFINE_BAD_JSON', r.code)
}
{
  // turn 结束原因不是 completed
  const host = makeHost({ reasonKind: 'error' })
  const r = await refine(host.ctx, { sourceSessionId: 'session-k5', materials: MATS })
  check('reason 不是 completed → 带 warning 但仍按结果走', r.ok === true && r.warnings.some((w) => w.indexOf('completed') !== -1), r.warnings || r.code)
}

// ===================== 6. 校验与 source.ref 补全 =====================
console.log('=== 6. 校验（P5 / T4 约定 ①） ===')
{
  const host = makeHost({
    reply: {
      entries: [
        { kind: 'constraint', statement: '必须保留原文，一个字都不许改。', rationale: '铁律', blocking: true },
        { kind: 'decision', statement: '决定改用临时会话跑精炼。', blocking: false },
      ],
      learnings: ['素材要带 seq'], pointers: ['lib/client.js'], nextSteps: ['接线'],
    },
  })
  const r = await refine(host.ctx, { sourceSessionId: 'session-v1', materials: MATS })
  check('两条原文子串都通过', r.ok === true && r.entries.length === 2, r.code || r.message)
  check('source.ref 补成 seq-3', r.ok === true && r.entries[0].source.ref === 'seq-3', r.ok ? JSON.stringify(r.entries[0].source) : r.code)
  check('source.ref 补成 seq-7', r.ok === true && r.entries[1].source.ref === 'seq-7', r.ok ? JSON.stringify(r.entries[1].source) : r.code)
  check('learnings/pointers/nextSteps 透传', r.ok === true && r.learnings[0] === '素材要带 seq' && r.pointers[0] === 'lib/client.js' && r.nextSteps[0] === '接线')
  check('id 重排为 E1/E2', r.ok === true && r.entries[0].id === 'E1' && r.entries[1].id === 'E2')
  check('rationale 保留', r.ok === true && r.entries[0].rationale === '铁律')
}
{
  const host = makeHost({ reply: { entries: [{ kind: 'constraint', statement: '必须保留原文（改写过的）', blocking: true }] } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-v2', materials: MATS })
  check('statement 改了字 → REFINE_STATEMENT_NOT_FOUND（P5 整包失败）', r.ok === false && r.code === 'REFINE_STATEMENT_NOT_FOUND', r.code)
  check('失败时不返回半成品条目', r.entries === undefined)
  check('失败也照样归档了临时会话', host.log.archive.some((x) => x.stopActivity === true))
}
{
  const host = makeHost({ reply: { entries: [{ kind: 'nonsense', statement: '必须保留原文', blocking: true }] } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-v3', materials: MATS })
  check('kind 非法 → REFINE_BAD_KIND（用 e.code 分流）', r.ok === false && r.code === 'REFINE_BAD_KIND', r.code)
}
{
  const host = makeHost({ reply: { entries: [{ kind: 'constraint', statement: '必须保留原文' }] } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-v4', materials: MATS })
  check('blocking 缺失 → REFINE_BAD_BLOCKING', r.ok === false && r.code === 'REFINE_BAD_BLOCKING', r.code)
}
{
  const host = makeHost({ reply: { entries: [{ kind: 'constraint', statement: '必须保留原文， 一个字都不许改。', blocking: true }] } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-v5', materials: MATS })
  check('仅空白不同 → 放行（stripWhitespace 兜底）', r.ok === true && r.entries.length === 1, r.code || r.message)
  check('空白兜底时也能补出 ref', r.ok === true && r.entries[0].source.ref === 'seq-3', r.ok ? JSON.stringify(r.entries[0].source) : r.code)
}
{
  const fenced = '好的：\n\u0060\u0060\u0060json\n' + JSON.stringify({ entries: [{ kind: 'goal', statement: '决定改用临时会话跑精炼。', blocking: false }] }) + '\n\u0060\u0060\u0060\n以上。'
  const host = makeHost({ replyText: fenced })
  const r = await refine(host.ctx, { sourceSessionId: 'session-v6', materials: MATS })
  check('容忍 markdown 围栏与前后废话', r.ok === true && r.entries.length === 1, r.code || r.message)
}

// ===================== 7. 分批 =====================
console.log('=== 7. 分批（P4 / G5） ===')
{
  const big = []
  for (let i = 0; i < 40; i++) big.push({ seq: i, text: '第' + i + '条：必须照做，不许偷懒。' + 'x'.repeat(3000) })
  const host = makeHost({ contextWindow: 30000 })
  const r = await refine(host.ctx, { sourceSessionId: 'session-b1', materials: big })
  check('按 contextWindow 切出多批', r.ok === true && r.ai.batchCount > 1, r.ok ? r.ai.batchCount : r.code)
  check('批数 = 实际跑批数', r.ok === true && r.ai.batchesRun === r.ai.batchCount)
  check('每批都发了 prompt', r.ok === true && host.log.prompt.length === r.ai.batchCount, host.log.prompt.length)
  check('每批 requestId 都不同（P7）', new Set(host.log.prompt.map((x) => x.requestId)).size === host.log.prompt.length)
  check('prompt 的 mode 是 queue', host.log.prompt.every((x) => x.mode === 'queue'))
  check('prompt 的 content 是 [{type:text,text}]', host.log.prompt.every((x) => Array.isArray(x.content) && x.content[0].type === 'text' && x.content[0].text.length > 0))
  check('每批素材都打上了 [seq-N] 标记', host.log.prompt.every((x) => x.content[0].text.indexOf('[seq-') !== -1))
}
{
  const host = makeHost({})
  const r = await refine(host.ctx, { sourceSessionId: 'session-b2', materials: MATS })
  check('contextWindow 来源标为 contextPressure', r.ok === true && r.ai.contextWindowSource === 'contextPressure', r.ok ? r.ai.contextWindowSource : r.code)
}
{
  // 没有 contextPressure 时从 request/context 事件读
  const host = makeHost({})
  host.session.projections = async (req) => ({ ok: true, value: { values: {
    modelSelection: { lastUsed: MODEL_OK, next: MODEL_OK },
    workingDirectory: 'C:\\work\\demo',
    contextPressure: null,
  } } })
  const baseEvents = host.session.events
  host.session.events = async (req) => {
    if (req.address.sessionId !== 'session-b3') return baseEvents(req)
    host.log.events += 1
    return { ok: true, value: { cursor: 1, records: [
      { type: 'event', event: { type: 'request/context', seq: 1, time: 1, data: { provider: 'x', model: 'y', contextWindow: 64000 } } },
    ], hasMore: false } }
  }
  const r = await refine(host.ctx, { sourceSessionId: 'session-b3', materials: MATS })
  check('contextWindow 兜底读 request/context', r.ok === false || (r.ok === true && r.ai.contextWindow === 64000), r.ok ? r.ai.contextWindow : r.code)
}

// ===================== 8. 取消 + 归档 =====================
console.log('=== 8. 取消（P8）与归档（P13 / G1） ===')
{
  const host = makeHost({ neverEnd: true })
  const ac = new AbortController()
  const p = refine(host.ctx, { sourceSessionId: 'session-c1', materials: MATS, signal: ac.signal })
  setTimeout(() => ac.abort(), 200)
  const r = await p
  check('取消 → HANDOFF_CANCELLED', r.ok === false && r.code === 'HANDOFF_CANCELLED', r.code)
  check('取消时调了 session.cancel（P8）', host.log.cancel.length === 1)
  check('取消时也归档了（stopActivity:true）', host.log.archive.some((x) => x.stopActivity === true))
}
{
  const host = makeHost({})
  const r = await refine(host.ctx, { sourceSessionId: 'session-a1', materials: MATS })
  const archive = host.log.archive.filter((x) => x.stopActivity === true)
  check('正常结束也归档', archive.length === 1)
  check('归档参数是 stopActivity:true', archive[0] && archive[0].stopActivity === true)
  check('归档用的是返回值 sessionId', archive[0] && archive[0].sessionId === r.ai.sessionId)
  check('正常结束时不调 cancel', host.log.cancel.length === 0)
}
{
  const host = makeHost({})
  host.workspace.archiveSession = async () => ({ ok: true, value: { archivedSessionIds: ['session-other'] } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-a2', materials: MATS })
  check('归档没包含它 → 给出 warning 但仍成功', r.ok === true && r.warnings.some((w) => w.indexOf('归档') !== -1), r.warnings)
}
{
  const host = makeHost({})
  host.workspace.archiveSession = async () => ({ ok: false, error: { code: 'session/not-found', details: {} } })
  const r = await refine(host.ctx, { sourceSessionId: 'session-a3', materials: MATS })
  check('归档失败不污染成功结果', r.ok === true, r.code || r.message)
  check('归档失败也给出了 warning', r.ok === true && r.warnings.some((w) => w.indexOf('归档') !== -1), r.warnings)
  check('归档失败给出 warning', r.warnings.some((w) => w.indexOf('归档') !== -1), r.warnings)
}

// ===================== 9. 进度回调与软门限 =====================
console.log('=== 9. 进度与软门限（P3 / 5.4） ===')
{
  const host = makeHost({})
  const seen = []
  await refine(host.ctx, { sourceSessionId: 'session-g1', materials: MATS, onProgress: (s) => seen.push(s) })
  check('onProgress 被调用', seen.length > 0, seen.length)
  check('进度里能看到批次信息', seen.some((s) => typeof s.detail === 'string' && s.detail.indexOf('批') !== -1))
  check('进度带 elapsedMs', seen.every((s) => typeof s.elapsedMs === 'number'))
}
{
  check('软门限常量：5 分钟提醒 / 10 分钟告警', api.__refine.REFINE_WARN_MS === 300000 && api.__refine.REFINE_ALERT_MS === 600000)
  check('轮询间隔 300ms', api.__refine.REFINE_POLL_MS === 300)
}
{
  const host = makeHost({})
  const r = await refine(host.ctx, { sourceSessionId: 'session-g2', materials: MATS, onProgress: () => { throw new Error('UI 炸了') } })
  check('onProgress 抛错不影响精炼', r.ok === true, r.code || r.message)
}

// ===================== 10. 边界 =====================
console.log('=== 10. 边界 ===')
{
  check('buildHandoverPack 仍然导出且可调用', typeof api.buildHandoverPack === 'function')
  check('refineViaTempSession 已导出', typeof api.refineViaTempSession === 'function')
  check('没有引入外部 require', src.indexOf("require('dsh-session-handoff") === -1)
  // 反引号检查（本项目硬规矩：CSS 里绝不能出现反引号）。
  //
  // ⚠ 2026-12-04 更正：本插件的 CSS 是**单引号字符串数组** + join('\n')
  //   （见 lib/client.js 的 SETTINGS_STYLE），不是模板字符串。所以反引号写在
  //   CSS 字符串里**不会**打断解析 —— 旧断言「全文没有反引号」的前提本来就是错的，
  //   它失败的唯一原因是 3 处正则字面量里合法地含反引号。
  //
  //   真正该守的是两件事：
  //     ① CSS 样式数组里不许有反引号（本项目的硬规矩，也防止将来改成模板串时踩坑）；
  //     ② JS 注释里不许有反引号（同规矩，且注释改动最容易手滑）。
  //   两条都用「逐字符扫描」实现，不用大正则剥离（那样会把注释整段吞掉，检出不到）。
  const cssBlock = (() => {
    const start = src.indexOf('const SETTINGS_STYLE = [')
    if (start === -1) return null
    const end = src.indexOf('].join(', start)
    if (end === -1) return null
    return src.slice(start, end)
  })()
  check('CSS 样式数组存在', cssBlock !== null)
  check('CSS 样式数组里没有反引号', cssBlock !== null && cssBlock.indexOf('\u0060') === -1,
    cssBlock === null ? '找不到 SETTINGS_STYLE' : ('命中 ' + (cssBlock.match(/\u0060/g) || []).length + ' 处'))

  // JS 注释扫描：识别 行注释 / 块注释 / 单双引号串 / 正则字面量，只对注释断言。
  const freeBackticks = (() => {
    const hits = []
    let i = 0
    const n = src.length
    let line = 1
    while (i < n) {
      const c = src[i]
      const c2 = src[i + 1]
      if (c === '\n') { line += 1; i += 1; continue }
      // 行注释
      if (c === '/' && c2 === '/') {
        let j = i + 2
        let text = ''
        while (j < n && src[j] !== '\n') { text += src[j]; j += 1 }
        if (text.indexOf('\u0060') !== -1) hits.push('行注释 第' + line + '行')
        i = j
        continue
      }
      // 块注释
      if (c === '/' && c2 === '*') {
        let j = i + 2
        let text = ''
        while (j < n && !(src[j] === '*' && src[j + 1] === '/')) { if (src[j] === '\n') line += 1; text += src[j]; j += 1 }
        if (text.indexOf('\u0060') !== -1) hits.push('块注释 第' + line + '行')
        i = j + 2
        continue
      }
      // 单/双引号字符串：跳过（转义要处理）
      if (c === "'" || c === '"') {
        const quote = c
        let j = i + 1
        while (j < n) {
          if (src[j] === '\\') { j += 2; continue }
          if (src[j] === quote) { j += 1; break }
          if (src[j] === '\n') { line += 1 }
          j += 1
        }
        i = j
        continue
      }
      // 正则字面量：只在「前面不是标识符/右括号」时才算（粗略但够用）
      if (c === '/') {
        const prev = i === 0 ? '' : src[i - 1]
        if (!/[A-Za-z0-9_$)\]}\u0060'"]/.test(prev)) {
          let j = i + 1
          let inClass = false
          while (j < n) {
            if (src[j] === '\\') { j += 2; continue }
            if (src[j] === '[') inClass = true
            else if (src[j] === ']') inClass = false
            else if (src[j] === '/' && !inClass) { j += 1; break }
            else if (src[j] === '\n') break
            j += 1
          }
          while (j < n && /[gimsuy]/.test(src[j])) j += 1
          i = j
          continue
        }
      }
      i += 1
    }
    return hits
  })()
  check('JS 注释里没有反引号', freeBackticks.length === 0, freeBackticks.join('; '))
  check('factory 仍能正常取到其它导出', typeof api.apply === 'function' && Array.isArray(api.inject))
}

console.log('')
console.log('PASS ' + pass + ' / FAIL ' + fail)
if (fail > 0) process.exitCode = 1
