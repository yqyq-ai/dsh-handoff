/**
 * 会话事件解析与规范化 —— 把原始事件流变成「可提取的形态」
 *
 * ## 这一层做什么
 *
 * 输入：`readSessionEvents()` 出来的原始事件数组（v3 或 v4）
 * 输出：一份规范化的中间结构，交给提取器用
 *
 * 三件事：
 *   1. **识别版本**（v3 / v4）——两者同构，只在个别事件类型上有差异
 *   2. **剥壳**——扔掉 `data.stream`（流式重放，占 assistant/message 体积 73.7%）
 *   3. **分拣**——把消息分成：用户原话 / 基础设施注入 / 其它注入 / AI 思考 / AI 正文 / 工具调用 / 工具结果
 *
 * ## 已知事实（实测，别重新验证）
 *
 * - `tool/result` 的文字路径是 **`data.message.content[]`**，不是 `data.content`
 * - `assistant/message` 的思考在 `data.message.content[]` 里 `type === 'reasoning'`
 * - `user/message` 的 `source.kind === 'user'` 才是真人说的，其余是系统注入
 * - 基础设施注入 7 种：agent-instructions / skill-catalog / runtime-context /
 *   time-context / ptc-mode / model-selection / working-directory
 *   （新会话会自己再注入一份，所以旧的那份交接时不需要带）
 */

/**
 * 每轮重复注入、不含该会话独有信息的基础设施类 kind。
 * 交接时**丢弃**——新会话会自己再注入一份，带过去纯属浪费。
 *
 * ⚠️ 这份名单必须随 DSH 版本复核。实测当前共有 24 种 kind，
 *    这里只列确定可丢的 7 种；其余（如 agent-message、agent-teams、
 *    compact-checkpoint）都是真实发生的事，要保留。
 */
export const INFRA_KINDS = new Set([
  'agent-instructions',
  'skill-catalog',
  'runtime-context',
  'time-context',
  'ptc-mode',
  'model-selection',
  'working-directory',
])

/** 从 content 数组里取全部 text block 拼起来。 */
export function textOf(content) {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const b of content) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      out += b.text
    }
  }
  return out
}

/** 从 content 数组里取全部 reasoning block 拼起来。 */
export function reasoningOf(content) {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const b of content) {
    if (b && typeof b === 'object' && b.type === 'reasoning' && typeof b.text === 'string') {
      out += b.text
    }
  }
  return out
}

/** 从 content 数组里取全部 tool-call block。 */
export function toolCallsOf(content) {
  if (!Array.isArray(content)) return []
  return content.filter((b) => b && typeof b === 'object' && b.type === 'tool-call')
}

/**
 * 识别会话版本。
 * 两者同构（顶层都是 type/seq/time/data），差别只在少量事件类型。
 */
export function detectVersion(events) {
  const head = events.find((e) => e?.type === 'session')
  if (head && typeof head.version === 'number') return head.version
  // 兜底：没有 session 头就按 4 处理
  return 4
}

/**
 * 解析一个会话文件的事件数组，产出规范化结构。
 *
 * @param {object[]} events 原始事件（已按 seq 顺序）
 * @returns {{
 *   version: number,
 *   session: object,
 *   turnCount: number,
 *   stepCount: number,
 *   timeRange: { start: number|null, end: number|null },
 *   userMessages: Array<{ seq:number, turn:number|null, text:string, source:string }>,
 *   infraInjection: Array<{ seq:number, turn:number|null, kind:string, chars:number, text:string }>,
 *   otherInjection: Array<{ seq:number, turn:number|null, kind:string, chars:number, text:string }>,
 *   assistantSteps: Array<{ seq:number, turn:number|null, reasoning:string, text:string, toolCalls:object[] }>,
 *   toolCalls: Array<{ seq:number, turn:number|null, callId:string, name:string, arguments:string, parsedArgs:object|null }>,
 *   toolResults: Array<{ seq:number, callId:string, isError:boolean, text:string, chars:number }>,
 *   goals: Array<{ seq:number, turn:number|null, operation:string, objective:string, goalId:string }>,
 *   todos: Array<{ seq:number, turn:number|null, items:Array<{content:string,status:string}> }>,
 *   deliverables: Array<{ seq:number, turn:number|null, files:Array<{path:string,description:string}> }>,
 *   compactions: Array<{ seq:number, kind:string, summaryChars:number, summary:string, error:string|null }>,
 *   replaces: Array<{ seq:number, startSeq:number, endSeq:number, eventCount:number }>,
 *   prunes: Array<{ seq:number, shadowedSeqs:number[], tokenCount:number }>,
 *   turnEnds: Array<{ seq:number, turn:number, reasonKind:string }>,
 *   stats: object,
 * }}
 */
export function normalizeSession(events) {
  const version = detectVersion(events)
  const session = events.find((e) => e?.type === 'session') ?? {}

  const userMessages = []
  const infraInjection = []
  const otherInjection = []
  const assistantSteps = []
  const toolCalls = []
  const toolResults = []
  const goals = []
  const todos = []
  const deliverables = []
  const compactions = []
  const replaces = []
  const prunes = []
  const turnEnds = []

  let turnCount = 0
  let stepCount = 0
  let timeStart = null
  let timeEnd = null

  // 会话标题：**不在 session 头里**，而在 `session/title` 事件里（data.title）。
  // 实测数百个会话的 session 事件**全都没有 title 字段**，所以必须读这个事件。
  // 一个会话可能有多个 session/title（用户改过标题），取最后一个。
  let title = ''
  let titleSeq = null

  // 先建一个 callId -> toolCall 的索引，便于把结果对上
  const callById = new Map()

  for (const e of events) {
    if (!e || typeof e !== 'object') continue
    const type = e.type
    const seq = typeof e.seq === 'number' ? e.seq : null
    const turn = typeof e.data?.turn === 'number' ? e.data.turn : null
    if (typeof e.time === 'number') {
      if (timeStart === null || e.time < timeStart) timeStart = e.time
      if (timeEnd === null || e.time > timeEnd) timeEnd = e.time
    }

    // ---- surfaceOp: replace（上下文压缩的机制）----
    const so = e.surfaceOp
    if (so && typeof so === 'object' && so.op === 'replace') {
      const a = typeof so.startSeq === 'number' ? so.startSeq : null
      const b = typeof so.endSeq === 'number' ? so.endSeq : null
      replaces.push({
        seq,
        startSeq: a,
        endSeq: b,
        eventCount: a !== null && b !== null ? b - a + 1 : 0,
      })
    }

    switch (type) {
      case 'session/title': {
        // 标题来源。一个会话可能有多次（用户改过标题），取最后一个非空的。
        const t = e.data?.title
        if (typeof t === 'string' && t.trim().length > 0) {
          title = t.trim()
          titleSeq = seq
        }
        break
      }

      case 'turn/start':
        turnCount += 1
        break

      case 'turn/end':
        turnEnds.push({
          seq,
          turn: turn ?? 0,
          reasonKind: String(e.data?.reason?.kind ?? 'unknown'),
        })
        break

      case 'user/message': {
        const kind = String(e.data?.source?.kind ?? 'user')
        const text = textOf(e.data?.content)
        if (text.length === 0) break
        if (kind === 'user') {
          userMessages.push({ seq, turn, text, source: kind })
        } else if (INFRA_KINDS.has(kind)) {
          infraInjection.push({ seq, turn, kind, chars: text.length, text })
        } else {
          otherInjection.push({ seq, turn, kind, chars: text.length, text })
        }
        break
      }

      case 'assistant/message': {
        stepCount += 1
        const content = e.data?.message?.content ?? []
        // 注意：data.stream 是流式重放，与 message 内容重复，这里**完全忽略**
        const reasoning = reasoningOf(content)
        const text = textOf(content)
        const calls = toolCallsOf(content)
        assistantSteps.push({ seq, turn, reasoning, text, toolCalls: calls.length })
        for (const c of calls) {
          const callId = String(c.id ?? '')
          let parsedArgs = null
          try {
            parsedArgs = JSON.parse(String(c.arguments ?? '{}'))
          } catch {
            parsedArgs = null
          }
          const rec = {
            seq,
            turn,
            callId,
            name: String(c.name ?? ''),
            arguments: String(c.arguments ?? ''),
            parsedArgs,
          }
          toolCalls.push(rec)
          if (callId) callById.set(callId, rec)
        }
        break
      }

      case 'tool/result': {
        // ⚠️ 文字路径是 data.message.content，不是 data.content
        const m = e.data?.message ?? {}
        const text = textOf(m.content)
        // ⚠️ callId 有**四种**真实落点（v4 用前两种，v3 用后两种 —— T9 全量回归实测）：
        //     · m.toolCallId                     —— v4 常见
        //     · m.source.callId                  —— v3 主路径（1030/1030 命中）
        //     · m.content[0].toolCallId          —— v3 备用路径（1030/1030 命中）
        //     · e.data.callId                    —— 老格式兜底
        // 只读前两个会把 v3 的 callId 全丢成空串 → 死路清单恒为空（静默降级，不报错）。
        const callId = String(
          m.toolCallId
          ?? m.source?.callId
          ?? (Array.isArray(m.content) ? m.content[0]?.toolCallId : undefined)
          ?? e.data?.callId
          ?? '',
        )
        // ⚠️ isError 同样有两个落点：v4 在 message 顶层，v3 在 content[0] 里。
        //    只看顶层会让 v3 的失败标记全变 false → 死路清单恒为空。
        const contentError = Array.isArray(m.content) ? m.content[0]?.isError === true : false
        toolResults.push({
          seq,
          callId,
          isError: m.isError === true || contentError,
          text,
          chars: text.length,
        })
        break
      }

      case 'goal/change': {
        const g = e.data?.goal ?? {}
        goals.push({
          seq,
          turn,
          operation: String(e.data?.operation ?? 'unknown'),
          objective: String(g.objective ?? ''),
          goalId: String(g.id ?? ''),
        })
        break
      }

      case 'todo/write': {
        const items = Array.isArray(e.data?.todos) ? e.data.todos : []
        todos.push({
          seq,
          turn,
          items: items.map((t) => ({
            content: String(t?.content ?? ''),
            status: String(t?.status ?? 'unknown'),
          })),
        })
        break
      }

      case 'deliverables/presented': {
        const files = Array.isArray(e.data?.files) ? e.data.files : []
        deliverables.push({
          seq,
          turn,
          files: files.map((f) => ({
            path: String(f?.path ?? ''),
            description: String(f?.description ?? ''),
          })),
        })
        break
      }

      case 'compaction/summary': {
        const sum = Array.isArray(e.data?.summary) ? textOf(e.data.summary) : ''
        compactions.push({
          seq,
          kind: 'summary',
          summaryChars: sum.length,
          summary: sum,
          error: null,
        })
        break
      }

      case 'compaction/end': {
        const err = e.data?.error ? String(e.data.error) : null
        if (err) {
          compactions.push({
            seq,
            kind: 'end-error',
            summaryChars: 0,
            summary: '',
            error: err,
          })
        }
        break
      }

      case 'compaction/prune': {
        const seqs = Array.isArray(e.data?.shadowedSeqs) ? e.data.shadowedSeqs : []
        prunes.push({
          seq,
          shadowedSeqs: seqs.filter((s) => typeof s === 'number'),
          tokenCount: Number(e.data?.shadowedTokenCount ?? 0),
        })
        break
      }

      default:
        break
    }
  }

  const stats = {
    totalEvents: events.length,
    userChars: userMessages.reduce((n, m) => n + m.text.length, 0),
    infraChars: infraInjection.reduce((n, m) => n + m.chars, 0),
    otherInjectionChars: otherInjection.reduce((n, m) => n + m.chars, 0),
    reasoningChars: assistantSteps.reduce((n, s) => n + s.reasoning.length, 0),
    assistantTextChars: assistantSteps.reduce((n, s) => n + s.text.length, 0),
    toolCallChars: toolCalls.reduce((n, c) => n + c.arguments.length, 0),
    toolResultChars: toolResults.reduce((n, r) => n + r.chars, 0),
    toolCallCount: toolCalls.length,
    toolResultCount: toolResults.length,
    failedToolCount: toolResults.filter((r) => r.isError).length,
    compactionCount: compactions.filter((c) => c.kind === 'summary').length,
    compactionErrorCount: compactions.filter((c) => c.kind === 'end-error').length,
    replaceCount: replaces.length,
  }

  return {
    version,
    session: {
      id: String(session.id ?? ''),
      cwd: String(session.cwd ?? ''),
      createdAt: typeof session.createdAt === 'number' ? session.createdAt : null,
      agentPreset: String(session.agentPreset ?? ''),
      // 标题来自 `session/title` 事件，不是 session 头（头里根本没有这个字段）
      title,
      titleSeq,
    },
    turnCount,
    stepCount,
    timeRange: { start: timeStart, end: timeEnd },
    userMessages,
    infraInjection,
    otherInjection,
    assistantSteps,
    toolCalls,
    toolResults,
    goals,
    todos,
    deliverables,
    compactions,
    replaces,
    prunes,
    turnEnds,
    stats,
  }
}

/**
 * 用 surfaceOp:replace 与 compaction/prune 还原「模型最后一轮实际看到的内容」。
 *
 * ## 为什么要它
 *
 * DSH 的上下文收缩靠两种机制：
 *   - `surfaceOp: {op:'replace', startSeq, endSeq}` —— 压缩时整段换掉（一次可换上千条）
 *   - `compaction/prune` 的 `shadowedSeqs` —— 细粒度剪掉某几条
 *
 * 被替换/剪掉的**原文仍然物理存在于文件里**（已实测），只是不再进模型请求。
 *
 * ## 实测数据（决定要不要用它）
 *
 *   实测只有约两成会话做过压缩
 *   → 77% 的会话「全量」和「最后状态」完全一样
 *   → 压缩过的会话能省 30-50%
 *
 * ## 注意
 *
 * 这个方法**会丢压缩点之前的用户原话**（实测三个会话共丢 165 条）。
 * 所以它不能用来「复原完整上下文」，只能用来「知道模型还记得什么」。
 * 生成交接包时应以**全量**为主，这个作为对照信息。
 *
 * @param {object[]} events
 * @returns {{ aliveSeqs: Set<number>, deadSeqs: Set<number>, replaceCount:number, pruneCount:number }}
 */
export function computeAliveSeqs(events) {
  const dead = new Set()
  let replaceCount = 0
  let pruneCount = 0

  for (const e of events) {
    if (!e || typeof e !== 'object') continue
    const so = e.surfaceOp
    if (so && typeof so === 'object' && so.op === 'replace') {
      const a = so.startSeq
      const b = so.endSeq
      if (typeof a === 'number' && typeof b === 'number' && b >= a) {
        replaceCount += 1
        // 区间可能很大（实测一次换 2000+ 条），但这里是数字集合，可控
        for (let s = a; s <= b; s++) dead.add(s)
      }
    }
    if (e.type === 'compaction/prune') {
      const seqs = e.data?.shadowedSeqs
      if (Array.isArray(seqs)) {
        pruneCount += 1
        for (const s of seqs) if (typeof s === 'number') dead.add(s)
      }
    }
  }

  const alive = new Set()
  for (const e of events) {
    const s = e?.seq
    if (typeof s === 'number' && !dead.has(s)) alive.add(s)
  }

  return { aliveSeqs: alive, deadSeqs: dead, replaceCount, pruneCount }
}
