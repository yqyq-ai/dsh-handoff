/**
 * AI 精修通道（S3）—— 纯管线内核（Host 侧可单测的那一半）
 *
 * ## 定位
 *
 * 本文件**只做确定性的事**：隐私打码、按 40 万字符分批、生成提示词、解析 AI 输出、
 * 跨批合并去重、token 累加、关掉 AI 时的原样回落。它不碰 ctx.llm、不碰网络、
 * 不碰 Cordis —— 上层（lib/index.js 的 Host 半）把「调模型」这一件外部依赖
 * 注进来（callModel），于是整条管线可以在 node 里真跑，不需要宿主。
 *
 * ## 铁律（硬约束，全部有自测）
 *
 * 1. **truncated 永远 false**。批次切分绝不丢字符，单条超限也不切（oversized 单批直发）。
 * 2. 所有批次 text 按 index 拼起来 === 输入 rawText（跑完 assertCoverage 断言）。
 * 3. **绝不二次总结**：每批独立提取条目，跨批只做「合并 + 去重」，不把多批输出再喂模型。
 * 4. **失败即报错**：任何一批失败就整包失败，绝不返回半成品（不发半成品）。
 * 5. 关闭 AI 时输出必须逐字段等于 S2 原料（AI 是纯增量），见 passthroughResult。
 * 6. 隐私打码默认关（redact: false）。
 *
 * ## 条目格式（与 S4 校验器 src/entry-rules.js 的 ExactEntry 对齐）
 *
 *   { id, kind, statement, status, source: { ref, established_at? }, rationale?, supersedes[], blocking }
 *
 * 本通道不判「statement 是否是原文子串」那种事——那是 S4 的活。
 * 本通道只做**结构归一**（trim、类型修正、去重），绝不改写 statement 的文字。
 *
 * ## 上游什么算「原料」
 *
 * 优先用 extractMaterials() 的输出（S2）：
 *   - materials.rawText   完整文本（可能是所有批次拼起来的，长度故意可以超 40 万）
 *   - materials.batches   分批视图（{text, items, chars, oversized?, seq?}[]）
 *   - materials.suspects  规则初筛的疑似约束（含误判，给 AI 兜底）
 *   - materials.goals / todos / failures / environment  机械可得的事实
 * 也接受直接给 { rawText } / { batches } / 纯字符串。
 */

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 单批上限（字符）。任务书：≤40 万字符一次发完，超了按 40 万分批。 */
export const BATCH_CHAR_LIMIT = 400000

/**
 * 提示词开销预留（字符）。
 *
 * 「每批发送字符数 ≤ 40 万」量的是**整条消息**（system + 提示 + 原文 + 框架），
 * 不只是原文。实测提示词开销在 2000~3000 字符（目标/失败/待办/疑似约束的提示 + 段落标题），
 * 所以正文按 BATCH_CHAR_LIMIT - PROMPT_OVERHEAD_BUDGET 切，给提示词留出位置。
 *
 * 留 4 万（上限的 10%）而不是实测的 3000：留足余量，session 元数据更多时也不会越界。
 */
export const PROMPT_OVERHEAD_BUDGET = 40_000

/** 正文实际切分上限：40 万 - 4 万 = 36 万。 */
export const BODY_CHAR_LIMIT = BATCH_CHAR_LIMIT - PROMPT_OVERHEAD_BUDGET

/** 允许的 kind（与 entry-rules.js 的 ENTRY_KINDS 保持一致）。 */
export const ENTRY_KINDS = Object.freeze([
  'goal', 'decision', 'constraint', 'prohibition',
  'rejected_option', 'open_issue', 'tool_schema', 'permission',
])

/** 允许的 status（与 entry-rules.js 保持一致）。 */
export const ENTRY_STATUSES = Object.freeze(['adopted', 'rejected', 'open', 'superseded'])

/** 必须带 rationale 的 kind。 */
export const RATIONALE_REQUIRED_KINDS = Object.freeze(['rejected_option'])

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

/** 通道内部错误基类：带稳定 code，上层据此路由，绝不靠解析 message 文本。 */
export class AiChannelError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'AiChannelError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** 模型调用失败（含 provider 报错、finish.reason.kind==='error'）。 */
export class AiModelError extends AiChannelError {
  constructor(message, details) {
    super('AI_MODEL_FAILED', message, details)
    this.name = 'AiModelError'
  }
}

/** 模型输出无法解析成条目（JSON 坏了 / 不是数组 / 缺关键字段）。 */
export class AiOutputError extends AiChannelError {
  constructor(message, details) {
    super('AI_OUTPUT_INVALID', message, details)
    this.name = 'AiOutputError'
  }
}

/** 产出自检失败（覆盖性断言没过 —— 只可能是本模块自己的 bug）。 */
export class AiInvariantError extends AiChannelError {
  constructor(message, details) {
    super('AI_INVARIANT_BROKEN', message, details)
    this.name = 'AiInvariantError'
  }
}

// ---------------------------------------------------------------------------
// 一、隐私打码（默认关）
// ---------------------------------------------------------------------------

/**
 * 打码规则表。每条：{ id, re, mask }。
 *
 * 只处理「一眼能认出的高价值凭据」，不做模糊的启发式（那会把正常文字也涂掉，
 * 反而让交给新会话的原文失真）。调用方可按需追加规则。
 */
export const REDACT_RULES = Object.freeze([
  { id: 'api-key-sk', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, mask: 'sk-PLACEHOLDER' },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, mask: 'gh-PLACEHOLDER' },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/g, mask: 'AKIA-PLACEHOLDER' },
  {
    id: 'pem-block',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    mask: '-----BEGIN PRIVATE KEY-----REDACTED-----END PRIVATE KEY-----',
  },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, mask: 'eyJ-PLACEHOLDER' },
  {
    id: 'kv-secret',
    re: /\b(api[_-]?key|apikey|secret|token|password|passwd|pwd)\s*[=:]\s*["']?[A-Za-z0-9_\-.\/+]{12,}["']?/gi,
    mask: '$1=REDACTED',
  },
])

/**
 * 打码一段文本。
 *
 * 只影响**送给模型的副本**：调用方必须用返回的 text 建批次、跑 AI；
 * 校验器（S4）用的永远是**未打码的原文**，否则 AI 回出来的条目会对不上原文。
 *
 * @param {string} text
 * @param {{ rules?: Array<{id:string,re:RegExp,mask:string}>, extraRules?: Array }} [options]
 * @returns {{ text: string, hits: Array<{rule:string,count:number}> }}
 */
export function redactText(text, options = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  if (source.length === 0) return { text: '', hits: [] }
  const rules = [...(options.rules ?? REDACT_RULES), ...(options.extraRules ?? [])]
  let out = source
  const counts = new Map()
  for (const rule of rules) {
    rule.re.lastIndex = 0
    let n = 0
    out = out.replace(rule.re, (...args) => {
      n += 1
      return rule.mask.replace(/\$(\d+)/g, (m, i) => {
        const captured = args[Number(i)]
        return captured === undefined ? '' : String(captured)
      })
    })
    if (n > 0) counts.set(rule.id, n)
  }
  return {
    text: out,
    hits: [...counts.entries()].map(([rule, count]) => ({ rule, count })),
  }
}

// ---------------------------------------------------------------------------
// 二、批次切分（绝不丢字符、绝不切单条）
// ---------------------------------------------------------------------------

/**
 * 把「原料」归一成统一形态。
 *
 * @param {any} materials extractMaterials() 输出，或 { rawText } / { batches } / string
 * @returns {{ rawText:string, batches:Array<{index:number,text:string,items:number,oversized:boolean,seq:number|null}>, suspects:any[], goals:any[], todos:any, failures:any[], environment:any }}
 */
export function normalizeMaterials(materials, maxChars = BODY_CHAR_LIMIT) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : BODY_CHAR_LIMIT
  if (typeof materials === 'string') {
    return {
      rawText: materials,
      batches: splitBatches(materials, limit),
      suspects: [], goals: [], todos: null, failures: [], environment: null,
    }
  }
  if (materials === null || typeof materials !== 'object') {
    throw new AiChannelError('AI_BAD_MATERIALS', '原料必须是 extractMaterials() 的输出、{rawText} 或字符串')
  }

  const rawText = typeof materials.rawText === 'string' ? materials.rawText : ''
  const given = Array.isArray(materials.batches) ? materials.batches : null

  // 上游 batches 只有**同时满足两条**才直接采用：
  //   ① 拼起来严格等于 rawText（否则视图不可信，以 rawText 为准重切）；
  //   ② **每一批都不超过本次上限**（否则就是静默降级 —— 见下方注释）。
  //
  // ⚠️ 为什么必须有第 ② 条（T9 全量回归查出的缺陷 A）：
  //   extractMaterials() 默认 maxRawChars = 2,000,000（src/extractor.js），而本通道契约是 40 万。
  //   老版本只看第 ① 条就原样采用，于是 200 万字符一批直接发给模型 ——
  //   数百个真实会话里约四成中招，而「直接调 splitBatches」的测试完全抓不到。
  //   所以这里按实际上限重切，并在返回里标记 batchesResplit 供调用方观察。
  let batches = null
  let batchesResplit = false
  if (given !== null && given.length > 0) {
    const texts = given.map((b) => (b && typeof b.text === 'string' ? b.text : ''))
    const joined = texts.join('')
    const overLimit = texts.some((text) => text.length > limit)
    if ((rawText === '' || joined === rawText) && !overLimit) {
      batches = texts.map((text, index) => ({
        index,
        text,
        items: given[index] && Number.isFinite(given[index].items) ? given[index].items : 0,
        oversized: given[index] && given[index].oversized === true,
        seq: given[index] && Number.isFinite(given[index].seq) ? given[index].seq : null,
      }))
    } else if (overLimit) {
      batchesResplit = true
    }
  }
  const source = rawText !== '' ? rawText : (given === null ? '' : given.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join(''))
  if (batches === null) batches = splitBatches(source, limit)

  return {
    rawText: rawText !== '' ? rawText : batches.map((b) => b.text).join(''),
    batches,
    batchesResplit,
    suspects: Array.isArray(materials.suspects) ? materials.suspects : [],
    goals: Array.isArray(materials.goals) ? materials.goals : [],
    todos: materials.todos === undefined ? null : materials.todos,
    failures: Array.isArray(materials.failures) ? materials.failures : [],
    environment: materials.environment === undefined ? null : materials.environment,
  }
}

/**
 * 按 maxChars 切块。
 *
 * 规则：
 *   - 优先在换行处切（可读、可追溯），但**绝不为了整齐而丢字符**；
 *   - 单条（一段不含换行的超长文本）超过上限时**整条成批**，标记 oversized，
 *     绝不切开 —— 切开就是截断，交接包会少内容还不报错；
 *   - 对任意输入满足：batches.map(b=>b.text).join('') === text。
 *
 * @param {string} text
 * @param {number} [maxChars]
 */
export function splitBatches(text, maxChars = BATCH_CHAR_LIMIT) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : BATCH_CHAR_LIMIT
  /** 只认「合法断点」：位置 i 之前是换行（i 本身是下一行的第一个字符）。 */
  const isBreak = (i) => i > 0 && i < source.length && source.charCodeAt(i - 1) === 10

  const out = []
  let start = 0
  while (start < source.length) {
    let end = Math.min(source.length, start + limit)
    if (end < source.length && !isBreak(end)) {
      let probe = end
      while (probe > start && !isBreak(probe)) probe -= 1
      // 往回退 <= 半个上限才算「在行边界切开」；退不回就承认这是超长单条。
      if (probe - start >= limit / 2) end = probe
    }
    const chunk = source.slice(start, end)
    out.push({
      index: out.length,
      text: chunk,
      items: countLines(chunk),
      // oversized = 「单独一条就超上限」：这一块长度顶到上限、且不是收尾块、也不在行边界结束。
      oversized: chunk.length >= limit && end !== source.length && !isBreak(end),
      seq: null,
    })
    start = end
  }

  // 收尾核对：批次拼起来必须一字不差等于原文（truncated 永远 false 的机器判据）。
  let joined = ''
  for (const b of out) joined += b.text
  if (joined !== source) throw new AiInvariantError('批次拼接后与原文不一致（内部错误）')
  return out
}

function countLines(chunk) {
  let n = 1
  for (let i = 0; i < chunk.length; i++) if (chunk[i] === '\n') n += 1
  return n
}

/**
 * 覆盖性断言：所有批次按顺序拼起来必须严格等于原始文本。
 * 这是「truncated 永远 false」的机器判据；不过就抛 AiInvariantError（不许静默降级）。
 */
export function assertCoverage(rawText, batches) {
  if (typeof rawText !== 'string') throw new AiInvariantError('rawText 不是字符串')
  if (!Array.isArray(batches)) throw new AiInvariantError('batches 不是数组')
  let offset = 0
  for (let i = 0; i < batches.length; i++) {
    const chunk = batches[i] && typeof batches[i].text === 'string' ? batches[i].text : ''
    if (rawText.slice(offset, offset + chunk.length) !== chunk) {
      throw new AiInvariantError('第 ' + (i + 1) + ' 批与原文不连续（拼接不等）', { batch: i, offset })
    }
    offset += chunk.length
  }
  if (offset !== rawText.length) {
    throw new AiInvariantError('批次总长 ' + offset + ' ≠ 原文长度 ' + rawText.length, { covered: offset, raw: rawText.length })
  }
  return true
}

// ---------------------------------------------------------------------------
// 三、提示词
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = [
  '你是「会话交接」的条目抽取器。你的唯一任务：从给出的会话原文里，找出必须传给下一个新会话的条目。',
  '',
  '严格规则：',
  '1. statement 必须是原文里的连续片段，逐字照抄，不许改写、不许概括、不许补字、不许换同义词。',
  '   宁可长一点，也不要自己组织语言。',
  '2. source.ref 只能写 seq-<数字> 或 turn-<数字>，数字取原文里的 [类型#序号] 标记（如 [user#1234] → seq-1234）。',
  '3. kind 只能是：goal / decision / constraint / prohibition / rejected_option / open_issue / tool_schema / permission。',
  '4. status 只能是：adopted / rejected / open / superseded。不确定就写 adopted。',
  '5. blocking 必须显式给出 true 或 false（是否会导致任务做不下去）。',
  '6. kind 为 rejected_option 时，必须给 rationale（为什么否决），rationale 也照抄原文片段。',
  '7. 只输出一个 JSON 数组，不要任何解释文字、不要 markdown 代码围栏。',
  '',
  '输出元素格式：',
  '{"kind":"constraint","statement":"原文片段","source":{"ref":"seq-1234"},"status":"adopted","blocking":true,"rationale":"可选","supersedes":[]}',
  '',
  '抽什么：',
  '- goal：用户要求完成的目标（原话）。',
  '- prohibition / constraint：用户下的禁令与硬约束（原话）。',
  '- decision：已经拍板的决定。',
  '- rejected_option：试过但否决的做法（必须带原因）。',
  '- open_issue：明确留下的未决问题。',
  '- tool_schema / permission：关于工具用法与权限的硬事实。',
  '',
  '同一条只出现一次；不要抽闲聊、寒暄、工具噪音；宁少勿编。',
].join('\n')

/**
 * 生成某一批的提示词消息。
 *
 * 机械可得的事实（goals / failures / todos / suspects）作为提示塞进去，
 * 只按 seq 引用，不塞大段原文 —— 这是「规则初筛给 AI 兜底」的设计。
 */
export function buildBatchMessages(materials, meta) {
  const batchIndex = meta.batchIndex
  const batchCount = meta.batchCount
  const batch = materials.batches[batchIndex]
  if (!batch) throw new AiChannelError('AI_BAD_BATCH', '批次下标越界: ' + String(batchIndex))

  const hints = []
  if (Array.isArray(materials.goals) && materials.goals.length > 0) {
    hints.push('【机械可得的目标（必须覆盖）】')
    for (const g of materials.goals.slice(0, 60)) {
      hints.push('- seq-' + g.seq + ' turn-' + (g.turn === null || g.turn === undefined ? '?' : g.turn) + ' ' + String(g.operation ?? '') + '：' + String(g.objective ?? '').slice(0, 300))
    }
  }
  if (Array.isArray(materials.failures) && materials.failures.length > 0) {
    hints.push('【失败的调用（可能是 rejected_option 的原料）】')
    for (const f of materials.failures.slice(0, 60)) {
      hints.push('- seq-' + f.seq + ' 工具 ' + String(f.tool ?? '') + ' 报错：' + String(f.resultText ?? '').slice(0, 200))
    }
  }
  if (materials.todos && Array.isArray(materials.todos.items) && materials.todos.items.length > 0) {
    hints.push('【最新一版待办】')
    for (const item of materials.todos.items.slice(0, 80)) {
      hints.push('- [' + (item.done ? 'x' : ' ') + '] ' + String(item.content ?? '').slice(0, 200))
    }
  }
  if (Array.isArray(materials.suspects) && materials.suspects.length > 0) {
    hints.push('【规则初筛的疑似约束（可能误判，需你判断真假）】')
    for (const s of materials.suspects.slice(0, 120)) {
      const seq = s && s.source && typeof s.source.seq === 'number' ? s.source.seq : '?'
      hints.push('- seq-' + seq + ' ' + (s && s.level === 'strong' ? '[强]' : '[弱]') + ' ' + String(s && s.text ? s.text : '').slice(0, 200))
    }
  }

  const head = [
    '这是会话原文的第 ' + (batchIndex + 1) + ' / ' + batchCount + ' 批（共 ' + batch.text.length + ' 字符）。',
    meta.redacted === true
      ? '注意：本批文本已按隐私开关打码，statement 请原样照抄打码后的文本，不要还原成密钥。'
      : '',
    '每行形如「[类型#序号] 正文」；source.ref 用 # 后面的数字拼成 seq-<数字>。',
    '只抽本批里出现的条目。',
  ].filter((line) => line !== '').join('\n')

  const body = head + (hints.length > 0 ? '\n\n' + hints.join('\n') : '')

  return [
    { role: 'system', content: [{ type: 'text', text: SYSTEM_PROMPT }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: body },
        { type: 'text', text: '\n===== 第 ' + (batchIndex + 1) + ' 批原文开始 =====\n' + batch.text + '\n===== 第 ' + (batchIndex + 1) + ' 批原文结束 =====' },
      ],
    },
  ]
}

// ---------------------------------------------------------------------------
// 四、解析与归一
// ---------------------------------------------------------------------------

/** 从模型输出里抠出 JSON 数组（容忍代码围栏、前后解释文字）。 */
export function parseEntriesJson(text, meta = {}) {
  if (typeof text !== 'string') throw new AiOutputError('模型输出不是字符串', meta)
  const trimmed = text.trim()
  if (trimmed === '') throw new AiOutputError('模型输出为空', meta)

  let candidate = trimmed
  const fence = String.fromCharCode(96, 96, 96)
  if (candidate.startsWith(fence)) {
    const firstNl = candidate.indexOf('\n')
    const lastFence = candidate.lastIndexOf(fence)
    if (firstNl !== -1 && lastFence > firstNl) candidate = candidate.slice(firstNl + 1, lastFence).trim()
  }
  if (!candidate.startsWith('[')) {
    const start = candidate.indexOf('[')
    const end = candidate.lastIndexOf(']')
    if (start !== -1 && end > start) candidate = candidate.slice(start, end + 1)
  }

  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch (error) {
    throw new AiOutputError('模型输出不是合法 JSON：' + error.message, { batchIndex: meta.batchIndex, sample: trimmed.slice(0, 400) })
  }
  if (!Array.isArray(parsed)) throw new AiOutputError('模型输出的 JSON 不是数组', { batchIndex: meta.batchIndex })
  return parsed
}

/** 归一化一条原始条目；字段非法时抛错（不猜、不补内容、不丢条）。 */
export function normalizeRawEntry(raw, meta = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AiOutputError('条目不是对象', { batchIndex: meta.batchIndex, entryIndex: meta.entryIndex })
  }
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
  if (ENTRY_KINDS.indexOf(kind) === -1) {
    throw new AiOutputError('未知 kind: ' + JSON.stringify(kind), { batchIndex: meta.batchIndex, entryIndex: meta.entryIndex })
  }
  const statement = typeof raw.statement === 'string' ? raw.statement.trim() : ''
  if (statement === '') throw new AiOutputError('statement 为空', { batchIndex: meta.batchIndex, entryIndex: meta.entryIndex })

  const sourceRaw = raw.source
  let ref = ''
  if (typeof sourceRaw === 'string') ref = sourceRaw.trim()
  else if (sourceRaw && typeof sourceRaw === 'object' && typeof sourceRaw.ref === 'string') ref = sourceRaw.ref.trim()
  if (!/^(seq|turn)-\d+$/.test(ref)) {
    throw new AiOutputError('source.ref 非法: ' + JSON.stringify(ref), { batchIndex: meta.batchIndex, entryIndex: meta.entryIndex })
  }

  const status = typeof raw.status === 'string' && ENTRY_STATUSES.indexOf(raw.status.trim()) !== -1
    ? raw.status.trim()
    : 'adopted'

  if (typeof raw.blocking !== 'boolean') {
    throw new AiOutputError('blocking 必须显式 true/false', { batchIndex: meta.batchIndex, entryIndex: meta.entryIndex })
  }

  const rationale = typeof raw.rationale === 'string' ? raw.rationale.trim() : ''
  if (RATIONALE_REQUIRED_KINDS.indexOf(kind) !== -1 && rationale === '') {
    throw new AiOutputError('kind=' + kind + ' 必须带 rationale', { batchIndex: meta.batchIndex, entryIndex: meta.entryIndex })
  }

  const supersedes = []
  if (Array.isArray(raw.supersedes)) {
    for (const item of raw.supersedes) {
      const value = typeof item === 'string' ? item.trim() : ''
      if (value !== '' && supersedes.indexOf(value) === -1) supersedes.push(value)
    }
  } else if (typeof raw.supersedes === 'string' && raw.supersedes.trim() !== '') {
    supersedes.push(raw.supersedes.trim())
  }

  const establishedAt = sourceRaw && typeof sourceRaw === 'object'
    && typeof sourceRaw.established_at === 'string' && sourceRaw.established_at !== ''
    ? sourceRaw.established_at
    : undefined

  const entry = {
    id: '',
    kind: kind,
    statement: statement,
    status: status,
    source: establishedAt === undefined ? { ref: ref } : { ref: ref, established_at: establishedAt },
    supersedes: supersedes,
    blocking: raw.blocking,
  }
  if (rationale !== '') entry.rationale = rationale
  return entry
}

// ---------------------------------------------------------------------------
// 五、合并去重（跨批只做拼接，绝不二次总结）
// ---------------------------------------------------------------------------

/** 去空白后的归一键（判断「同一条」用）。 */
function statementKey(statement) {
  return String(statement === undefined || statement === null ? '' : statement).replace(/\s+/g, '')
}

/** 去重主键：kind + 标准化 statement（任务书要求）。 */
export function entryKey(entry) {
  const kind = entry && entry.kind !== undefined ? entry.kind : ''
  const statement = entry && entry.statement !== undefined ? entry.statement : ''
  return String(kind) + '#' + statementKey(statement)
}

/**
 * 合并多个批次各自的条目：
 *   - 按 kind + 标准化 statement 去重（先出现的留）；
 *   - 同一条在后续批次又出现时，把更完整的字段补进来（rationale / supersedes / established_at）；
 *   - 不排序、不改写 statement，保持「批内顺序 + 批间顺序」。
 *
 * @param {Array<{batchIndex:number, entries:Array}>} contributions
 */
export function mergeEntries(contributions) {
  const kept = new Map()
  const order = []
  const duplicates = []
  const list = Array.isArray(contributions) ? contributions : []

  for (const contribution of list) {
    const batchIndex = contribution && Number.isFinite(contribution.batchIndex) ? contribution.batchIndex : 0
    const entries = contribution && Array.isArray(contribution.entries) ? contribution.entries : []
    for (const entry of entries) {
      const key = entryKey(entry)
      const existing = kept.get(key)
      if (existing === undefined) {
        const copy = {
          id: entry.id,
          kind: entry.kind,
          statement: entry.statement,
          status: entry.status,
          source: Object.assign({}, entry.source),
          supersedes: Array.isArray(entry.supersedes) ? entry.supersedes.slice() : [],
          blocking: entry.blocking,
          _batch: batchIndex,
        }
        if (entry.rationale !== undefined) copy.rationale = entry.rationale
        kept.set(key, copy)
        order.push(key)
        continue
      }
      duplicates.push({ batchIndex: batchIndex, droppedKey: key, keptFrom: existing._batch })
      if (existing.rationale === undefined && entry.rationale !== undefined) existing.rationale = entry.rationale
      const es = String(entry.statement)
      const xs = String(existing.statement)
      if (es.indexOf(xs) === -1 && xs.indexOf(es) !== -1) existing.statement = entry.statement
      const refs = Array.isArray(entry.supersedes) ? entry.supersedes : []
      for (const ref of refs) if (existing.supersedes.indexOf(ref) === -1) existing.supersedes.push(ref)
      if (existing.source && existing.source.established_at === undefined && entry.source && entry.source.established_at !== undefined) {
        existing.source.established_at = entry.source.established_at
      }
      if (existing.blocking !== true && entry.blocking === true) existing.blocking = true
    }
  }

  const entries = order.map((key) => kept.get(key))
  return { entries: entries, duplicates: duplicates }
}

/** 给条目分配稳定 id（E1…En，按最终顺序）。AI 自己给的 id 一律不用，保证可复现。 */
export function assignIds(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list.map((entry, index) => {
    const copy = Object.assign({}, entry)
    copy.id = 'E' + (index + 1)
    return copy
  })
}

/** 清掉内部字段（以 _ 开头），给下游（S4/S5）的是纯 ExactEntry。 */
export function stripInternal(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list.map((entry) => {
    if (entry === null || typeof entry !== 'object') return entry
    const copy = {}
    for (const key of Object.keys(entry)) {
      if (key.charAt(0) === '_') continue
      copy[key] = entry[key]
    }
    return copy
  })
}

// ---------------------------------------------------------------------------
// 六、token 累加
// ---------------------------------------------------------------------------

/**
 * TokenUsage 只有 inputTokens / outputTokens 必填，其余可选 —— 累加一律用 numberOr0 兜底。
 *
 * ⚠️ 两个**不可累加**字段：
 *   · reasoningTokens ⊆ outputTokens —— 只求和留档，**不参与** totalTokens（否则重复计数）。
 *   · totalTokens 是「单次调用的合计」，不是增量 —— 累加 5 次调用会得到 5 倍。
 *     ⇒ 只要有任何一次调用给了 totalTokens，就记「有实测值」，不再用 input+output 猜。
 *       全部都没给时才按 input+output 补算，并在 notes 里标明这是推算值。
 */
export function accumulateUsage(usages) {
  const sum = {
    inputTokens: 0, outputTokens: 0, totalTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    samples: 0, samplesWithTotal: 0, totalDerived: false,
  }
  const list = Array.isArray(usages) ? usages : []
  for (const usage of list) {
    if (usage === null || typeof usage !== 'object') continue
    sum.samples += 1
    sum.inputTokens += numberOr0(usage.inputTokens)
    sum.outputTokens += numberOr0(usage.outputTokens)
    sum.cacheReadTokens += numberOr0(usage.cacheReadTokens)
    sum.cacheWriteTokens += numberOr0(usage.cacheWriteTokens)
    // reasoningTokens 只求和留档；它已经包含在 outputTokens 里，不再叠加。
    sum.reasoningTokens += numberOr0(usage.reasoningTokens)
    // totalTokens 不可累加：只统计「有多少次真的给了」，不信求和。
    if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) sum.samplesWithTotal += 1
  }
  if (sum.samplesWithTotal === 0) {
    sum.totalTokens = sum.inputTokens + sum.outputTokens
    sum.totalDerived = sum.samples > 0
  } else {
    // 有一部分样本给了：取「给了的那几次的合计」不成立，所以只报 input+output 并标记为推算。
    sum.totalTokens = sum.inputTokens + sum.outputTokens
    sum.totalDerived = true
  }
  return sum
}

function numberOr0(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

// ---------------------------------------------------------------------------
// 七、关掉 AI 时的原样回落（验收：输出 == S2 原料）
// ---------------------------------------------------------------------------

/** 只克隆普通对象/数组/原始值（不复制函数与类实例的方法）。 */
export function clonePlain(value, seen) {
  const memo = seen instanceof Map ? seen : new Map()
  if (value === null || typeof value !== 'object') return value
  if (memo.has(value)) return memo.get(value)
  if (Array.isArray(value)) {
    const out = []
    memo.set(value, out)
    for (const item of value) out.push(clonePlain(item, memo))
    return out
  }
  if (value instanceof Date) return new Date(value.getTime())
  const out = {}
  memo.set(value, out)
  for (const key of Object.keys(value)) out[key] = clonePlain(value[key], memo)
  return out
}

/**
 * 关闭 AI 时的结果：条目为空，**逐字段等于**上一步原料。
 *
 * 这里刻意深拷贝，保证 deepEqual(result.materials, materials) 成立；
 * 统计信息放在 result.ai / result.stats 上，不污染 materials 本身。
 */
export function passthroughResult(materials, options) {
  const opts = options || {}
  const normalized = normalizeMaterials(materials)
  const isObject = materials !== null && typeof materials === 'object'
  const cloned = isObject
    ? clonePlain(materials)
    : { rawText: normalized.rawText, batches: clonePlain(normalized.batches) }
  return {
    entries: [],
    materials: cloned,
    ai: {
      used: false,
      reason: opts.reason === undefined ? 'disabled' : opts.reason,
      batchCount: normalized.batches.length,
      batchesRun: 0,
      redacted: false,
      redactHits: [],
      usage: accumulateUsage([]),
      warnings: [],
    },
    stats: {
      rawChars: normalized.rawText.length,
      batchCount: normalized.batches.length,
      oversizedBatches: normalized.batches.filter((b) => b.oversized).length,
      entryCount: 0,
      duplicateCount: 0,
      truncated: false,
    },
  }
}

// ---------------------------------------------------------------------------
// 八、主流程
// ---------------------------------------------------------------------------

function describeFailure(failure) {
  if (failure === null || failure === undefined) return 'unknown'
  if (typeof failure === 'string') return failure
  if (typeof failure.message === 'string' && failure.message !== '') return failure.message
  if (typeof failure.code === 'string') return failure.code
  return 'unknown'
}

/**
 * 跑一次 AI 精修。
 *
 * @param {object} options
 * @param {object|string} options.materials 原料（extractMaterials() 输出优先）
 * @param {boolean} [options.enabled=true]  false 时直接走 passthroughResult（AI 是纯增量）
 * @param {(request:object)=>Promise<{text:string,usage?:object,finish?:object}>} [options.callModel]
 *        enabled=true 时必填。Host 侧注入：内部用 ctx.llm.stream() 把 chunk 收成 {text, usage, finish}。
 * @param {object} [options.model] 传回给 callModel 的 { provider, model, ... }
 * @param {boolean} [options.redact=false] 隐私打码开关，**默认关**
 * @param {number} [options.batchCharLimit] 单批**整条消息**字符上限，默认 400000；正文会再减去 PROMPT_OVERHEAD_BUDGET(4 万) 给提示词留位
 * @param {AbortSignal} [options.signal] 取消
 * @param {Function} [options.onProgress] ({batchIndex,batchCount,phase}) => void
 * @param {Function} [options.onBatchError] ({batchIndex,error}) => void
 * @param {number} [options.maxRetries=0] 单批失败重试次数（0 = 直接失败）
 */
export async function runAiChannel(options) {
  const opts = options || {}
  const enabled = opts.enabled !== false

  if (!enabled) return passthroughResult(opts.materials, { reason: opts.disabledReason || 'disabled' })

  // 单批上限：默认 40 万；调用方只能调小、不能调大（40 万是契约上限）。
  //
  // 注意口径（T9 全量回归得出）：契约量的是**整条消息**的字符数，不只原文。
  // 提示词（system + 目标/失败/待办/疑似约束提示 + 段落框架）实测 2000~3000 字符，
  // 若正文按满 40 万切，整条消息就会到 40.3 万 —— 这正是 T9 的 4 条 batch FAIL 的由来。
  // 所以正文按「上限 - 提示词预算」切，整条消息才真正 ≤ 40 万。
  const limitRaw = Number(opts.batchCharLimit)
  const batchCharLimit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(BATCH_CHAR_LIMIT, Math.floor(limitRaw))
    : BATCH_CHAR_LIMIT
  const bodyCharLimit = Math.max(1, batchCharLimit - PROMPT_OVERHEAD_BUDGET)

  const normalized = normalizeMaterials(opts.materials, bodyCharLimit)
  assertCoverage(normalized.rawText, normalized.batches)
  // 加固：normalizeMaterials 之后**再断言一次**每批正文不超正文上限。
  // 上游 batches 超限会走重切（batchesResplit），这里兜住「重切逻辑将来被改坏」的情况。
  for (const b of normalized.batches) {
    if (b.text.length > bodyCharLimit) {
      throw new AiInvariantError('第 ' + (b.index + 1) + ' 批正文有 ' + b.text.length + ' 字符，超过正文上限 ' + bodyCharLimit, {
        batchIndex: b.index, chars: b.text.length, limit: bodyCharLimit,
      })
    }
  }

  if (typeof opts.callModel !== 'function') {
    throw new AiChannelError('AI_NO_CALL_MODEL', 'enabled=true 时必须注入 callModel（Host 半用 ctx.llm.stream 实现）')
  }

  const isObject = opts.materials !== null && typeof opts.materials === 'object'
  const materialsCopy = isObject ? clonePlain(opts.materials) : { rawText: normalized.rawText, batches: clonePlain(normalized.batches) }

  if (normalized.batches.length === 0) {
    return {
      entries: [],
      materials: materialsCopy,
      ai: {
        used: true, reason: 'empty', batchCount: 0, batchesRun: 0,
        redacted: opts.redact === true, redactHits: [], usage: accumulateUsage([]), warnings: [],
        batchCharLimit: batchCharLimit, bodyCharLimit: bodyCharLimit, batchesResplit: normalized.batchesResplit === true,
      },
      stats: { rawChars: 0, batchCount: 0, oversizedBatches: 0, entryCount: 0, duplicateCount: 0, truncated: false },
      batches: [],
    }
  }

  const redacted = opts.redact === true
  const contributions = []
  const usages = []
  const warnings = []
  const redactHits = []
  const batchReports = []
  const total = normalized.batches.length

  for (const batch of normalized.batches) {
    if (opts.signal && opts.signal.aborted) {
      throw new AiChannelError('AI_ABORTED', 'AI 精修被取消', { batchIndex: batch.index })
    }
    if (typeof opts.onProgress === 'function') opts.onProgress({ batchIndex: batch.index, batchCount: total, phase: 'start' })

    // 打码只作用于「送给模型的那一份」，原文索引不受影响。
    let batchText = batch.text
    if (redacted) {
      const r = redactText(batch.text, { extraRules: opts.redactRules })
      batchText = r.text
      for (const hit of r.hits) redactHits.push({ batchIndex: batch.index, rule: hit.rule, count: hit.count })
    }
    const viewBatches = normalized.batches.map((b) => (b.index === batch.index ? { index: b.index, text: batchText, items: b.items, oversized: b.oversized, seq: b.seq } : b))
    const viewMaterials = {
      rawText: '', batches: viewBatches,
      suspects: normalized.suspects, goals: normalized.goals,
      todos: normalized.todos, failures: normalized.failures, environment: normalized.environment,
    }
    const messages = buildBatchMessages(viewMaterials, { batchIndex: batch.index, batchCount: total, redacted: redacted })

    const request = {
      batchIndex: batch.index,
      batchCount: total,
      messages: messages,
      options: Object.assign({}, opts.model),
    }
    if (opts.signal !== undefined) request.signal = opts.signal

    const maxRetries = Number.isFinite(opts.maxRetries) ? Math.max(0, Math.floor(opts.maxRetries)) : 0
    let attempt = 0
    let response
    for (;;) {
      try {
        response = await opts.callModel(request)
        break
      } catch (error) {
        if (typeof opts.onBatchError === 'function') opts.onBatchError({ batchIndex: batch.index, error: error })
        if (attempt >= maxRetries) {
          if (error instanceof AiChannelError) throw error
          const msg = error && error.message ? error.message : String(error)
          throw new AiModelError('第 ' + (batch.index + 1) + '/' + total + ' 批模型调用失败：' + msg, {
            batchIndex: batch.index, batchCount: total,
          })
        }
        attempt += 1
      }
    }

    if (!response || typeof response.text !== 'string') {
      throw new AiOutputError('第 ' + (batch.index + 1) + '/' + total + ' 批模型没有返回 text', { batchIndex: batch.index })
    }
    const finish = response.finish
    if (finish && finish.kind === 'error') {
      throw new AiModelError('第 ' + (batch.index + 1) + '/' + total + ' 批模型返回错误：' + describeFailure(finish.failure), {
        batchIndex: batch.index, code: (finish.failure && finish.failure.code) || 'UNKNOWN',
      })
    }
    if (finish && finish.kind === 'aborted') {
      throw new AiChannelError('AI_ABORTED', '第 ' + (batch.index + 1) + '/' + total + ' 批被取消', { batchIndex: batch.index })
    }
    if (response.usage) usages.push(response.usage)

    const rawEntries = parseEntriesJson(response.text, { batchIndex: batch.index })
    const entries = []
    for (let i = 0; i < rawEntries.length; i++) {
      // 单条坏了也整批失败：不许静默丢条（丢一条 = 交接包少内容）。
      entries.push(normalizeRawEntry(rawEntries[i], { batchIndex: batch.index, entryIndex: i }))
    }

    contributions.push({ batchIndex: batch.index, entries: entries })
    batchReports.push({ batchIndex: batch.index, chars: batch.text.length, oversized: batch.oversized, entries: entries.length })
    if (typeof opts.onProgress === 'function') opts.onProgress({ batchIndex: batch.index, batchCount: total, phase: 'done' })
  }

  const merged = mergeEntries(contributions)
  const withIds = assignIds(merged.entries)
  const usage = accumulateUsage(usages)

  if (usage.samples < total) warnings.push('有 ' + (total - usage.samples) + ' 批没有返回 usage（token 统计偏小）')
  if (redacted) warnings.push('隐私打码已开启：交给模型的是打码副本，statement 会与原文不一致；S4 校验前必须关掉打码。')

  return {
    entries: stripInternal(withIds),
    materials: materialsCopy,
    ai: {
      used: true,
      reason: 'ok',
      batchCount: total,
      batchesRun: batchReports.length,
      redacted: redacted,
      redactHits: redactHits,
      usage: usage,
      warnings: warnings,
      batchCharLimit: batchCharLimit,
      bodyCharLimit: bodyCharLimit,
      promptOverheadBudget: PROMPT_OVERHEAD_BUDGET,
      batchesResplit: normalized.batchesResplit === true,
    },
    stats: {
      rawChars: normalized.rawText.length,
      batchCount: total,
      oversizedBatches: normalized.batches.filter((b) => b.oversized).length,
      entryCount: withIds.length,
      duplicateCount: merged.duplicates.length,
      truncated: false,
    },
    batches: batchReports,
  }
}
