/**
 * 提取器 —— 从规范化会话里抽取「交接包原料」
 *
 * ## 定位：秘书，不是法官
 *
 * 本模块**只做搬运和初筛，不做判断**。判断交给 AI（精修阶段）。
 * 但有一类东西规则比 AI 更可靠，必须由规则来抽：
 *
 *   - **机械可得**（事件里字段白纸黑字）：goal / todo / deliverables /
 *     失败的 tool 调用 / 环境状态 / 压缩状态
 *   - **规则初筛**（方案 B）：用词表先标出「疑似约束」，给 AI 兜底，
 *     防止 AI 在几万字里漏掉不显眼的约束
 *
 * ## 为什么规则不能当法官
 *
 * 词表一定会误判：「不要紧」「不要钱」不是约束。所以初筛结果只标
 * `suspect: true`，不直接定为约束——最终判断权在 AI，且 AI 的输出还要过校验器。
 *
 * ## 输出
 *
 * 一份"原料包"，包含：
 *   - mechanical: 机械可得的硬事实（带出处 seq）
 *   - suspectConstraints: 疑似约束（词表初筛，带排除误判）
 *   - suspectProhibitions: 疑似禁令
 *   - environment: 环境状态（工作目录 / 时间 / 涉及文件）
 *   - deadEnds: 失败的工具调用（死路的原料）
 *   - rawText: 按时间顺序的完整文本流（给 AI 精修用）
 */

import { INFRA_KINDS } from './session-parser.js'

/**
 * A 级约束词（强）。命中即高度可疑为硬约束。
 * 来自旧工具实测有效的词表。
 */
const CONSTRAINT_WORDS_STRONG = [
  '不许', '不准', '禁止', '严禁', '切勿', '绝对不', '千万别', '千万不',
  '一定不要', '绝不允许', '只能', '只准', '一律', '统一', '必须', '务必',
  '一定要', '硬性要求', '不可', '不得',
]

/**
 * B 级约束词（弱）。也判疑似，但标记 `weak: true`。
 */
const CONSTRAINT_WORDS_WEAK = [
  '不要', '别', '不能', '应该', '需要', '要', '记住', '切记', '注意', '小心', '建议',
]

/**
 * 误判排除：这些词里含有约束词的子串，但不是约束。
 * 例：「不要紧」含「不要」，「不少」含「不少」但其实是数量词。
 */
const FALSE_POSITIVE_PATTERNS = [
  { pattern: /不要紧/g, why: '「不要紧」是"没关系"，不是约束' },
  { pattern: /不要钱/g, why: '「不要钱」是免费，不是约束' },
  { pattern: /不要求/g, why: '「不要求」是降低要求，不是约束' },
  { pattern: /不得不/g, why: '「不得不」是被迫，不是主动约束' },
  { pattern: /不少/g, why: '「不少」是数量词' },
  { pattern: /不错/g, why: '「不错」是评价' },
  { pattern: /问题是/g, why: '「问题是」是提问' },
  { pattern: /只能说我/g, why: '「只能说我」是口语' },
  { pattern: /别忘/g, why: '「别忘」是提醒，语境相关，降级处理' },
]

/** 一句话里同槽位词出现这么多次 → 判为"词表句"，整句跳过。 */
const WORDLIST_SENTENCE_THRESHOLD = 4

/**
 * 把长文本切成句子（保留中文标点切分），并记录每句在原文本里的偏移。
 * 不用正则回溯，用简单遍历，避免在超长文本上卡死。
 */
export function splitSentences(text) {
  const out = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '。' || ch === '！' || ch === '？' || ch === '\n' || ch === '；' || ch === '!' || ch === '?' || ch === ';') {
      const seg = text.slice(start, i + 1).trim()
      if (seg.length > 0) out.push({ text: seg, start, end: i + 1 })
      start = i + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail.length > 0) out.push({ text: tail, start, end: text.length })
  return out
}

/**
 * 判断一句话里某组词出现了几次。
 */
function countOccurrences(sentence, words) {
  let n = 0
  for (const w of words) {
    let idx = 0
    while (true) {
      const found = sentence.indexOf(w, idx)
      if (found === -1) break
      n += 1
      idx = found + w.length
    }
  }
  return n
}

/**
 * 规则初筛：从一段文本里找出疑似约束/禁令的句子。
 *
 * @param {string} text
 * @param {{ source: { seq:number, turn:number|null, kind:string } }} meta 出处
 * @returns {Array<{ text:string, source:object, level:'strong'|'weak', hits:string[], excluded:string|null }>}
 */
export function screenConstraints(text, meta) {
  const out = []
  if (typeof text !== 'string' || text.length === 0) return out

  for (const sent of splitSentences(text)) {
    const s = sent.text

    const strongHits = CONSTRAINT_WORDS_STRONG.filter((w) => s.includes(w))
    const weakHits = CONSTRAINT_WORDS_WEAK.filter((w) => s.includes(w))
    if (strongHits.length === 0 && weakHits.length === 0) continue

    // 排除误判：如果命中的词全部落在误判模式里，跳过
    let excluded = null
    let effectiveStrong = strongHits.slice()
    for (const fp of FALSE_POSITIVE_PATTERNS) {
      if (fp.pattern.test(s)) {
        fp.pattern.lastIndex = 0
        // 只有强词时才考虑排除；弱词被排除更常见
        excluded = fp.why
      }
    }
    // 「不要紧」这类：如果句子很短且只因为「不要」命中，排除
    if (excluded && effectiveStrong.length === 0) {
      const onlyWeak = weakHits.length > 0 && strongHits.length === 0
      if (onlyWeak) continue
    }

    // 词表句：一句话里约束类词出现太多次 → 多半是在讨论词表本身，不是约束
    const totalHits = strongHits.length + weakHits.length
    if (totalHits >= WORDLIST_SENTENCE_THRESHOLD) continue

    out.push({
      text: s.slice(0, 500), // 单句上限，避免异常长句
      fullLength: s.length,
      source: { ...meta },
      level: strongHits.length > 0 ? 'strong' : 'weak',
      hits: strongHits.length > 0 ? strongHits : weakHits,
      excluded,
    })
  }
  return out
}

/**
 * 从工具调用参数里提取涉及的文件路径。
 * 只认结构化字段（file_path / path / out 等），不靠正则猜。
 */
const PATH_KEYS = new Set([
  'file_path', 'path', 'out', 'output', 'target', 'dest', 'destination',
  'source', 'src', 'ref', 'input', 'workdir', 'cwd', 'filePath', 'dir',
])

function collectPaths(obj, sink, depth = 0) {
  if (depth > 6 || obj === null || typeof obj !== 'object') return
  if (Array.isArray(obj)) {
    for (const v of obj) collectPaths(v, sink, depth + 1)
    return
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && PATH_KEYS.has(k) && v.length > 0 && v.length < 400) {
      sink(v)
    } else if (typeof v === 'object') {
      collectPaths(v, sink, depth + 1)
    }
  }
}

/**
 * 主入口：从规范化会话产出「交接包原料」。
 *
 * @param {object} norm normalizeSession() 的返回值
 * @param {{ maxRawChars?: number }} [options]
 * @returns {object} 原料包
 */
export function extractMaterials(norm, options = {}) {
  const maxRawChars = options.maxRawChars ?? 2_000_000

  // ---------- 1. 机械可得：目标 ----------
  const goals = norm.goals.map((g) => ({
    seq: g.seq,
    turn: g.turn,
    operation: g.operation,
    objective: g.objective,
    goalId: g.goalId,
    source: `seq-${g.seq}`,
  }))

  // ---------- 2. 机械可得：待办（取最新一版） ----------
  const latestTodo = norm.todos.length > 0 ? norm.todos[norm.todos.length - 1] : null
  const todos = latestTodo
    ? {
        seq: latestTodo.seq,
        turn: latestTodo.turn,
        items: latestTodo.items.map((t) => ({
          content: t.content,
          status: t.status,
          // 明确区分「已完成」和「未完成」，不要含糊
          done: t.status === 'completed',
        })),
        source: `seq-${latestTodo.seq}`,
      }
    : null

  // ---------- 3. 机械可得：产出文件 ----------
  const deliverables = norm.deliverables.map((d) => ({
    seq: d.seq,
    turn: d.turn,
    files: d.files,
    source: `seq-${d.seq}`,
  }))

  // ---------- 4. 机械可得：失败的调用（死路原料） ----------
  const callById = new Map()
  for (const c of norm.toolCalls) if (c.callId) callById.set(c.callId, c)

  const failures = norm.toolResults
    .filter((r) => r.isError)
    .map((r) => {
      const call = r.callId ? callById.get(r.callId) : null
      return {
        seq: r.seq,
        callSeq: call ? call.seq : null,
        turn: call ? call.turn : null,
        tool: call ? call.name : '<unknown>',
        args: call ? call.arguments.slice(0, 800) : '',
        parsedArgs: call ? call.parsedArgs : null,
        resultText: r.text.slice(0, 1200),
        source: `seq-${r.seq}`,
      }
    })

  // ---------- 5. 机械可得：涉及的文件 ----------
  const pathCounter = new Map()
  for (const c of norm.toolCalls) {
    if (!c.parsedArgs) continue
    collectPaths(c.parsedArgs, (p) => {
      pathCounter.set(p, (pathCounter.get(p) ?? 0) + 1)
    })
  }
  const touchedFiles = [...pathCounter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 80)
    .map(([path, count]) => ({ path, count }))

  // ---------- 6. 规则初筛：疑似约束 ----------
  const suspects = []
  // 用户原话是最高优先级来源
  for (const m of norm.userMessages) {
    for (const s of screenConstraints(m.text, { seq: m.seq, turn: m.turn, kind: 'user' })) {
      suspects.push({ ...s, from: 'user' })
    }
  }
  // 其它注入里的 goal / agent-message 也可能带约束
  for (const m of norm.otherInjection) {
    if (m.kind !== 'agent-message' && m.kind !== 'goal') continue
    for (const s of screenConstraints(m.text, { seq: m.seq, turn: m.turn, kind: m.kind })) {
      suspects.push({ ...s, from: m.kind })
    }
  }

  // ---------- 7. 环境状态 ----------
  const environment = {
    cwd: norm.session.cwd,
    agentPreset: norm.session.agentPreset,
    sessionId: norm.session.id,
    createdAt: norm.session.createdAt,
    timeRange: norm.timeRange,
    turnCount: norm.turnCount,
    touchedFiles,
    // 压缩状态：告诉新会话"老对话的上下文是否已经被压缩过"
    compaction: {
      replaceCount: norm.stats.replaceCount,
      summaryCount: norm.stats.compactionCount,
      errorCount: norm.stats.compactionErrorCount,
      errors: norm.compactions.filter((c) => c.kind === 'end-error').map((c) => c.error),
    },
  }

  // ---------- 8. 原始文本流（给 AI 精修） ----------
  // 按 seq 排序，把「谁在什么时候说了什么」串成一条线
  const timeline = []
  for (const m of norm.userMessages) timeline.push({ seq: m.seq, kind: 'user', text: m.text })
  for (const s of norm.assistantSteps) {
    if (s.reasoning) timeline.push({ seq: s.seq, kind: 'reasoning', text: s.reasoning })
    if (s.text) timeline.push({ seq: s.seq, kind: 'assistant', text: s.text })
  }
  for (const c of norm.toolCalls) timeline.push({ seq: c.seq, kind: 'tool-call', text: `${c.name} ${c.arguments}` })
  for (const r of norm.toolResults) timeline.push({ seq: r.seq, kind: 'tool-result', text: r.text })
  for (const m of norm.otherInjection) timeline.push({ seq: m.seq, kind: `inject:${m.kind}`, text: m.text })
  for (const c of norm.compactions) {
    if (c.kind === 'summary') timeline.push({ seq: c.seq, kind: 'compaction-summary', text: c.summary })
  }

  timeline.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))

  // ---- 分批：把时间线切成若干块，每块不超过 maxRawChars ----
  //
  // ⚠️ 这里**绝不能截断**。设计铁律：宁可报错，也不许静默丢内容。
  //
  // 早期版本是「超上限就 break 丢弃后面的」——那会让一个 542 万字的会话
  // 只能拿到前 37%，而且调用方只看到一个 truncated 标记，很容易忽略，
  // 结果是整次交接少了三分之二的内容还不报错。
  //
  // 现在的做法：切成多个 batch，每个 batch 独立送 AI，最后**合并条目**。
  // 合并不做重新概括（总结的总结单调有损），只是把各批提取出的
  // 约束/死路条目拼在一起去重。
  const batches = []
  let current = ''
  let currentCount = 0

  const flushBatch = () => {
    if (current.length > 0) {
      batches.push({ text: current, items: currentCount, chars: current.length })
      current = ''
      currentCount = 0
    }
  }

  for (const item of timeline) {
    const block = `\n[${item.kind}#${item.seq}]\n${item.text}\n`

    // 单条就超过上限（比如一个巨大的工具输出）：单独成批，标记为超大块。
    // 不切它——切了就是截断；交给调用方决定是丢弃还是单独处理。
    if (block.length > maxRawChars) {
      flushBatch()
      batches.push({ text: block, items: 1, chars: block.length, oversized: true, seq: item.seq })
      continue
    }

    if (current.length + block.length > maxRawChars) flushBatch()
    current += block
    currentCount += 1
  }
  flushBatch()

  // rawText 保留为「所有批次拼起来」的完整文本，供不需要分批的场景直接用。
  // 注意：它的长度可能远超 maxRawChars，这是**故意的**——内容一点没丢。
  const rawText = batches.map((b) => b.text).join('')
  const truncated = false

  // ---------- 9. 统计 ----------
  const stats = {
    ...norm.stats,
    suspectCount: suspects.length,
    strongSuspectCount: suspects.filter((s) => s.level === 'strong').length,
    failureCount: failures.length,
    goalCount: goals.length,
    deliverableCount: deliverables.length,
    todoItemCount: todos ? todos.items.length : 0,
    timelineItems: timeline.length,
    rawTextChars: rawText.length,
    batchCount: batches.length,
    oversizedBatches: batches.filter((b) => b.oversized).length,
    truncated,
  }

  return {
    version: norm.version,
    goals,
    todos,
    deliverables,
    failures,
    touchedFiles,
    suspects,
    environment,
    // 完整文本（可能很大，不分批的场景直接用这个）
    rawText,
    // 分批后的文本（超大会话必须用这个，逐批送 AI 再合并条目）
    batches,
    stats,
  }
}
