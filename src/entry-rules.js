/**
 * 规则内核 —— ExactEntry 数据结构 + 生成时校验器
 *
 * ## 这一层是什么
 *
 * 第 3 层（校验器）的唯一职责：**把 AI 精修回来的条目逐条核对原文，
 * 任何一条不过就报错，不产出交接包。**
 *
 * 规则不替 AI 判，但 AI 也绝不许改写原文 —— 本模块就是这条边界的执行者。
 *
 * ## 为什么必须存在（不能靠"相信 AI"）
 *
 * 反复压缩之所以丢约束，是因为每一步都在「概括上一步的概括」。
 * 只要允许 AI 把「不许删除任何文件」改写成「注意文件安全」，
 * 下一跳就再也追不回原文了：改写的条目与原文之间没有指针，无法校验。
 * 所以 statement 必须是**原始事件流里的原文子串**，一个字的差别都算失败。
 *
 * ## 数据源（source）可以是
 *
 *   1. 原始事件数组       DSH session.jsonl 解出来的一行行事件 [{type:'user/message',...}]
 *                         → 内部调用 normalizeSession() 转成规范结构
 *   2. 规范化会话         normalizeSession() 的输出
 *   3. 平铺原文列表       [{ seq:number, text:string, kind?:string, turn?:number }]
 *                         （selftest 与单测用，也方便别的模块直接喂一段原文）
 *   4. 包一层             { events: [...] }
 *
 *   ❌ **extractMaterials() 的输出不行**：它不保留 seq→原文 的映射
 *      （timeline 没被返回，batches 是加了 [kind#seq] 前缀的拼接串）。
 *      传进来会抛 CorpusError —— 这是故意的：宁可当场炸，
 *      也不能让"索引空 → 全部条目报成改写过"这种静默灾难流下去。
 *
 * ## 出处格式
 *
 *   source.ref = "seq-1234"  → 精确指向 seq=1234 的那条事件
 *   source.ref = "turn-7"    → 指向 turn=7 的全部事件（数据源必须带 turn 信息）
 *
 * ## 本次生成时的 4 条校验（不依赖上一份交接包）
 *
 *   ① 每条 statement 必须是原始事件流里的原文子串   → E_STATEMENT_NOT_FOUND
 *   ② 每条 source.ref 必须能解析到真实事件（不许凭空新增）
 *                                                  → E_INVALID_SOURCE_REF / E_SOURCE_UNRESOLVED
 *   ③ kind==='rejected_option' 必须带 rationale（死路必须写清为什么）
 *                                                  → E_REJECTED_OPTION_NO_RATIONALE
 *   ④ 任何一条不过 → ok=false；assertValid() 抛错，调用方**不得生成交接包**
 *
 * ## 跨跳三条断言（只在"用户手动继续上一份交接包"时才有 previous）
 *
 *   checkStatusIntegrity(previous, current)：
 *     断言 1  消失了                              → E_ENTRY_DISAPPEARED
 *     断言 2  被 supersede 时原地改写 statement/kind → E_ENTRY_REWRITTEN_IN_PLACE
 *     断言 3  未被 supersede 却变了                → E_ENTRY_CHANGED_WITHOUT_SUPERSEDE
 *
 * ## 只追加的铁律怎么落到代码里
 *
 *   - 状态变更 = 新建一条带 supersedes 的条目，旧条目 status 改 superseded 但**保留**；
 *   - 若某条 supersedes 指向本批内的 X，X 的 status 就必须是 superseded
 *     （否则 E_SUPERSEDE_TARGET_NOT_SUPERSEDED —— 这就是"原地改写"的机器判据）。
 */

import { normalizeSession } from './session-parser.js'

// ---------------------------------------------------------------------------
// 一、数据结构定义（定稿）
// ---------------------------------------------------------------------------

/** 允许的 kind。8 种，与 docs/新总纲.md 第四章、任务说明书.md 第五章一致。 */
export const ENTRY_KINDS = Object.freeze([
  'goal',            // 目标
  'decision',        // 决定
  'constraint',      // 约束
  'prohibition',     // 禁令
  'rejected_option', // 被否决的选项（死路）★ 必须带 rationale
  'open_issue',      // 未决问题
  'tool_schema',     // 工具约束
  'permission',      // 权限
])

/** 允许的 status。 */
export const ENTRY_STATUSES = Object.freeze(['adopted', 'rejected', 'open', 'superseded'])

/** 必须带 rationale 的 kind（死路的"为什么"是交接包里价值最高的内容）。 */
export const RATIONALE_REQUIRED_KINDS = Object.freeze(['rejected_option'])

/**
 * 同 kind 条目内的稳定输出顺序（渲染器 t4 用）。
 * 语义上沿用 新总纲.md 第五章的固定顺序；open_issue 通常渲染到 OPEN QUESTIONS，
 * 具体分节由渲染器决定，这里只保证**顺序固定、可复现**。
 */
export const KIND_ORDER = Object.freeze([
  'goal',
  'prohibition',
  'constraint',
  'decision',
  'rejected_option',
  'tool_schema',
  'permission',
  'open_issue',
])

/** source.ref 的语法：seq-<数字> | turn-<数字>。 */
const REF_RE = /^(seq|turn)-(\d+)$/

/** 数据源无法识别时抛的错（编程错误，不是内容错误）。 */
export class CorpusError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CorpusError'
    this.code = 'CORPUS_ERROR'
  }
}

/** 校验不通过时抛的错。report 里带全部明细（error code / entryId / 出处）。 */
export class HandoffValidationError extends Error {
  constructor(report) {
    super(summarizeReport(report))
    this.name = 'HandoffValidationError'
    this.code = 'HANDOFF_VALIDATION_FAILED'
    this.report = report
  }
}

// ---------------------------------------------------------------------------
// 二、ExactEntry 归一化
// ---------------------------------------------------------------------------

/**
 * 把 AI 回来的「像条目的东西」归一化成 ExactEntry。
 *
 * 只做**不改变语义**的搬运：修类型、拆 source 简写、把 supersedes 统一成数组、
 * 去掉首尾空白。**绝不补内容、绝不猜测、绝不改 statement 的文字**。
 *
 * @param {any} raw
 * @returns {{id:string, kind:string, statement:string, status:string,
 *            source:{ref:string, established_at?:string},
 *            rationale:(string|undefined), supersedes:string[], blocking:any}}
 */
export function normalizeEntry(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const id = typeof src.id === 'string'
    ? src.id.trim()
    : (typeof src.id === 'number' ? String(src.id) : '')

  const sourceRaw = src.source
  let source
  if (typeof sourceRaw === 'string') {
    source = { ref: sourceRaw.trim() }
  } else if (sourceRaw && typeof sourceRaw === 'object' && !Array.isArray(sourceRaw)) {
    source = { ref: typeof sourceRaw.ref === 'string' ? sourceRaw.ref.trim() : '' }
    if (typeof sourceRaw.established_at === 'string' && sourceRaw.established_at.length > 0) {
      source.established_at = sourceRaw.established_at
    }
  } else {
    source = { ref: '' }
  }

  let supersedes = []
  if (Array.isArray(src.supersedes)) {
    supersedes = src.supersedes
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim())
      .filter((x) => x.length > 0)
  } else if (typeof src.supersedes === 'string' && src.supersedes.trim().length > 0) {
    supersedes = [src.supersedes.trim()]
  }

  const rationale = typeof src.rationale === 'string' ? src.rationale.trim() : ''

  return {
    id,
    kind: typeof src.kind === 'string' ? src.kind.trim() : '',
    statement: typeof src.statement === 'string' ? src.statement.trim() : '',
    // status 缺省按 adopted：AI 漏写状态是常见小毛病，不值得整包失败；
    // 但 kind / statement / source / blocking 缺了必须报错。
    status: typeof src.status === 'string' ? src.status.trim() : 'adopted',
    source,
    rationale: rationale.length > 0 ? rationale : undefined,
    supersedes,
    // blocking 保留原值：是不是 boolean 由校验器判（必须显式标注，不许有默认值）
    blocking: src.blocking,
  }
}

/** 拼一个 seq 出处。 */
export function makeSeqRef(seq) {
  return 'seq-' + seq
}

/** 解析 source.ref；语法不对返回 null。 */
export function parseRef(ref) {
  if (typeof ref !== 'string') return null
  const m = REF_RE.exec(ref.trim())
  if (!m) return null
  return { type: m[1], value: Number(m[2]), ref: m[0] }
}

/** 折叠空白（展示用：把连续空白压成一个空格）。 */
export function collapseWhitespace(s) {
  return String(s).replace(/\s+/g, ' ').trim()
}

/**
 * 去掉全部空白（"仅空白不同"的兜底判定专用）。
 *
 * 判据必须去掉空白而不是折叠：AI 可能把原文里的一句拆成两行喂回来，
 * 这时 needle 比原文**多**一个换行，折叠后两边仍然不相等。
 * 去掉空白后两边相等 ⇒ 文字逐字一致，只是排版不同 ⇒ 记 warning 放行。
 * 改一个字（非空白字符）依旧会被抓出来。
 */
export function stripWhitespace(s) {
  return String(s).replace(/\s+/g, '')
}

// ---------------------------------------------------------------------------
// 三、原文索引（事件流 → 可查原文）
// ---------------------------------------------------------------------------

function makeSpanLookup(spans) {
  const starts = spans.map((s) => s.start)
  return function spanAt(at) {
    let lo = 0
    let hi = spans.length - 1
    let ans = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid] <= at) {
        ans = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (ans < 0) return null
    const sp = spans[ans]
    return at < sp.end ? sp : null
  }
}

function finalizeIndex(records, sourceKind, norm) {
  const byRef = new Map()
  const byTurn = new Map()
  for (const r of records) {
    let list = byRef.get(r.ref)
    if (!list) {
      list = []
      byRef.set(r.ref, list)
    }
    list.push(r)
    if (typeof r.turn === 'number') {
      let tl = byTurn.get(r.turn)
      if (!tl) {
        tl = []
        byTurn.set(r.turn, tl)
      }
      tl.push(r)
    }
  }

  // 拼一条大串，做一次性 indexOf 扫描（比对 700 万字的会话逐条 includes 快得多）。
  // 每条记录记住自己在串里的区间，命中时用二分查回记录，跨记录的"假命中"靠区间判定丢掉。
  const parts = []
  const spans = []
  let off = 0
  for (const r of records) {
    if (!r.text) continue
    parts.push(r.text)
    spans.push({ start: off, end: off + r.text.length, rec: r })
    off += r.text.length
  }
  const corpus = { text: parts.join(''), spans }

  const index = {
    sourceKind,
    records,
    byRef,
    byTurn,
    corpus,
    norm: norm ?? null,
    hasTurnInfo: byTurn.size > 0,
    chars: corpus.text.length,
  }
  index.spanAt = makeSpanLookup(spans)
  return index
}

function indexFromPlainList(items) {
  const records = []
  for (const it of items) {
    if (typeof it.text !== 'string' || it.text.length === 0) continue
    const seq = typeof it.seq === 'number' ? it.seq : null
    const ref = typeof it.ref === 'string' && it.ref.length > 0
      ? it.ref
      : (seq === null ? '' : makeSeqRef(seq))
    if (!ref) continue
    records.push({
      ref,
      seq,
      turn: typeof it.turn === 'number' ? it.turn : null,
      kind: typeof it.kind === 'string' ? it.kind : 'text',
      text: it.text,
    })
  }
  return finalizeIndex(records, 'plain-list', null)
}

function indexFromNormalized(norm, sourceKind) {
  const records = []
  const add = (seq, turn, kind, text) => {
    if (typeof text !== 'string' || text.length === 0) return
    if (typeof seq !== 'number') return
    records.push({
      ref: makeSeqRef(seq),
      seq,
      turn: typeof turn === 'number' ? turn : null,
      kind,
      text,
    })
  }

  for (const m of norm.userMessages ?? []) add(m.seq, m.turn, 'user', m.text)
  for (const m of norm.infraInjection ?? []) add(m.seq, m.turn, 'infra:' + m.kind, m.text)
  for (const m of norm.otherInjection ?? []) add(m.seq, m.turn, 'inject:' + m.kind, m.text)
  for (const s of norm.assistantSteps ?? []) {
    add(s.seq, s.turn, 'reasoning', s.reasoning)
    add(s.seq, s.turn, 'assistant', s.text)
  }
  for (const c of norm.toolCalls ?? []) {
    add(c.seq, c.turn, 'tool-call', c.arguments)
    add(c.seq, c.turn, 'tool-name', c.name)
  }
  // 注意：解析器没给 tool/result 存 turn，所以工具结果只能按 seq 引用
  for (const r of norm.toolResults ?? []) add(r.seq, null, 'tool-result', r.text)
  for (const g of norm.goals ?? []) add(g.seq, g.turn, 'goal', g.objective)
  for (const td of norm.todos ?? []) {
    for (const it of td.items ?? []) add(td.seq, td.turn, 'todo', it.content)
  }
  for (const d of norm.deliverables ?? []) {
    for (const f of d.files ?? []) {
      add(d.seq, d.turn, 'deliverable-path', f.path)
      add(d.seq, d.turn, 'deliverable-desc', f.description)
    }
  }
  for (const c of norm.compactions ?? []) add(c.seq, null, 'compaction-summary', c.summary)

  return finalizeIndex(records, sourceKind, norm)
}

/**
 * 建原文索引。
 *
 * @param {any} source 见文件头「数据源」一节
 * @returns {object} 内部结构（除 records / byRef / byTurn / spanAt / chars 外不要依赖）
 * @throws {CorpusError} 数据源无法识别时（编程错误，必须当场炸，不许静默降级）
 */
export function buildEventIndex(source) {
  // 已经是索引（流水线里建一次、反复用）→ 原样返回
  if (
    source &&
    typeof source === 'object' &&
    source.byRef instanceof Map &&
    Array.isArray(source.records) &&
    source.corpus &&
    typeof source.corpus.text === 'string'
  ) {
    return source
  }

  if (source === null || source === undefined) {
    throw new CorpusError(
      '数据源为空：校验需要 normalizeSession() 的输出、原始事件数组或 [{seq,text}] 列表'
    )
  }

  if (Array.isArray(source)) {
    const items = source.filter((x) => x && typeof x === 'object' && !Array.isArray(x))
    if (items.length === 0) throw new CorpusError('数据源是空数组，建不出原文索引')
    const hasText = items.some((x) => typeof x.text === 'string')
    const hasType = items.some((x) => typeof x.type === 'string')
    if (hasText) return indexFromPlainList(items)
    if (hasType) return indexFromNormalized(normalizeSession(items), 'raw-events')
    throw new CorpusError('数据源数组的每一项既没有 text 也没有 type 字段，无法识别')
  }

  if (typeof source === 'object') {
    if (Array.isArray(source.events)) return buildEventIndex(source.events)
    if (Array.isArray(source.userMessages) && Array.isArray(source.assistantSteps)) {
      return indexFromNormalized(source, 'normalized')
    }
    if (
      Array.isArray(source.batches) ||
      Array.isArray(source.suspects) ||
      typeof source.rawText === 'string'
    ) {
      throw new CorpusError(
        '这是 extractMaterials() 的输出：它不带 seq→原文 映射，无法核对原文。' +
        '请把 normalizeSession() 的输出（norm）或原始事件数组传进来。'
      )
    }
  }

  throw new CorpusError('无法识别的数据源：需要 normalizeSession() 输出、原始事件数组或 [{seq,text}] 列表')
}

// ---------------------------------------------------------------------------
// 四、原文查找
// ---------------------------------------------------------------------------

/**
 * 在整条语料里找 needle 的全部精确出现位置，返回它们所属的记录（按 ref 去重）。
 * 跨记录的"假命中"会被丢弃（匹配区间必须完整落在某一条记录内）。
 */
function findAllExact(index, needle, limit = 6) {
  const out = []
  if (needle.length === 0 || index.corpus.text.length === 0) return out
  const text = index.corpus.text
  let from = 0
  while (out.length < limit) {
    const at = text.indexOf(needle, from)
    if (at === -1) break
    const span = index.spanAt(at)
    if (span && at + needle.length <= span.end) {
      if (!out.some((h) => h.rec.ref === span.rec.ref)) out.push({ at, rec: span.rec })
    }
    from = at + 1
  }
  return out
}

/** 在给定记录集合里找"仅空白不同"的匹配（兜底，绝不放行改字）。 */
function findWhitespaceMatch(recs, strippedNeedle) {
  if (strippedNeedle.length === 0) return null
  for (const r of recs) {
    if (stripWhitespace(r.text).includes(strippedNeedle)) return r
  }
  return null
}

/** 按 ref 取记录。 */
function resolveRef(index, parsed) {
  if (!parsed) return []
  if (parsed.type === 'seq') return index.byRef.get(parsed.ref) ?? []
  return index.byTurn.get(parsed.value) ?? []
}

// ---------------------------------------------------------------------------
// 五、本次生成时的校验（4 条）
// ---------------------------------------------------------------------------

/**
 * 校验 AI 精修产出的条目集合。
 *
 * **任何一条不过就 ok=false**；调用方拿到 ok=false 时不得渲染交接包。
 *
 * @param {Array} entries 原始条目数组（来自 AI 精修的结构化输出，未归一化也行）
 * @param {any} source 原文数据源，见文件头
 * @param {{allowAttributionMismatch?:boolean, requireGoalCoverage?:boolean,
 *          requireEntries?:boolean}} [options]
 *   allowAttributionMismatch=true：原文存在但出处指错时只记 warning（默认当错误）
 *   requireGoalCoverage=true：机械可知的 goal 未被任何条目引用时当错误（默认 warning）
 *   requireEntries=true：条目为空时当错误（默认 warning）
 * @throws {CorpusError} 数据源无法识别（编程错误）
 */
export function validateEntries(entries, source, options = {}) {
  const opts = {
    allowAttributionMismatch: false,
    requireGoalCoverage: false,
    requireEntries: false,
    ...options,
  }

  const errors = []
  const warnings = []
  const err = (code, message, extra = {}) => errors.push({ code, message, ...extra })
  const warn = (code, message, extra = {}) => warnings.push({ code, message, ...extra })

  const index = buildEventIndex(source)

  let perEntry = []

  const finish = (list) => {
    const kindCounts = {}
    const statusCounts = {}
    let blockingCount = 0
    for (const e of list) {
      kindCounts[e.kind] = (kindCounts[e.kind] ?? 0) + 1
      statusCounts[e.status] = (statusCounts[e.status] ?? 0) + 1
      if (e.blocking === true) blockingCount += 1
    }
    return {
      ok: errors.length === 0,
      entryCount: list.length,
      errors,
      warnings,
      entries: perEntry,
      source: { kind: index.sourceKind, records: index.records.length, chars: index.chars },
      stats: { kindCounts, statusCounts, blockingCount },
    }
  }

  if (!Array.isArray(entries)) {
    err('E_ENTRIES_NOT_ARRAY', '条目集合必须是数组（应来自 AI 精修的结构化输出）')
    return finish([])
  }

  const list = entries.map(normalizeEntry)

  if (list.length === 0) {
    if (opts.requireEntries) {
      err('E_NO_ENTRIES', '一条条目都没有：交接包不得静默为空')
    } else {
      warn('W_NO_ENTRIES', '条目为空（若旧会话确实没有约束/决定，可以继续）')
    }
    return finish(list)
  }

  const seenIds = new Set()

  for (let i = 0; i < list.length; i++) {
    const e = list[i]
    const label = e.id || ('#' + i)
    const rec = {
      id: e.id,
      ok: true,
      statement: { ok: false, exact: false, ref: null },
      source: { ok: false },
      rationale: { ok: true },
    }
    const startedAt = errors.length

    // ---- 结构（前提条件） ----
    if (!e.id) {
      err('E_MISSING_ID', '第 ' + i + ' 条条目缺 id', { index: i })
    } else if (seenIds.has(e.id)) {
      err('E_DUPLICATE_ID', '条目 id 重复：' + e.id, { entryId: e.id })
    } else {
      seenIds.add(e.id)
    }

    if (!ENTRY_KINDS.includes(e.kind)) {
      err(
        'E_UNKNOWN_KIND',
        '条目 ' + label + ' 的 kind「' + e.kind + '」不在允许集合内（' +
        ENTRY_KINDS.join('/') + '）',
        { entryId: e.id }
      )
    }

    if (!ENTRY_STATUSES.includes(e.status)) {
      err(
        'E_INVALID_STATUS',
        '条目 ' + label + ' 的 status「' + e.status + '」不在允许集合内（' +
        ENTRY_STATUSES.join('/') + '）',
        { entryId: e.id }
      )
    }

    if (e.blocking !== true && e.blocking !== false) {
      err(
        'E_INVALID_BLOCKING',
        '条目 ' + label + ' 的 blocking 必须显式写成 true/false（丢失会改变允许的动作才算 true），' +
        '实际是 ' + JSON.stringify(e.blocking === undefined ? '<缺失>' : e.blocking),
        { entryId: e.id }
      )
    }

    if (e.statement.length === 0) {
      err('E_EMPTY_STATEMENT', '条目 ' + label + ' 的 statement 为空', { entryId: e.id })
    }

    // ---- 断言 ③：死路必须写清为什么 ----
    if (
      RATIONALE_REQUIRED_KINDS.includes(e.kind) &&
      !(typeof e.rationale === 'string' && e.rationale.length > 0)
    ) {
      rec.rationale.ok = false
      err(
        'E_REJECTED_OPTION_NO_RATIONALE',
        '条目 ' + label + ' 是 rejected_option（死路），必须写 rationale 说明「为什么不行」，' +
        '否则新会话只会原样再试一次',
        { entryId: e.id }
      )
    }

    // ---- 断言 ②：出处必须解析到真实事件 ----
    const parsed = parseRef(e.source.ref)
    let refRecs = []
    if (!parsed) {
      err(
        'E_INVALID_SOURCE_REF',
        '条目 ' + label + ' 的 source.ref「' + e.source.ref +
        '」格式不对，应为 seq-<数字> 或 turn-<数字>',
        { entryId: e.id }
      )
    } else {
      refRecs = resolveRef(index, parsed)
      if (refRecs.length === 0) {
        const hint = parsed.type === 'turn' && !index.hasTurnInfo
          ? '（该数据源没有 turn 信息，请改用 seq-<编号> 引用）'
          : ''
        err(
          'E_SOURCE_UNRESOLVED',
          '条目 ' + label + ' 的 source.ref「' + e.source.ref + '」解析不到任何事件' + hint,
          { entryId: e.id, ref: e.source.ref }
        )
      } else {
        rec.source.ok = true
      }
    }

    // ---- 断言 ①：statement 必须是原文子串 ----
    if (e.statement.length > 0 && refRecs.length > 0) {
      const exactInRef = refRecs.find((r) => r.text.includes(e.statement))
      if (exactInRef) {
        rec.statement = { ok: true, exact: true, ref: exactInRef.ref, kind: exactInRef.kind }
      } else {
        const anywhere = findAllExact(index, e.statement)
        if (anywhere.length > 0) {
          const refs = anywhere.map((h) => h.rec.ref)
          const message =
            '条目 ' + label + ' 的 statement 确实是原文，但不在 source.ref「' + e.source.ref +
            '」指向的事件里（实际出现在 ' + refs.join('、') + '）'
          if (opts.allowAttributionMismatch) {
            warn('W_ATTRIBUTION_MISMATCH', message, { entryId: e.id, detail: { foundIn: refs } })
          } else {
            err('E_SOURCE_MISMATCH', message, {
              entryId: e.id,
              ref: e.source.ref,
              detail: { foundIn: refs },
            })
          }
          // 原文确实存在 ⇒ 断言①成立，问题只在出处
          rec.statement = { ok: true, exact: true, ref: refs[0], mismatch: true }
        } else {
          // 仅空白不同的兜底（不放行改字）
          const needle = stripWhitespace(e.statement)
          const wsInRef = findWhitespaceMatch(refRecs, needle)
          const wsAnywhere = wsInRef ? null : findWhitespaceMatch(index.records, needle)
          if (wsInRef || wsAnywhere) {
            const hit = wsInRef || wsAnywhere
            warn(
              'W_WHITESPACE_ONLY',
              '条目 ' + label + ' 与原文只差空白（换行/空格），文字本身逐字一致',
              { entryId: e.id, ref: hit.ref }
            )
            rec.statement = { ok: true, exact: false, ref: hit.ref, whitespaceOnly: true }
          } else {
            err(
              'E_STATEMENT_NOT_FOUND',
              '条目 ' + label + ' 的 statement 在原始事件流里找不到原文（AI 改写过、或凭空生成）：' +
              JSON.stringify(e.statement.slice(0, 80)),
              { entryId: e.id }
            )
          }
        }
      }
    }

    rec.ok = errors.length === startedAt
    perEntry.push(rec)
  }

  // ---- 只追加铁律：supersedes 的自洽 ----
  const byId = new Map()
  for (const e of list) if (e.id) byId.set(e.id, e)

  for (const e of list) {
    for (const target of e.supersedes) {
      if (target === e.id) {
        err('E_SELF_SUPERSEDE', '条目 ' + (e.id || '?') + ' 的 supersedes 指向自己', { entryId: e.id })
        continue
      }
      const t = byId.get(target)
      if (!t) {
        warn(
          'W_DANGLING_SUPERSEDES',
          '条目 ' + e.id + ' 声称顶替 ' + target + '，但本批里没有这条（可能来自更早的交接包）',
          { entryId: e.id, detail: { target } }
        )
        continue
      }
      if (t.status !== 'superseded') {
        err(
          'E_SUPERSEDE_TARGET_NOT_SUPERSEDED',
          '条目 ' + e.id + ' 声称顶替 ' + target + '，但 ' + target + ' 的 status 是「' +
          t.status + '」。只追加铁律：被顶替的旧条目必须保留并把 status 改成 superseded',
          { entryId: e.id, detail: { target } }
        )
      }
    }
  }

  for (const e of list) {
    if (e.status !== 'superseded') continue
    const hasSuccessor = list.some((x) => x.supersedes.includes(e.id))
    if (!hasSuccessor) {
      warn(
        'W_SUPERSEDED_WITHOUT_SUCCESSOR',
        '条目 ' + e.id + ' 标成 superseded，但本批里没有任何条目 supersedes 它',
        { entryId: e.id }
      )
    }
  }

  // ---- 机械可知的目标覆盖（抓"丢一条"） ----
  const norm = index.norm
  if (norm && Array.isArray(norm.goals) && norm.goals.length > 0) {
    // 同一个 objective 可能出现在多条 goal/change 事件里，按文本分组
    const groups = new Map()
    for (const g of norm.goals) {
      if (typeof g.objective !== 'string' || g.objective.length === 0) continue
      let arr = groups.get(g.objective)
      if (!arr) {
        arr = []
        groups.set(g.objective, arr)
      }
      if (typeof g.seq === 'number') arr.push(makeSeqRef(g.seq))
    }
    for (const group of groups) {
      const objective = group[0]
      const refs = group[1]
      const covered = list.some(
        (e) => e.kind === 'goal' && refs.includes(e.source && e.source.ref)
      )
      if (!covered) {
        const message =
          '目标「' + objective.slice(0, 40) + '」（' + refs.join('、') +
          '）没有被任何 kind=goal 的条目引用，可能被漏掉了'
        if (opts.requireGoalCoverage) {
          err('E_GOAL_UNCOVERED', message, { detail: { refs } })
        } else {
          warn('W_GOAL_UNCOVERED', message, { detail: { refs } })
        }
      }
    }
  }

  return finish(list)
}

// ---------------------------------------------------------------------------
// 六、跨跳三条断言（用户手动继续上一份交接包时）
// ---------------------------------------------------------------------------

/** 条目的规范化指纹（用于"变了没有"的逐字比较；不含 status 的版本用于 supersede 情形）。 */
export function entrySignature(entry, options = {}) {
  const withStatus = options.withStatus !== false
  const e = normalizeEntry(entry)
  return JSON.stringify([
    e.id,
    e.kind,
    e.statement,
    withStatus ? e.status : '<ignored>',
    e.source.ref,
    typeof e.source.established_at === 'string' ? e.source.established_at : '',
    e.rationale ?? '',
    e.supersedes.slice().sort(),
    e.blocking === true ? 'true' : (e.blocking === false ? 'false' : String(e.blocking)),
  ])
}

/**
 * 跨跳检查：把上一份交接包的条目与本份对比（抄 handoverai 的三条断言）。
 *
 * 只在"用户手动继续上一份交接包"时才有 previous；从原始文件重新生成时不需要。
 *
 * @param {Array} previous 上一份交接包的全部条目
 * @param {Array} current 本份交接包的全部条目
 * @returns {{ok:boolean, errors:Array, warnings:Array, stats:object}}
 */
export function checkStatusIntegrity(previous, current) {
  const errors = []
  const warnings = []
  const err = (code, message, extra = {}) => errors.push({ code, message, ...extra })
  const warn = (code, message, extra = {}) => warnings.push({ code, message, ...extra })

  const prevList = Array.isArray(previous) ? previous.map(normalizeEntry) : []
  const currList = Array.isArray(current) ? current.map(normalizeEntry) : []
  const prevById = new Map(prevList.filter((e) => e.id).map((e) => [e.id, e]))
  const currById = new Map(currList.filter((e) => e.id).map((e) => [e.id, e]))

  const successorOf = new Map()
  for (const e of currList) {
    for (const t of e.supersedes) {
      let arr = successorOf.get(t)
      if (!arr) {
        arr = []
        successorOf.set(t, arr)
      }
      arr.push(e.id)
    }
  }

  for (const old of prevList) {
    const now = currById.get(old.id)

    // 断言 1：消失了
    if (!now) {
      err('E_ENTRY_DISAPPEARED', '约束 ' + old.id + ' 消失了（本份交接包里找不到这条）', {
        entryId: old.id,
      })
      continue
    }

    const isSuperseded = successorOf.has(old.id)

    if (isSuperseded) {
      // 断言 2：被 supersede 时不许改 statement/kind
      if (now.statement !== old.statement || now.kind !== old.kind) {
        err(
          'E_ENTRY_REWRITTEN_IN_PLACE',
          '约束 ' + old.id + ' 被原地改写：statement 或 kind 变了。' +
          '只追加铁律要求「新建一条带 supersedes 的条目」，旧条目除 status 外必须逐字保留',
          { entryId: old.id }
        )
        continue
      }
      if (entrySignature(old, { withStatus: false }) !== entrySignature(now, { withStatus: false })) {
        warn(
          'W_SUPERSEDED_METADATA_CHANGED',
          '约束 ' + old.id + ' 已被顶替，但它的 rationale/source/blocking 也变了',
          { entryId: old.id }
        )
      }
      if (now.status !== 'superseded') {
        warn(
          'W_SUPERSEDED_STATUS_NOT_SET',
          '约束 ' + old.id + ' 已被 ' + successorOf.get(old.id).join('、') +
          ' 顶替，但它的 status 还是「' + now.status + '」',
          { entryId: old.id }
        )
      }
    } else if (now.status === 'superseded') {
      // 自己不 supersede 自己：旧条目被标成 superseded，却没有任何新条目顶替它
      err(
        'E_SUPERSEDED_WITHOUT_SUCCESSOR',
        '约束 ' + old.id + ' 的 status 从「' + old.status + '」变成了 superseded，但没有任何条目顶替它 —— ' +
        '这等于悄悄删掉一条约束',
        { entryId: old.id }
      )
    } else if (entrySignature(old, { withStatus: true }) !== entrySignature(now, { withStatus: true })) {
      // 断言 3：未被 supersede 的条目不许变
      err('E_ENTRY_CHANGED_WITHOUT_SUPERSEDE', '约束 ' + old.id + ' 未经修订就变了（没有任何条目 supersedes 它）', {
        entryId: old.id,
      })
    }
  }

  for (const e of currList) {
    for (const t of e.supersedes) {
      if (!prevById.has(t) && !currById.has(t)) {
        warn(
          'W_DANGLING_SUPERSEDES',
          '条目 ' + e.id + ' 声称顶替 ' + t + '，但上一份和本份里都没有这条',
          { entryId: e.id, detail: { target: t } }
        )
      }
    }
  }

  // 新增的条目是允许的（只追加），但要留下计数，便于 UI 说明"本次新增 N 条"
  const added = currList.filter((e) => !prevById.has(e.id)).map((e) => e.id)

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { previousCount: prevList.length, currentCount: currList.length, added },
  }
}

// ---------------------------------------------------------------------------
// 七、组合入口 + 报错
// ---------------------------------------------------------------------------

/**
 * 一次跑完"本次生成校验 + 可选跨跳三断言"。
 *
 * @param {{entries:Array, source:any, previousEntries?:Array, previous?:Array, options?:object}} input
 *   previousEntries / previous 二选一（都表示"上一份交接包的条目"）
 */
export function validateHandover(input) {
  const args = input ?? {}
  const report = validateEntries(args.entries, args.source, args.options ?? {})
  const previous = args.previousEntries ?? args.previous ?? null

  if (Array.isArray(previous) && previous.length > 0) {
    const cross = checkStatusIntegrity(previous, args.entries)
    report.errors.push(...cross.errors)
    report.warnings.push(...cross.warnings)
    report.crossChecked = true
    report.crossStats = cross.stats
    report.ok = report.errors.length === 0
  } else {
    report.crossChecked = false
  }
  return report
}

/**
 * 把校验报告转成人类可读的一段话（进度条 / 错误横幅用）。
 * 永不抛异常 —— 它自己就是报错路径。
 */
export function summarizeReport(report) {
  if (!report) return '校验未执行（没有报告）'
  const e = Array.isArray(report.errors) ? report.errors.length : 0
  const w = Array.isArray(report.warnings) ? report.warnings.length : 0
  const head = report.ok
    ? '校验通过：' + (report.entryCount ?? 0) + ' 条条目，' + w + ' 个警告'
    : '校验未通过（不生成交接包）：' + e + ' 个错误、' + w + ' 个警告'
  const lines = [head]
  for (const x of (report.errors ?? []).slice(0, 12)) {
    lines.push('  ✗ [' + x.code + '] ' + x.message)
  }
  if (e > 12) lines.push('  …还有 ' + (e - 12) + ' 个错误')
  for (const x of (report.warnings ?? []).slice(0, 6)) {
    lines.push('  ! [' + x.code + '] ' + x.message)
  }
  if (w > 6) lines.push('  …还有 ' + (w - 6) + ' 个警告')
  const out = lines.join('\n')
  return out.length > 4000 ? out.slice(0, 4000) + '…' : out
}

/**
 * 校验通过就返回报告，不通过就抛 HandoffValidationError。
 * **调用方拿到异常时不得渲染、不得发送任何交接包内容。**
 */
export function assertValid(report) {
  if (!report || report.ok !== true) throw new HandoffValidationError(report)
  return report
}

/** validateHandover + assertValid 的合体。 */
export function assertValidHandover(input) {
  return assertValid(validateHandover(input))
}
