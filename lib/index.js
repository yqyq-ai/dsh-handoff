/**
 * dsh-session-handoff Host 半 —— S3 AI 精修通道。
 *
 * ## 为什么必须在这里（【实测】T1 查证，不要重查）
 *
 * ctx.llm.stream() **没有 @Remote 装饰**：
 *   · dsh-llm/lib/index.js:1769-1794 只装饰了 listProviders / listConfigurableProviders / remoteDiscoverModels；
 *   · lib/typert.remote-client.js 里根本没有 stream 端点。
 * ⇒ stream 只有 Host 半能调，Client 半调不到。
 * ⇒ 所以「精修」这一半必须住在 Host，Client 只负责把原料送过来、把条目拿回去。
 *
 * ## Client 怎么调这里（【实测】源码路径）
 *
 * 不新造通道，直接复用宿主自带的 Typert SRC（source-mode）机制：
 *   1. `class HandoffAiService extends TypertRemoteService`，super(ctx, 'handoffAi')；
 *   2. 方法上挂 `@Remote('extract')` 之类的标记；
 *   3. Host 的 TypertGateway 在 claimsEndpoint/collectSrcClaims（dsh-api-gateway/lib/index.js）里
 *      扫 ctx.reflect.props 的每个 service，读 `typertRemote` 绑定 + `remoteMethods(原型)`，
 *      自动把 `handoffAi/extract` 认领成可调端点；
 *   4. Client 侧由 api-gateway 的 ClientRemoteService 装出 namespace 服务 `remote.handoffAi`，
 *      消费方 `ctx.get('remote.handoffAi').extract(args)` 即可（普通 Unary RPC，走 connection.rpc.call('/api', ...)）。
 * SRC 的参数不走 zod，Host 按**函数形参名**取 wire 字段（gateway.srcDescriptor → methodParameterNames），
 * 所以形参名就是 Client 传的 key，别改名。
 *
 * ## 本文件不做的事
 *
 * 不自己发 HTTP（任务书硬要求）、不改 node_modules、不碰 profile。
 * 管线本身在 src/ai-channel.js（纯函数，node 里可全测）；这里只做「接上 ctx.llm.stream」这一层胶水。
 */

import {
  AiChannelError, AiModelError,
  runAiChannel, normalizeMaterials, BATCH_CHAR_LIMIT,
} from '../src/ai-channel.js'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readSessionEvents } from '../src/zstd-multiframe.js'
import { normalizeSession } from '../src/session-parser.js'
import { extractMaterials } from '../src/extractor.js'
import { renderHandover } from '../src/renderer.js'

/**
 * 解析 @deepseek-ai/dsh-typert-protocol。
 *
 * ⚠️ 必须**运行时动态**取，不能用顶层静态 import：
 * 插件装在 profile 的 node_modules 下（junction 到源码目录），那里**没有**这个包；
 * 它是宿主自己 node_modules 里的共享包。静态 import 会在插件加载阶段就 ERR_MODULE_NOT_FOUND，
 * 整个插件起不来（本项目 2026-10-25 有过同类事故：import 期抛错导致桌面端打不开）。
 * 动态 import 失败时返回 null，由 apply() 记一条可读日志并**降级为不可用**，不影响插件其余部分。
 *
 * 解析顺序：
 *   1. 宿主注入的解析器（createRequire 从宿主入口出发）——由 apply() 通过 ctx 上的探针传入；
 *   2. 直接 import（适用于宿主把共享包放进解析路径、或本地开发有 node_modules 的情况）。
 */
let _protocolCache
async function resolveProtocol() {
  if (_protocolCache !== undefined) return _protocolCache

  const tryLoad = async (spec) => {
    try {
      const m = await import(spec)
      if (m && typeof m.TypertRemoteService === 'function' && typeof m.Remote === 'function') return m
    } catch { /* 下一个 */ }
    return null
  }

  // ① 包名解析（宿主把共享包放进解析路径时可用）
  let got = await tryLoad('@deepseek-ai/dsh-typert-protocol')
  if (got !== null) { _protocolCache = got; return got }

  // ② 从 profile 的 node_modules 取绝对路径（【实测】这条在宿主的运行时解析器下成立：
  //    宿主把 profile 的 node_modules 作为 profile 作用域包供给插件，路径可直接 file:// 加载）
  const dirs = []
  if (process.env.DSH_PROFILE_DIR) dirs.push(process.env.DSH_PROFILE_DIR)
  if (process.env.DSH_HOME) dirs.push(process.env.DSH_HOME + '/profiles/' + (process.env.DSH_PROFILE || 'desktop'))
  // 兜底：按当前用户的 home 推导（不写死任何机器路径）。
  // 实测（2026-11-17）：在 DSH_PROFILE_DIR / DSH_HOME 都未设置的进程里，
  // 前两条全部落空，只有这一条能找得到协议包 —— 所以它不能删，只能用通用写法。
  dirs.push(join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop'))
  for (const dir of dirs) {
    const abs = dir.replace(/\\/g, '/') + '/node_modules/@deepseek-ai/dsh-typert-protocol/lib/index.js'
    got = await tryLoad('file:///' + abs)
    if (got !== null) { _protocolCache = got; return got }
  }

  // ③ createRequire 兜底
  try {
    const { createRequire } = await import('node:module')
    for (const dir of dirs) {
      try {
        const req = createRequire(dir.replace(/\\/g, '/') + '/package.json')
        const resolved = req.resolve('@deepseek-ai/dsh-typert-protocol')
        got = await tryLoad('file:///' + resolved.replace(/\\/g, '/'))
        if (got !== null) { _protocolCache = got; return got }
      } catch { /* 下一个 */ }
    }
  } catch { /* 放弃 */ }

  _protocolCache = null
  return null
}

/** 插件名（Cordis 稳定名，与 package.json 的 dsh bundle id 一致）。 */
export const name = 'dsh-session-handoff'

/** 依赖的服务：llm 是硬依赖；没有它整个插件不该起（否则精修按钮按了只会静默失败）。 */
export const inject = ['llm']

// ---------------------------------------------------------------------------
// ctx.llm.stream() → { text, usage, finish }
// ---------------------------------------------------------------------------

/**
 * 把 GenerateOptions 的流收成一次性结果。
 *
 * 流协议（【实测】dsh-llm README.zh.md「失败与恢复」一节 + lib/index.js:41660 BlockAssembler.push）：
 *   block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish
 *   · 每个流**恰好**以一个 finish 收尾：{ kind:'error', failure } 或 { kind:'aborted', failure }；
 *   · usage 先于 finish 到达，且不一定总有（缺了统计就偏小，但不影响正确性）。
 *
 * @param {any} llm ctx.llm（LlmRuntime）
 * @param {{provider:string, model:string, messages:Array, signal?:AbortSignal, maxTokens?:number, temperature?:number, reasoningEffort?:string, purpose?:string}} options
 * @returns {Promise<{text:string, usage:object|null, finish:object|null, chunks:number}>}
 */
export async function collectStream(llm, options) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new AiChannelError('AI_NO_LLM', '宿主没有提供 llm 服务（ctx.llm.stream 不可用）')
  }
  const request = {
    provider: options.provider,
    model: options.model,
    messages: options.messages,
  }
  if (options.signal !== undefined) request.signal = options.signal
  if (options.maxTokens !== undefined) request.maxTokens = options.maxTokens
  if (options.temperature !== undefined) request.temperature = options.temperature
  if (options.reasoningEffort !== undefined) request.reasoningEffort = options.reasoningEffort
  if (options.system !== undefined) request.system = options.system

  let text = ''
  let usage = null
  let finish = null
  let chunks = 0

  const stream = llm.stream(request)
  for await (const chunk of stream) {
    chunks += 1
    if (!chunk || typeof chunk !== 'object') continue
    switch (chunk.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string') text += chunk.text
        break
      case 'usage':
        usage = chunk.usage ?? null
        break
      case 'finish':
        finish = chunk.reason ?? null
        break
      default:
        // block-start / reasoning-delta / tool-call-delta / block-end 与结构化抽取无关。
        break
    }
  }

  return { text, usage, finish, chunks }
}

// ---------------------------------------------------------------------------
// 模型选择：当前会话正在用的模型
// ---------------------------------------------------------------------------

/**
 * 取「这次调用该用哪个 provider/model」。
 *
 * 【实测】不能靠 agentDefaultModel.currentSelection()：那是 profile 全局默认且 Host-only，
 * 与用户当前在某个会话里选的模型不是一回事。正确顺序：
 *   1. 调用方显式给了 provider+model（精修入口最清楚自己用的是哪条路由）；
 *   2. 否则用宿主 llm 的可用清单里的第一个（listProviders + listModels），并在结果里记 warning。
 *
 * @returns {Promise<{provider:string, model:string, source:string, warning?:string}>}
 */
export async function resolveCallModel(llm, explicit) {
  if (explicit && typeof explicit.provider === 'string' && explicit.provider !== ''
    && typeof explicit.model === 'string' && explicit.model !== '') {
    return { provider: explicit.provider, model: explicit.model, source: 'explicit' }
  }
  if (!llm || typeof llm.listProviders !== 'function') {
    throw new AiChannelError('AI_NO_MODEL', '没有指定模型，且宿主 llm.listProviders 不可用')
  }
  const providers = await llm.listProviders()
  const list = Array.isArray(providers) ? providers : []
  for (const provider of list) {
    const id = typeof provider === 'string' ? provider : provider && provider.id
    if (typeof id !== 'string' || id === '') continue
    let models = []
    try { models = await llm.listModels(id) } catch { models = [] }
    const first = Array.isArray(models) ? models.find((m) => (typeof m === 'string' ? m !== '' : m && typeof m.id === 'string')) : null
    if (first === null || first === undefined) continue
    const modelId = typeof first === 'string' ? first : first.id
    return {
      provider: id, model: modelId, source: 'first-available',
      warning: '调用方没指定模型，已回落到宿主可用清单里的第一个：' + id + '/' + modelId,
    }
  }
  throw new AiChannelError('AI_NO_MODEL', '宿主没有暴露任何可用的 provider/model')
}

// ---------------------------------------------------------------------------
// 会话文件读取 + 完整交接包生成（T12 生产链路，Host 半）
//
// 为什么整条管线放 Host（而不是 Client 直读）：
//   · Client bundle 没有 node:fs / node:zlib（多帧 zstd 解压与文件读必须在 Host）；
//   · 宿主 sessionPersistence 是纯 Host Service、无 @Remote（T1 实测），
//     且它只扫 config.root，Client 也调不到 —— 所以走本插件自己的 Remote 端点，
//     复用 T3/T5 已通过自测的纯函数内核（zstd / parser / extractor / ai-channel / renderer）。
//   · 进度：Client 按阶段调 prepare / generate 并推进 setHandoverProgress；
//     generate 内批级进度经 signal 无法回调，批次汇总在完成后一次性补报。
//   · 只读：本节任何代码只 readFileSync 会话文件，绝不写 ~/.dsh/sessions。
// ---------------------------------------------------------------------------

/** sessionId -> { norm, materials, title, at }。Host 内存缓存（跨 prepare/generate 两次 RPC），简易 LRU 上限 4。 */
const _sessionCache = new Map()
const CACHE_MAX = 4

function cachePut(sessionId, value) {
  if (_sessionCache.has(sessionId)) _sessionCache.delete(sessionId)
  _sessionCache.set(sessionId, value)
  while (_sessionCache.size > CACHE_MAX) {
    const oldest = _sessionCache.keys().next().value
    _sessionCache.delete(oldest)
  }
}

function cacheGet(sessionId) {
  if (!_sessionCache.has(sessionId)) return undefined
  const v = _sessionCache.get(sessionId)
  _sessionCache.delete(sessionId)
  _sessionCache.set(sessionId, v) // touch：移到最新
  return v
}

/**
 * 由 sessionId 定位会话文件（只读）。
 * 目录约定【实测 2026-11-08 抽样】：~/.dsh/sessions/<转义cwd目录>/session-<uuid>/session.v4.jsonl.zstd；
 * 目录里的 session.id 有时带 session- 前缀有时不带，但目录名恒为 session-<uuid>，
 * 且 uuid == sessionId 去 session- 前缀。优先 v4，无则 v3。
 */
function locateSessionFile(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new AiChannelError('HANDOFF_BAD_SESSION_ID', 'sessionId 为空')
  }
  const uuid = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  const root = join(homedir(), '.dsh', 'sessions')
  const dirName = 'session-' + uuid
  for (const workspace of readdirSync(root)) {
    const sessionDir = join(root, workspace, dirName)
    if (!existsSync(sessionDir)) continue
    for (const name of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']) {
      const file = join(sessionDir, name)
      if (existsSync(file)) return file
    }
  }
  throw new AiChannelError('HANDOFF_SESSION_NOT_FOUND', '找不到会话文件：' + dirName + '（~/.dsh/sessions 下无匹配目录）')
}

/**
 * 读 + 解析 + 剥壳：prepare 端点主体。
 * @returns {{ title, eventCount, badLines, rawChars, batchCount, goals, todos, deliverables, toolFailures, sessionPath, warnings }}
 */
function prepareSession(sessionId) {
  const sessionPath = locateSessionFile(sessionId)
  const buf = readFileSync(sessionPath)
  const { events, badLines } = readSessionEvents(buf)
  if (events.length === 0) {
    throw new AiChannelError('HANDOFF_EMPTY_SESSION', '会话事件流为空（badLines=' + badLines + '）')
  }
  const norm = normalizeSession(events)
  const materials = extractMaterials(norm)
  const title = (norm.session && norm.session.title) || ''
  cachePut(sessionId, { norm, materials, title, at: Date.now() })
  return {
    sessionPath,
    title,
    eventCount: events.length,
    badLines,
    rawChars: materials.rawText.length,
    batchCount: Array.isArray(materials.batches) ? materials.batches.length : 0,
    goals: Array.isArray(norm.goals) ? norm.goals.length : 0,
    todos: norm.todos && norm.todos.length ? norm.todos[norm.todos.length - 1].items.length : 0,
    deliverables: Array.isArray(norm.deliverables) ? norm.deliverables.length : 0,
    toolFailures: Array.isArray(norm.toolResults) ? norm.toolResults.filter((r) => r.isError).length : 0,
    warnings: badLines > 0 ? ['会话文件有 ' + badLines + ' 行无法解析（已跳过，不影响其余内容）'] : [],
  }
}

function toErrPayload(error, fallbackCode) {
  return {
    ok: false,
    code: error && error.code ? String(error.code) : fallbackCode,
    message: String(error && error.message ? error.message : error),
    name: error && error.name ? String(error.name) : '',
  }
}

/**
 * 完整生成交接包：取缓存（无则现场 prepare）→ AI 精修 / 兜底 → 校验 → 渲染。
 * 失败一律返回 { ok:false, code, message } 而不是抛 —— 跨 wire 的 Error 序列化
 * 不保证保留 code，由 Client 端统一按 ok 分支标红；「不发半成品」由调用方保证：
 * ok=false 时 Client 不 setPendingHandover。
 */
async function generateHandover(args, signal) {
  const opts = args !== null && typeof args === 'object' ? args : {}
  const sessionId = String(opts.sessionId ?? '')
  const userRequest = String(opts.userRequest ?? '')
  const aiOpts = opts.ai !== null && typeof opts.ai === 'object' ? opts.ai : {}

  let cached = cacheGet(sessionId)
  if (!cached) {
    try {
      prepareSession(sessionId)
      cached = cacheGet(sessionId)
    } catch (error) {
      return toErrPayload(error, 'HANDOFF_PREPARE_FAILED')
    }
  }
  if (signal && typeof signal.addEventListener === 'function' && signal.aborted) {
    return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消（输入框内容保留）' }
  }

  let aiResult
  try {
    const aiEnabled = aiOpts.enabled !== false
    // 关 AI（兜底）路径完全不碰 llm —— 无模型解析、无流调用，输出 == S2 原料（T5 语义）。
    let model = null
    let callModel = null
    if (aiEnabled) {
      const llm = typeof this?.ctx?.get === 'function' ? this.ctx.get('llm') : undefined
      model = await resolveCallModel(llm, aiOpts)
      callModel = async (batchRequest) => {
        const collected = await collectStream(llm, {
          provider: model.provider,
          model: model.model,
          messages: batchRequest.messages,
          signal: signal,
        })
        return { text: collected.text, usage: collected.usage, finish: collected.finish }
      }
    }
    aiResult = await runAiChannel({
      materials: cached.materials,
      enabled: aiEnabled,
      callModel: callModel,
      redact: aiOpts.redact === true,
      signal: signal,
      maxRetries: Number.isFinite(Number(aiOpts.maxRetries)) ? Number(aiOpts.maxRetries) : 0,
    })
    if (model !== null) aiResult.ai.model = { provider: model.provider, model: model.model, source: model.source }
  } catch (error) {
    // AI 失败：按 T5 语义失败即报错，不发半成品；但「关 AI」的兜底仍可走 ——
    // 这里不吞：把失败交回 Client，由它决定（设置里 AI 关闭时 Client 传 enabled:false）。
    if (signal && signal.aborted) return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消（输入框内容保留）' }
    return toErrPayload(error, 'HANDOFF_AI_FAILED')
  }

  let rendered
  try {
    // 校验门内建于 renderHandover（未过校验它会抛 HandoffValidationError）。
    rendered = renderHandover({
      entries: aiResult.entries,
      source: cached.norm,
      materials: cached.materials,
      ai: aiResult.ai,
      userRequest: userRequest,
      title: cached.title,
    })
  } catch (error) {
    return toErrPayload(error, 'HANDOFF_RENDER_FAILED')
  }

  return {
    ok: true,
    markdown: rendered.markdown,
    warnings: rendered.warnings,
    stats: aiResult.stats,
    ai: {
      used: aiResult.ai.used,
      batchCount: aiResult.ai.batchCount,
      batchesRun: aiResult.ai.batchesRun,
      usage: aiResult.ai.usage,
      model: aiResult.ai.model,
    },
    sessionPath: cached.sessionPathInfo ?? undefined,
    title: cached.title,
  }
}

/** 小工具：服务方法里取 ctx.llm（与 extract 内一致）。 */
function ctx_get_llm(service) {
  return service.ctx.get('llm')
}

// ---------------------------------------------------------------------------
// Remote 服务（给 Client 半调）
// ---------------------------------------------------------------------------

class HandoffAiServiceBase {
  /**
   * 精修：给原料，回条目。签名形参名 = Client 传的 wire 字段名，别改名
   *（SRC 端点是按形参名取 wire 字段的，见 dsh-api-gateway/lib/index.js 的 srcDescriptor）。
   */
  async extract(materials, request, signal) {
    const ctx = this.ctx
    const opts = request !== null && typeof request === 'object' ? request : {}
    let materialsInput = materials
    // 允许只传纯文本（Client 侧不必造 extractMaterials 的结构）。
    if (typeof materials === 'string') materialsInput = { rawText: materials }
    if (materialsInput === null || typeof materialsInput !== 'object') {
      throw new AiChannelError('AI_BAD_MATERIALS', 'materials 必须是对象或字符串')
    }

    // 批次上限：允许调用方调小（自测用小上限），但不能超过 40 万。
    const limitRaw = Number(opts.batchCharLimit)
    const batchCharLimit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(BATCH_CHAR_LIMIT, Math.floor(limitRaw))
      : BATCH_CHAR_LIMIT

    const normalized = normalizeMaterials(materialsInput)
    const model = await resolveCallModel(ctx.get('llm'), opts)

    const callModel = async (batchRequest) => {
      const collected = await collectStream(ctx.get('llm'), {
        provider: model.provider,
        model: model.model,
        messages: batchRequest.messages,
        signal: signal,
      })
      return { text: collected.text, usage: collected.usage, finish: collected.finish }
    }

    const result = await runAiChannel({
      materials: materialsInput,
      enabled: opts.enabled !== false,
      callModel: callModel,
      redact: opts.redact === true,
      batchCharLimit: batchCharLimit,
      signal: signal,
      maxRetries: Number.isFinite(Number(opts.maxRetries)) ? Number(opts.maxRetries) : 0,
    })

    if (model.warning !== undefined) result.ai.warnings.push(model.warning)
    result.ai.model = { provider: model.provider, model: model.model, source: model.source }
    if (normalized.rawText.length === 0) result.ai.warnings.push('原料为空：没有任何可精修的内容')
    return result
  }

  /**
   * 列出宿主已配置的 provider 及其模型（给设置页做下拉框用）。
   *
   * 为什么放在 Host：llm 服务在 Host 侧；SRC 端点按形参名取 wire 字段，
   * 本方法无形参，Client 直接调 remote.handoffAi.models() 即可。
   *
   * 返回 { ok, providers: [{ id, label, models: [{ id, label }] }], current }
   * 失败返回 { ok:false, code, message }，不抛（设置页据此显示提示而不是崩）。
   */
  async models() {
    const llm = this.ctx ? this.ctx.get('llm') : undefined
    if (!llm || typeof llm.listProviders !== 'function') {
      return { ok: false, code: 'NO_LLM', message: '宿主没有提供 llm 服务' }
    }
    let raw = []
    try { raw = await llm.listProviders() } catch (error) {
      return { ok: false, code: 'LIST_FAILED', message: String(error && error.message ? error.message : error) }
    }
    const list = Array.isArray(raw) ? raw : []
    const providers = []
    for (const item of list) {
      const id = typeof item === 'string' ? item : item && item.id
      if (typeof id !== 'string' || id === '') continue
      const label = (item && typeof item === 'object' && typeof item.name === 'string' && item.name !== '') ? item.name : id
      let modelRaw = []
      try { modelRaw = await llm.listModels(id) } catch { modelRaw = [] }
      const models = []
      for (const m of (Array.isArray(modelRaw) ? modelRaw : [])) {
        const mid = typeof m === 'string' ? m : m && m.id
        if (typeof mid !== 'string' || mid === '') continue
        const mlabel = (m && typeof m === 'object' && typeof m.name === 'string' && m.name !== '') ? m.name : mid
        models.push({ id: mid, label: mlabel })
      }
      providers.push({ id: id, label: label, models: models })
    }
    // 补官方/中转判定：用 listConfigurableProviders 的 declared 字段（DSH 自己的权威判据）
    //   declared === false → 适配器自带路由（官方）
    //   declared === true  → 配置声明的路由（用户添加 / 中转 / 自托管）
    //   declared 为 undefined → 适配器不区分，界面按未知处理
    // 补 baseURL：用于界面上「非官方端点」的隐私提示。
    // 两条路，缺一不可：
    //   ① 先问 llm.listConfigurableProviders()（宿主权威接口，可能对第三方适配器不返回）；
    //   ② 拿不到就从 profile 的 cordis.patch.yml 里直接解析 baseURL（结构固定，实测可用）。
    const baseURLById = {}
    try {
      if (llm && typeof llm.listConfigurableProviders === 'function') {
        const conf = await llm.listConfigurableProviders()
        for (const item of (Array.isArray(conf) ? conf : [])) {
          if (!item) continue
          const key = typeof item.provider === 'string' ? item.provider : undefined
          if (key === undefined) continue
          if (typeof item.defaultBaseURL === 'string' && item.defaultBaseURL !== '') {
            baseURLById[key] = item.defaultBaseURL
          }
          if (typeof item.declared === 'boolean') {
            const hit = providers.filter((x) => x.id === key)[0]
            if (hit) hit.declared = item.declared
          }
          if (typeof item.displayName === 'string' && item.displayName !== '') {
            const hit2 = providers.filter((x) => x.id === key)[0]
            if (hit2) hit2.label = item.displayName
          }
        }
      }
    } catch (error) { /* 接口不可用就走 ② */ }

    // ② 读 profile 配置兜底：匹配 “<缩进><id>:” 后面的 displayName / baseURL
    if (Object.keys(baseURLById).length < providers.length) {
      try {
        const fs = await import('node:fs')
        const profileDir = process.env.DSH_PROFILE_DIR
          || (process.env.DSH_HOME ? process.env.DSH_HOME + '/profiles/' + (process.env.DSH_PROFILE || 'desktop') : '')
        if (profileDir !== '') {
          const ymlPath = profileDir + '/cordis.patch.yml'
          if (fs.existsSync(ymlPath)) {
            const text = fs.readFileSync(ymlPath, 'utf8')
            const ymlLines = text.split(/\r?\n/)
            let curId = null
            for (const ln of ymlLines) {
              const head = ln.match(/^\s{4,8}([A-Za-z0-9_-]+):\s*$/)
              if (head) { curId = head[1]; continue }
              if (curId === null) continue
              const bm = ln.match(/^\s+baseURL:\s*(\S+)\s*$/)
              if (bm) {
                if (baseURLById[curId] === undefined) baseURLById[curId] = bm[1]
                curId = null
              }
            }
          }
        }
      } catch (error) { /* 读不到就不标，界面不误报 */ }
    }

    for (const pv of providers) {
      if (baseURLById[pv.id] !== undefined) pv.baseURL = baseURLById[pv.id]
    }

    return { ok: true, providers: providers }
  }

  /** 读旧会话 + 解析 + 剥壳（generate 的第一段；Client 据此推进 read/dedupe 进度）。 */
  async prepare(sessionId) {
    return prepareSession(String(sessionId ?? ''))
  }

  /** 完整生成交接包（AI 精修 / 兜底 → 校验 → 渲染）。失败返回 { ok:false, code, message }，不抛。 */
  async generate(args, signal) {
    return generateHandover(args, signal)
  }

  /** 能力探测：Client 半在渲染「AI 精修」按钮前问一句，避免按了才发现不可用。 */
  async status() {
    const llm = this.ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') return { available: false, reason: 'no-llm-service' }
    try {
      const providers = await llm.listProviders()
      const list = Array.isArray(providers) ? providers : []
      return {
        available: list.length > 0,
        providers: list.map((p) => (typeof p === 'string' ? p : p && p.id)).filter((id) => typeof id === 'string'),
        batchCharLimit: BATCH_CHAR_LIMIT,
      }
    } catch (error) {
      return { available: false, reason: 'list-providers-failed', message: String(error && error.message ? error.message : error) }
    }
  }
}

/**
 * 把基类包成真正的 Remote 服务。
 *
 * TypertRemoteService 的构造函数会调 super(ctx, 'handoffAi') 注册服务，并把 typertRemote 绑定挂上去；
 * 之后 TypertGateway 的 collectSrcClaims 扫到 `typertRemote` + `remoteMethods(原型)`，
 * 就把 `handoffAi/extract`、`handoffAi/status` 认领成可调端点。
 *
 * @param {{TypertRemoteService:any, Remote:any}} protocol
 */
function buildServiceClass(protocol) {
  const TypertRemoteService = protocol.TypertRemoteService
  const Remote = protocol.Remote

  class HandoffAiService extends TypertRemoteService {
    constructor(ctx, serviceKey) {
      super(ctx, serviceKey)
    }
  }
  // 把业务方法挂到原型上
  for (const method of Object.getOwnPropertyNames(HandoffAiServiceBase.prototype)) {
    if (method === 'constructor') continue
    const descriptor = Object.getOwnPropertyDescriptor(HandoffAiServiceBase.prototype, method)
    Object.defineProperty(HandoffAiService.prototype, method, descriptor)
  }

  // SRC 标记：@Remote('导出名')。导出名决定 Client 侧的 `remote.handoffAi.extract` / `.status`。
  for (const method of ['extract', 'status', 'prepare', 'generate', 'models']) {
    Remote(method)(HandoffAiService.prototype[method], {
      kind: 'method',
      name: method,
      static: false,
      private: false,
      access: {
        has: (o) => method in o,
        get: (o) => o[method],
      },
      addInitializer: (fn) => fn.call(Object.create(HandoffAiService.prototype)),
    })
  }
  return HandoffAiService
}

/**
 * Host 插件入口。
 *
 * ⚠️ 返回 Promise 是允许的（Cordis 会 await apply）；但**绝不能在这里抛**：
 * 协议包解析不到时只降级为「AI 通道不可用」，插件其余部分（交接注入、横幅、设置页）照常工作。
 * 那条链路全在 Client 半（S6/S7 产物），本文件不碰。
 *
 * ⚠️⚠️ **返回值只能是 undefined/null 或清理函数，绝不能是 Service 实例**（2026-11-10 事故）：
 * Cordis fiber._execute（cordis/lib/index.js:429-461）对 effect 返回值只放行三类 ——
 *   ① function  → 当成清理函数 runner.collect()
 *   ② null/undefined → 什么都不做
 *   ③ 可迭代对象（Symbol.iterator / asyncIterator）
 * 而 async 函数的返回值会先被 "then" in effect 拦到，再进 safeCollect()，
 * 那里对「既不是函数也不是 null」的**任何对象**直接抛 TypeError("Invalid effect")
 *   ⇒ 整个插件的 fiber 变 phase=failed，宿主设置页永远挂「异常」红标，
 *     且 Service 一个都没注册上（remote.handoffAi 取不到）。
 * 正确做法：Service 在 new 的时候已由 Service 构造器 reflect.provide() 自行注册
 * （cordis/lib/index.js:1842-1855），**把实例丢掉即可**，不需要 return。
 */
export async function apply(ctx) {
  const protocol = await resolveProtocol()
  if (protocol === null || typeof protocol.TypertRemoteService !== 'function' || typeof protocol.Remote !== 'function') {
    try {
      ctx.logger.warn('dsh-session-handoff: 解析不到 @deepseek-ai/dsh-typert-protocol，AI 精修通道不可用（交接注入仍工作）')
    } catch { /* 日志不可用不影响功能 */ }
    return undefined
  }
  const HandoffAiService = buildServiceClass(protocol)
  // eslint-disable-next-line no-new -- Service 在构造函数里已经 ctx.reflect.provide() 自行注册，
  // 实例不需要交回给 Cordis（交回去会被 safeCollect 当非法 effect 拒掉，见文件头警告）。
  new HandoffAiService(ctx, 'handoffAi')
  try {
    ctx.logger.info('dsh-session-handoff: AI 精修通道已挂载（远端端点 handoffAi/extract, handoffAi/status）')
  } catch { /* 日志不可用不影响功能 */ }
  return undefined
}

/** 测试钩子（tools/selftest-ai-host.mjs 用，不进产品路径）。 */
export const __internals = { HandoffAiServiceBase, buildServiceClass, resolveProtocol, collectStream, resolveCallModel, prepareSession, generateHandover, locateSessionFile, _sessionCache }
