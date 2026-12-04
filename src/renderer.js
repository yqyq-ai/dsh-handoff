/**
 * 渲染器 —— 把「已校验的条目 + 原料包 + AI 叙述」渲染成固定顺序的交接包 Markdown
 *
 * ## 定位：纯规则，一个字都不创造
 *
 * 本模块**只排版，不判断、不概括、不补内容**。三个来源分得很清：
 *
 *   - 条目（ExactEntry）：逐字搬运，statement 原样输出，**绝不改写**；
 *   - 原料包（extractMaterials 的输出）：内部的客观事实（工作目录 / 时间 / 轮次 /
 *     涉及文件 / 任务清单 / 压缩情况）；
 *   - AI 叙述（ai.learnings / ai.deadEnds / ai.landmines / ai.pointers /
 *     ai.commands / ai.nextSteps / ai.openQuestions）：AI 精修里唯一"可以组织语言"的部分，
 *     因为它不是约束，不属于 BINDING RECORD。
 *
 * ## 顺序固定，不可因内容多少调换（任务说明书 §6.1 第 2 条）
 *
 *   # 交接包：<旧会话标题>
 *   ## TASK
 *   ## BINDING RECORD（逐字；以下每一条都是对你行为的约束，不是背景信息）
 *       ### goal  ### prohibition  ### constraint  ### decision  ### rejected_option
 *       ### tool_schema  ### permission（扩展位，见下）
 *   ## STATE OF PLAY（客观事实，非推断）
 *   ## LEARNINGS & LANDMINES
 *   ## POINTERS
 *   ## NEXT STEPS（以下只是建议，你可以改）
 *   ## OPEN QUESTIONS（未决；不要当成已定）
 *   ---
 *   以下是我对新会话的要求：
 *   <用户追加要求>
 *
 * **每一节永远存在**，没有内容就写「（无）」——这样"内容多少"永远不可能改变结构，
 * 也和"不许静默丢内容"的铁律一致：读者能区分"确实没有"和"被省掉了"。
 *
 * ## 三条强制规则（抄 handoverai §9.5）
 *
 *   1. BINDING RECORD 在最前面、逐字、以约束语气呈现；
 *   2. 顺序固定（本模块用 assertSectionOrder 在渲染完成后自检，乱序立刻抛错）；
 *   3. blocking:true 的条目渲染成「!」开头，其余「-」开头。
 *
 * ## 校验门（重要）
 *
 * 渲染器**不接受未经校验的条目**：调用方必须给 report（已校验的报告）或 source
 * （原文数据源，渲染器内部跑 assertValidHandover）。两者都没有 → 直接抛 RenderError。
 * 理由：一旦允许"先渲染再说"，「任何一条不过就不生成交接包」的承诺就会在某个调用点漏掉。
 *
 * ## kind → 小节归属
 *
 *   goal / prohibition / constraint / decision / rejected_option —— 任务说明书 §6 点名的五节；
 *   tool_schema / permission —— 同属约束性质（工具约束、权限），排在五节之后固定位置；
 *   open_issue —— 不属于"约束"，渲染到 OPEN QUESTIONS（它本身是"未决"，不能当已定）。
 *
 * ## 用法
 *
 *   const { markdown } = renderHandover({
 *     entries,            // ExactEntry[]
 *     source: norm,       // normalizeSession() 的输出（或原始事件数组 / 已建索引）
 *     materials,          // extractMaterials(norm) 的输出（必填，STATE OF PLAY 要用）
 *     ai: { learnings, deadEnds, landmines, pointers, commands, nextSteps, openQuestions },
 *     userRequest: '...', // 用户在新会话输入框里写的要求，原样贴在最后
 *     title: '...',       // 省略时从 norm.session.title 取
 *   })
 */

import {
  buildEventIndex,
  assertValid,
  assertValidHandover,
  normalizeEntry,
} from './entry-rules.js'

// ---------------------------------------------------------------------------
// 一、固定结构（顺序即契约）
// ---------------------------------------------------------------------------

/** 全文分节顺序（含标题与结尾的用户追加要求）。 */
export const SECTION_KEYS = Object.freeze([
  'title',
  'task',
  'binding',
  'stateOfPlay',
  'learnings',
  'pointers',
  'nextSteps',
  'openQuestions',
  'userRequest',
])

/** 六个二级标题的原文（逐字，含全角括号）。 */
export const H2_HEADINGS = Object.freeze({
  task: '## TASK',
  binding: '## BINDING RECORD（逐字；以下每一条都是对你行为的约束，不是背景信息）',
  stateOfPlay: '## STATE OF PLAY（客观事实，非推断）',
  learnings: '## LEARNINGS & LANDMINES',
  pointers: '## POINTERS',
  nextSteps: '## NEXT STEPS（以下只是建议，你可以改）',
  openQuestions: '## OPEN QUESTIONS（未决；不要当成已定）',
})

/** 二级标题的固定顺序（= SECTION_KEYS 去掉 title / userRequest）。 */
export const H2_ORDER = Object.freeze([
  H2_HEADINGS.task,
  H2_HEADINGS.binding,
  H2_HEADINGS.stateOfPlay,
  H2_HEADINGS.learnings,
  H2_HEADINGS.pointers,
  H2_HEADINGS.nextSteps,
  H2_HEADINGS.openQuestions,
])

/** BINDING RECORD 内部小节的固定顺序（前五节 = 任务说明书 §6 点名；后两节为扩展位）。 */
export const BINDING_SUBSECTIONS = Object.freeze([
  'goal',
  'prohibition',
  'constraint',
  'decision',
  'rejected_option',
  'tool_schema',
  'permission',
])

/** 空内容占位（每一节都必须有内容，用这个表示"确实没有"）。 */
export const EMPTY_PLACEHOLDER = '（无）'

/** 用户追加要求段的开头（逐字，抄 任务说明书 §6）。 */
export const USER_REQUEST_LEAD = '以下是我对新会话的要求：'

/** 渲染器自身的错误（编程/调用错误，不是内容错误）。 */
export class RenderError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RenderError'
    this.code = 'RENDER_ERROR'
  }
}

// ---------------------------------------------------------------------------
// 二、小工具（全部纯函数）
// ---------------------------------------------------------------------------

/** 本地时间 → "YYYY-MM-DD HH:mm"；无法解析返回 null。 */
export function formatLocalTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const p = (n) => String(n).padStart(2, '0')
  return (
    d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  )
}

/** 会话时间区间：同一天就只写一次日期（抄 任务说明书 §6 的 "2026-11-08 01:23 ~ 03:45"）。 */
export function formatTimeRange(start, end) {
  const a = formatLocalTime(start)
  const b = formatLocalTime(end)
  if (!a && !b) return null
  if (!b) return a
  if (!a) return b
  const sameDay = a.slice(0, 10) === b.slice(0, 10)
  return sameDay ? a + ' ~ ' + b.slice(11) : a + ' ~ ' + b
}

/** 只收字符串数组；非字符串项丢掉（渲染器不许把对象 stringify 成内容）。 */
export function asStringList(value, warnings, label) {
  if (value === undefined || value === null) return []
  const arr = Array.isArray(value) ? value : [value]
  const out = []
  for (const item of arr) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) out.push(item)
    } else if (item && typeof item === 'object') {
      // AI 偶尔会把 {text:'...'} 这种结构回来，取 text 字段，别整条丢掉
      if (typeof item.text === 'string' && item.text.trim().length > 0) out.push(item.text)
      else if (warnings) warnings.push({ code: 'W_AI_ITEM_DROPPED', message: label + ' 里有一个不是字符串的项，已丢弃' })
    } else if (warnings) {
      warnings.push({ code: 'W_AI_ITEM_DROPPED', message: label + ' 里有一个空项，已丢弃' })
    }
  }
  return out
}

/** 一行一个「- 内容」。 */
function bulletLines(items, indent) {
  const pad = ' '.repeat(indent ?? 0)
  return items.map((x) => pad + '- ' + x)
}

/** 逐字原样落一行（不 trim、不改空白——statement 必须逐字）。 */
function verbatimLine(prefix, text) {
  return prefix + String(text)
}

/**
 * 多行原文 → 多行输出：**首行接在前缀后，续行缩进**。
 *
 * 为什么要缩进续行：真实会话里的用户原话经常自带换行，甚至自带 Markdown 标题
 * （"## 验收" 这种）。若续行顶格输出，它会被当成交接包自己的分节标题，
 * 结构断言就会误判 → 一个完全合法的交接包被拦下。缩进后：
 *   - 非空白字符一个不改（词句仍是原文，逐字承诺不受影响）；
 *   - 续行永远不在第 0 列，不可能冒充标题；
 *   - Markdown 的列表续行本来就靠缩进归属，视觉上也更对。
 */
function blockLines(prefix, text, continuationIndent) {
  const parts = String(text).replace(/\r\n/g, '\n').split('\n')
  const out = [prefix + parts[0]]
  for (let i = 1; i < parts.length; i++) {
    out.push(parts[i].length === 0 ? '' : continuationIndent + parts[i])
  }
  return out
}

/** 取规范化会话（拿标题 / 最后几条回复用）；拿不到返回 null。 */
function normalizedFromSource(source) {
  try {
    const idx = buildEventIndex(source)
    return idx && idx.norm ? idx.norm : null
  } catch {
    return null
  }
}

/** 摘录文本尾部（用于"最后几条回复的结尾"，明确标注为自动摘录）。 */
function tailExcerpt(text, maxChars) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return '…' + flat.slice(flat.length - maxChars)
}


// ---------------------------------------------------------------------------
// 三、分节构造（每节都返回自己的全部行，含标题行）
// ---------------------------------------------------------------------------

/** 按 kind 分组（保持输入顺序，稳定可复现）。 */
function groupByKind(entries) {
  const map = new Map()
  for (const e of entries) {
    let arr = map.get(e.kind)
    if (!arr) {
      arr = []
      map.set(e.kind, arr)
    }
    arr.push(e)
  }
  return map
}

/** 顶替者索引：被顶替的条目 id → 顶替它的条目 id 列表。 */
function buildSuccessors(entries) {
  const map = new Map()
  for (const e of entries) {
    for (const t of e.supersedes ?? []) {
      let arr = map.get(t)
      if (!arr) {
        arr = []
        map.set(t, arr)
      }
      arr.push(e.id)
    }
  }
  return map
}

/** 状态标签：superseded 要写清"由谁顶替"，否则新会话会以为它还生效。 */
function statusLabel(entry, successors) {
  if (entry.status === 'superseded') {
    const by = successors.get(entry.id)
    return by && by.length > 0 ? 'superseded ⇢ 由 ' + by.join('、') + ' 顶替' : 'superseded'
  }
  return entry.status
}

/** 单条条目 → 行（逐字 statement + 原因 + 出处；blocking 用 ! 开头）。 */
function entryLines(entry, successors) {
  const marker = entry.blocking === true ? '!' : '-'
  const lines = blockLines(
    marker + ' [' + entry.id + '] (' + statusLabel(entry, successors) + ') ',
    entry.statement,
    '      ' // 6 格：与下面 4 格的 rationale/source 元信息错开，一眼能分清
  )
  if (typeof entry.rationale === 'string' && entry.rationale.length > 0) {
    // 死路的"为什么"是最高价值内容，加星标（抄 任务说明书 §6 的写法）
    const star = entry.kind === 'rejected_option' ? '⭐ ' : ''
    lines.push(...blockLines('    rationale: ' + star, entry.rationale, '        '))
  }
  lines.push('    source: ' + entry.source.ref)
  return lines
}

function buildTitle(ctx) {
  return { key: 'title', lines: ['# 交接包：' + ctx.title] }
}

function buildTask(ctx) {
  const ai = ctx.ai
  // 目标原文优先取 goal 条目（它已经过原文校验）；没有再退回机械可得的目标
  const goalEntry = ctx.entries.find((e) => e.kind === 'goal' && e.status !== 'superseded')
  let goal = goalEntry ? goalEntry.statement : ''
  if (goal.length === 0 && ctx.norm && Array.isArray(ctx.norm.goals)) {
    const objectives = ctx.norm.goals
      .map((g) => g.objective)
      .filter((x) => typeof x === 'string' && x.trim().length > 0)
    if (objectives.length > 0) goal = objectives[objectives.length - 1]
  }
  if (goal.length === 0) goal = '（本次会话没有记录到明确目标）'

  const targetForm = pickText(ai.targetForm, ctx.input.targetForm) ?? '（未记录）'
  const scoringRule = pickText(ai.scoringRule, ctx.input.scoringRule) ?? '（未记录）'

  return {
    key: 'task',
    lines: [
      H2_HEADINGS.task,
      ...blockLines('goal: ', goal, '      '),
      'target_form: ' + targetForm,
      'scoring_rule: ' + scoringRule,
    ],
  }
}

function pickText(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c
  }
  return null
}

function buildBinding(ctx) {
  const lines = [H2_HEADINGS.binding, '']
  for (const kind of BINDING_SUBSECTIONS) {
    lines.push('### ' + kind)
    const group = ctx.byKind.get(kind) ?? []
    if (group.length === 0) {
      lines.push(EMPTY_PLACEHOLDER)
    } else {
      for (const e of group) lines.push(...entryLines(e, ctx.successors))
    }
    lines.push('')
  }
  return { key: 'binding', lines }
}

function buildStateOfPlay(ctx) {
  const mats = ctx.materials
  const env = mats.environment ?? {}
  const maxFiles = ctx.options.maxFiles
  const tr = (env.timeRange && typeof env.timeRange === 'object') ? env.timeRange : (mats.timeRange ?? {})
  const lines = [H2_HEADINGS.stateOfPlay, '']

  lines.push('- 工作目录：' + (pickText(env.cwd) ? '`' + env.cwd + '`' : '（未记录）'))
  lines.push('- 会话时间：' + (formatTimeRange(tr.start, tr.end) ?? '（无时间信息）'))

  const turnCount = typeof env.turnCount === 'number' ? env.turnCount : null
  lines.push('- 轮次：' + (turnCount === null ? '（未记录）' : turnCount + ' 轮'))

  const totalEvents = mats.stats && typeof mats.stats.totalEvents === 'number' ? mats.stats.totalEvents : null
  lines.push('- 事件：' + (totalEvents === null ? '（未记录）' : totalEvents + ' 条'))

  const files = Array.isArray(mats.touchedFiles) ? mats.touchedFiles.slice(0, maxFiles) : []
  lines.push('- 涉及文件（按出现次数排序，最多 ' + maxFiles + ' 个）：' + (files.length === 0 ? EMPTY_PLACEHOLDER : ''))
  for (const f of files) {
    const p = f && typeof f.path === 'string' ? f.path : ''
    const n = f && typeof f.count === 'number' ? f.count : 0
    lines.push('  - ' + (p.length > 0 ? '`' + p + '`' : '（空路径）') + '（' + n + ' 次）')
  }

  const dl = Array.isArray(mats.deliverables) ? mats.deliverables : []
  const dlFiles = []
  for (const d of dl) {
    for (const f of (d && Array.isArray(d.files) ? d.files : [])) {
      if (f && typeof f.path === 'string' && f.path.length > 0) dlFiles.push(f)
    }
  }
  lines.push('- 已产出的文件（deliverables）：' + (dlFiles.length === 0 ? EMPTY_PLACEHOLDER : ''))
  for (const f of dlFiles) {
    const desc = typeof f.description === 'string' && f.description.trim().length > 0 ? ' — ' + f.description : ''
    lines.push('  - ' + '`' + f.path + '`' + desc)
  }

  const cp = env.compaction ?? {}
  const replaces = typeof cp.replaceCount === 'number' ? cp.replaceCount : 0
  const summaries = typeof cp.summaryCount === 'number' ? cp.summaryCount : 0
  const errors = typeof cp.errorCount === 'number' ? cp.errorCount : 0
  lines.push('- 上下文压缩：发生过 ' + replaces + ' 次整段替换 / ' + summaries + ' 次摘要 / ' + errors + ' 次失败')
  if (Array.isArray(cp.errors) && cp.errors.length > 0) {
    for (const err of cp.errors) lines.push('  - 压缩失败：' + String(err))
  }

  const todos = mats.todos
  if (todos && Array.isArray(todos.items) && todos.items.length > 0) {
    const done = todos.items.filter((t) => t && t.status === 'completed')
    const undone = todos.items.filter((t) => t && t.status !== 'completed')
    lines.push('- **已完成**（来自任务清单）：' + (done.length === 0 ? EMPTY_PLACEHOLDER : ''))
    for (const t of done) lines.push('  - ✅ ' + String(t.content))
    lines.push('- **未完成**（来自任务清单）：' + (undone.length === 0 ? EMPTY_PLACEHOLDER : ''))
    for (const t of undone) lines.push('  - ⬜ ' + String(t.content) + '（' + String(t.status) + '）')
  } else {
    // 任务说明书 §6：没有任务清单时如实写，并摘录最后几条回复的结尾
    lines.push('- 任务清单：无任务清单记录')
    const tails = lastReplyTails(ctx, ctx.options.maxTailReplies, ctx.options.tailChars)
    lines.push('- 最后几条回复的结尾（自动摘录，未经判断）：' + (tails.length === 0 ? EMPTY_PLACEHOLDER : ''))
    for (const t of tails) lines.push('  - 「' + t + '」')
  }

  return { key: 'stateOfPlay', lines }
}

/** 最后几条 AI 回复的结尾（只用于"没有任务清单"的兜底摘录）。 */
function lastReplyTails(ctx, max, chars) {
  const norm = ctx.norm
  if (!norm || !Array.isArray(norm.assistantSteps)) return []
  const texts = norm.assistantSteps
    .map((s) => (typeof s.text === 'string' ? s.text : ''))
    .filter((t) => t.trim().length > 0)
  const picked = texts.slice(-max)
  const out = []
  for (const t of picked) {
    const ex = tailExcerpt(t, chars)
    if (ex.length > 0) out.push(ex)
  }
  return out
}

function buildLearnings(ctx) {
  const ai = ctx.ai
  const learnings = asStringList(ai.learnings, ctx.warnings, 'ai.learnings')
  let deadEnds = asStringList(ai.deadEnds, ctx.warnings, 'ai.deadEnds')
  if (deadEnds.length === 0) {
    // AI 没给就退回条目：死路的原文与原因已在 BINDING RECORD 里逐字渲染，这里给速查版
    deadEnds = (ctx.byKind.get('rejected_option') ?? []).map((e) => {
      const why = typeof e.rationale === 'string' && e.rationale.length > 0 ? '原因：' + e.rationale : '原因：（未写）'
      return '[' + e.id + '] ' + e.statement + ' — ' + why
    })
  }
  const landmines = asStringList(ai.landmines, ctx.warnings, 'ai.landmines')

  const lines = [H2_HEADINGS.learnings]
  pushGroup(lines, '非显然的发现', learnings)
  pushGroup(lines, '已排除的死路及原因', deadEnds)
  pushGroup(lines, '别碰的区域', landmines)
  return { key: 'learnings', lines }
}

function pushGroup(lines, label, items) {
  lines.push('- ' + label + '：' + (items.length === 0 ? EMPTY_PLACEHOLDER : ''))
  for (const it of items) lines.push(...blockLines('  - ', it, '    '))
}

function buildPointers(ctx) {
  const ai = ctx.ai
  const pointers = asStringList(ai.pointers, ctx.warnings, 'ai.pointers')
  const commands = asStringList(ai.commands, ctx.warnings, 'ai.commands')
  const lines = [H2_HEADINGS.pointers]
  pushGroup(lines, '关键锚点', pointers)
  pushGroup(lines, '可复现命令', commands)
  return { key: 'pointers', lines }
}

function buildNextSteps(ctx) {
  const steps = asStringList(ctx.ai.nextSteps, ctx.warnings, 'ai.nextSteps')
  const lines = [H2_HEADINGS.nextSteps]
  if (steps.length === 0) {
    lines.push(EMPTY_PLACEHOLDER)
  } else {
    for (let i = 0; i < steps.length; i++) lines.push(...blockLines((i + 1) + '. ', steps[i], '   '))
  }
  return { key: 'nextSteps', lines }
}

function buildOpenQuestions(ctx) {
  const lines = [H2_HEADINGS.openQuestions]
  const issues = ctx.byKind.get('open_issue') ?? []
  let any = false
  for (const e of issues) {
    any = true
    lines.push(...blockLines('- [' + e.id + '] (' + statusLabel(e, ctx.successors) + ') ', e.statement, '      '))
    if (typeof e.rationale === 'string' && e.rationale.length > 0) {
      lines.push(...blockLines('    current_tendency: ', e.rationale, '        '))
    }
    lines.push('    source: ' + e.source.ref)
  }
  const extra = ctx.ai.openQuestions
  if (Array.isArray(extra)) {
    for (const q of extra) {
      if (typeof q === 'string') {
        if (q.trim().length > 0) {
          any = true
          lines.push(...blockLines('- ', q, '  '))
        }
      } else if (q && typeof q === 'object') {
        const question = typeof q.question === 'string' ? q.question : (typeof q.text === 'string' ? q.text : '')
        const leaning = typeof q.leaning === 'string' ? q.leaning : (typeof q.currentTendency === 'string' ? q.currentTendency : '')
        if (question.trim().length > 0) {
          any = true
          lines.push('- 问题：' + question + (leaning.trim().length > 0 ? ' ｜ 当前倾向：' + leaning : ''))
        }
      }
    }
  }
  if (!any) lines.push(EMPTY_PLACEHOLDER)
  return { key: 'openQuestions', lines }
}

function buildUserRequest(ctx) {
  const lines = ['---', USER_REQUEST_LEAD]
  const text = ctx.userRequest
  if (typeof text === 'string' && text.trim().length > 0) {
    // 原样贴，逐字不改（用户的话一个字都不动）
    for (const l of text.replace(/\r\n/g, '\n').split('\n')) lines.push(l)
  } else {
    lines.push('（用户本次没有写追加要求）')
  }
  return { key: 'userRequest', lines }
}


// ---------------------------------------------------------------------------
// 四、拼装与入口
// ---------------------------------------------------------------------------

/** 把各节拼成最终 Markdown（节与节之间空一行，末尾补一个换行）。 */
function assemble(sections) {
  const out = []
  for (const s of sections) {
    const lines = s.lines.slice()
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (out.length > 0) out.push('')
    out.push(...lines)
  }
  return out.join('\n') + '\n'
}

/** 渲染选项默认值。 */
const DEFAULT_OPTIONS = Object.freeze({
  maxFiles: 80,       // 涉及文件最多列几个（原料包本身已截到 80）
  maxTailReplies: 3,  // 没有任务清单时，摘录最后几条回复
  tailChars: 240,     // 每条摘录最多多少字符
})

/**
 * 渲染交接包。
 *
 * **必须先校验**：给 report 或 source，二者都没有直接抛 RenderError。
 *
 * @param {{
 *   entries: Array,
 *   source?: any,                 // 传给校验器的原文数据源
 *   previousEntries?: Array,      // 跨跳检查（用户手动继续上一份交接包时）
 *   report?: object,              // 已校验过的报告（与 source 二选一）
 *   materials: object,            // extractMaterials() 的输出（必填）
 *   ai?: object,                  // AI 精修的叙述部分
 *   title?: string,               // 省略时取 norm.session.title
 *   userRequest?: string,         // 用户追加要求（逐字贴在最后）
 *   targetForm?: string,
 *   scoringRule?: string,
 *   options?: object,
 * }} input
 * @returns {{markdown:string, sections:Array<{key:string}>, warnings:Array, report:object|null}}
 * @throws {RenderError} 缺少必要输入 / 结构自检失败
 * @throws {import('./entry-rules.js').HandoffValidationError} 条目未通过校验
 */
export function renderHandover(input) {
  const args = input ?? {}
  const warnings = []

  // ---- 校验门：不许渲染未经校验的条目 ----
  let report = args.report ?? null
  if (!report) {
    if (args.source === undefined || args.source === null) {
      throw new RenderError(
        '渲染前必须先校验：请提供 report（已校验的报告）或 source（原文数据源），' +
        '否则「任何一条不过就不生成交接包」的承诺会在调用点漏掉'
      )
    }
    report = assertValidHandover({
      entries: args.entries,
      source: args.source,
      previousEntries: args.previousEntries,
      options: args.validationOptions,
    })
  } else {
    assertValid(report)
  }

  if (!Array.isArray(args.entries)) throw new RenderError('entries 必须是数组')
  if (!args.materials || typeof args.materials !== 'object') {
    throw new RenderError('缺少 materials（extractMaterials 的输出）：STATE OF PLAY 需要环境/任务清单/涉及文件')
  }

  const entries = args.entries.map(normalizeEntry)
  const norm = normalizedFromSource(args.source)
  const ai = args.ai && typeof args.ai === 'object' ? args.ai : {}
  const options = { ...DEFAULT_OPTIONS, ...(args.options ?? {}) }

  const ctx = {
    entries,
    byKind: groupByKind(entries),
    successors: buildSuccessors(entries),
    materials: args.materials,
    ai,
    norm,
    title: pickText(args.title, norm && norm.session && norm.session.title) ?? '（未命名会话）',
    userRequest: args.userRequest,
    options,
    warnings,
    input: args,
  }

  const sections = [
    buildTitle(ctx),
    buildTask(ctx),
    buildBinding(ctx),
    buildStateOfPlay(ctx),
    buildLearnings(ctx),
    buildPointers(ctx),
    buildNextSteps(ctx),
    buildOpenQuestions(ctx),
    buildUserRequest(ctx),
  ]

  const markdown = assemble(sections)

  // ---- 结构自检：顺序是契约，自己写错就当场炸，不许把乱序的包发出去 ----
  const check = assertSectionOrder(markdown)
  if (!check.ok) {
    throw new RenderError(
      '渲染出的结构与固定顺序不符（渲染器自身的 bug，不许发出）：' + check.problems.join('；')
    )
  }

  return {
    markdown,
    sections: sections.map((s) => ({ key: s.key })),
    warnings,
    report,
  }
}

/** 找分隔线 ---（交接包正文与"用户追加要求"的分界；取第一个顶格的）。 */
function findSeparatorIndex(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '---') return i
  }
  return -1
}

/**
 * 把 Markdown 解析成结构清单（标题 / 二级标题 / BINDING 小节）。
 *
 * **分隔线 --- 之后是用户自由文本，不参与结构解析**：用户完全可能在要求里写
 * "## 验收标准"，那既不是交接包的节，也不该让结构断言失败。
 */
export function sectionInventory(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  const sepIndex = findSeparatorIndex(lines)
  const limit = sepIndex >= 0 ? sepIndex : lines.length
  const h1 = []
  const h2 = []
  const bindingSubsections = []
  let currentH2 = null
  for (let i = 0; i < limit; i++) {
    const line = lines[i]
    if (line.startsWith('# ')) {
      h1.push(line)
    } else if (line.startsWith('## ')) {
      h2.push(line)
      currentH2 = line
    } else if (line.startsWith('### ') && currentH2 === H2_HEADINGS.binding) {
      bindingSubsections.push(line.slice(4).trim())
    }
  }
  return { h1, h2, bindingSubsections, lines, sepIndex }
}

/**
 * 结构断言：核对 Markdown 的分节顺序是否与契约完全一致。
 *
 * 这是对**渲染出来的字符串**做检查（不是检查内部结构），所以能抓到序列化环节的错。
 *
 * @returns {{ok:boolean, problems:string[], h1:string[], h2:string[], bindingSubsections:string[]}}
 */
export function assertSectionOrder(markdown) {
  const inv = sectionInventory(markdown)
  const lines = inv.lines
  const problems = []

  // 1) 一级标题：恰好一个，且是「# 交接包：」
  if (inv.h1.length !== 1) {
    problems.push('应恰好有 1 个一级标题，实际 ' + inv.h1.length + ' 个')
  } else if (!inv.h1[0].startsWith('# 交接包：')) {
    problems.push('一级标题应以「# 交接包：」开头，实际「' + inv.h1[0] + '」')
  }

  // 2) 二级标题：数量与顺序都必须与 H2_ORDER 完全一致
  if (inv.h2.length !== H2_ORDER.length) {
    problems.push('二级标题应有 ' + H2_ORDER.length + ' 个，实际 ' + inv.h2.length + ' 个（' + inv.h2.join(' / ') + '）')
  }
  const n = Math.min(inv.h2.length, H2_ORDER.length)
  for (let i = 0; i < n; i++) {
    if (inv.h2[i] !== H2_ORDER[i]) {
      problems.push('第 ' + (i + 1) + ' 个二级标题应为「' + H2_ORDER[i] + '」，实际「' + inv.h2[i] + '」')
    }
  }

  // 3) BINDING RECORD 内部小节顺序
  const want = BINDING_SUBSECTIONS.slice()
  if (inv.bindingSubsections.join('|') !== want.join('|')) {
    problems.push('BINDING RECORD 小节应为 ' + want.join(' / ') + '，实际 ' + (inv.bindingSubsections.join(' / ') || '（无）'))
  }

  // 4) 结尾：最后一个二级节之后要有 ---，然后是用户追加段
  //    （分隔线之后是用户自由文本，其中出现的 "## xxx" 一律不参与判序）
  const sep = inv.sepIndex
  const limit = sep >= 0 ? sep : lines.length
  let lastH2 = -1
  for (let i = 0; i < limit; i++) if (lines[i].startsWith('## ')) lastH2 = i
  if (lastH2 >= 0 && (sep < 0 || sep <= lastH2)) problems.push('最后一个二级节之后缺少分隔线 ---')
  const lead = lines.findIndex((l) => l.trim() === USER_REQUEST_LEAD)
  if (lead < 0) problems.push('缺少「' + USER_REQUEST_LEAD + '」')
  else if (sep >= 0 && lead <= sep) problems.push('「' + USER_REQUEST_LEAD + '」应出现在分隔线 --- 之后')

  return {
    ok: problems.length === 0,
    problems,
    h1: inv.h1,
    h2: inv.h2,
    bindingSubsections: inv.bindingSubsections,
  }
}
