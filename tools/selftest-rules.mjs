/**
 * 自测：规则内核（ExactEntry + 校验器）
 *
 * 跑法：node tools/selftest-rules.mjs
 *
 * 重点验证六件事：
 *   ① 原文核对真的能挡住"改一个字"（这是整个交接机制的核心防线）
 *   ② 出处必须解析到真实事件；指错事件也要抓出来
 *   ③ 死路（rejected_option）没写 rationale 不许过
 *   ④ 丢条目能被检出（跨跳三断言 + 目标覆盖两条路径）
 *   ⑤ 只追加铁律（superseded / supersedes 的自洽）
 *   ⑥ 真实会话数据上跑得通（不是只在玩具数据上通过）
 *
 * 隔离性：除第 9 节**只读**真实会话文件（readFileSync + 解压，不写盘）外，
 * 全部用内存里的假数据；不碰窗口、不改任何配置、不联网。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readSessionEvents } from '../src/zstd-multiframe.js'
import { normalizeSession } from '../src/session-parser.js'
import {
  ENTRY_KINDS,
  ENTRY_STATUSES,
  RATIONALE_REQUIRED_KINDS,
  KIND_ORDER,
  CorpusError,
  HandoffValidationError,
  normalizeEntry,
  parseRef,
  makeSeqRef,
  stripWhitespace,
  buildEventIndex,
  validateEntries,
  checkStatusIntegrity,
  validateHandover,
  summarizeReport,
  assertValid,
  assertValidHandover,
} from '../src/entry-rules.js'

let pass = 0
let fail = 0
const failures = []
let skipped = 0

function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log('  ✓ ' + name)
  } catch (err) {
    fail += 1
    failures.push({ name, error: String(err && err.message ? err.message : err) })
    console.log('  ✗ ' + name + '\n      ' + (err && err.message ? err.message : err))
  }
}
function skip(name, why) {
  skipped += 1
  console.log('  ⤼ SKIP ' + name + '：' + why)
}
function assertEqual(a, b, label) {
  if (a !== b) {
    throw new Error(label + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a))
  }
}
function assertTrue(c, label) {
  if (!c) throw new Error(label)
}
/** 断言报告里有某个错误码（并返回那条错误，便于继续核对 message）。 */
function assertError(report, code, label) {
  const hit = report.errors.find((x) => x.code === code)
  if (!hit) {
    throw new Error(
      (label || '缺少错误') + '：期望 ' + code + '，实际 ' + JSON.stringify(report.errors.map((x) => x.code))
    )
  }
  return hit
}
function assertNoError(report, code, label) {
  const hit = report.errors.find((x) => x.code === code)
  if (hit) throw new Error((label || '不该有错误') + '：出现了 ' + code + ' → ' + hit.message)
}
function assertWarning(report, code, label) {
  const hit = report.warnings.find((x) => x.code === code)
  if (!hit) {
    throw new Error(
      (label || '缺少警告') + '：期望 ' + code + '，实际 ' + JSON.stringify(report.warnings.map((x) => x.code))
    )
  }
  return hit
}

// ---------------------------------------------------------------------------
// 假数据（全部在内存）
//
// 平铺原文列表：最简单的一档数据源，配合「真实会话」一节正好覆盖两头。
// ---------------------------------------------------------------------------
const EVENTS = [
  { seq: 1, turn: 1, kind: 'user', text: '帮我把 dsh-session-handoff 插件做出来。不许删除任何文件，只归档到 D:\\archive。' },
  { seq: 2, turn: 1, kind: 'user', text: '另外，README 必须带 BOM 吗？不，README 用 UTF-8 无 BOM。' },
  { seq: 3, turn: 2, kind: 'assistant', text: '我建议先做校验器，因为规则层比 AI 层更容易验证。' },
  { seq: 4, turn: 2, kind: 'reasoning', text: '如果先做渲染器，后面改数据结构还得重写一遍。' },
  { seq: 5, turn: 3, kind: 'user', text: '上一版我们试过用正则从日志里抽约束，结果误判太多，这条路不再走。' },
  { seq: 6, turn: 3, kind: 'assistant', text: '明白了，那就用词表初筛加 AI 判断。' },
]

/** 基线：4 条都能过校验的条目。 */
function goodEntries() {
  return [
    {
      id: 'p1',
      kind: 'prohibition',
      statement: '不许删除任何文件',
      status: 'adopted',
      source: { ref: 'seq-1' },
      blocking: true,
    },
    {
      id: 'c1',
      kind: 'constraint',
      statement: 'README 用 UTF-8 无 BOM',
      status: 'adopted',
      source: { ref: 'seq-2' },
      blocking: false,
    },
    {
      id: 'd1',
      kind: 'decision',
      statement: '先做校验器',
      status: 'adopted',
      rationale: '规则层比 AI 层更容易验证',
      source: { ref: 'seq-3' },
      blocking: false,
    },
    {
      id: 'r1',
      kind: 'rejected_option',
      statement: '用正则从日志里抽约束',
      status: 'rejected',
      rationale: '误判太多，这条路不再走',
      source: { ref: 'seq-5' },
      blocking: false,
    },
  ]
}

/** EVENTS 里的原文，按 seq 顺序排（供 makeNorm 共用同一批字样，避免两处字面量写岔）。 */
const EVENT_TEXTS = EVENTS.map((e) => e.text)

/**
 * 规范化会话形态的假数据（含 goal / todo / 工具调用，用于覆盖索引与目标核对）。
 *
 * seq 故意与 EVENTS 那批原话对齐（1/2/3/5），这样同一份条目在两档数据源上都能通过，
 * 测试就能专注在"数据源形态"而不是"seq 编号对上没"。
 */
function makeNorm() {
  return {
    version: 4,
    session: { id: 's1', cwd: 'C:\\work\\demo', title: '测试会话' },
    userMessages: [
      { seq: 1, turn: 1, text: EVENT_TEXTS[0], source: 'user' },
      { seq: 2, turn: 1, text: EVENT_TEXTS[1], source: 'user' },
      { seq: 5, turn: 3, text: EVENT_TEXTS[4], source: 'user' },
    ],
    infraInjection: [],
    otherInjection: [],
    assistantSteps: [
      {
        seq: 3,
        turn: 2,
        reasoning: EVENT_TEXTS[3],
        text: EVENT_TEXTS[2],
        toolCalls: 0,
      },
    ],
    toolCalls: [
      {
        seq: 7,
        turn: 2,
        callId: 'c1',
        name: 'Bash',
        arguments: '{"command":"node --check x.js"}',
        parsedArgs: {},
      },
    ],
    toolResults: [{ seq: 8, callId: 'c1', isError: false, text: 'SYNTAX_OK', chars: 10 }],
    goals: [
      { seq: 11, turn: 1, operation: 'create', objective: '做出一份可用的会话交接插件', goalId: 'g1' },
    ],
    todos: [{ seq: 16, turn: 2, items: [{ content: '写校验器', status: 'completed' }] }],
    deliverables: [],
    compactions: [],
  }
}

/** 原始 DSH 事件形态（v4 顶层 type/seq/data），用于验证内部转 normalizeSession 的那条路。 */
const RAW_EVENTS = [
  { type: 'session', seq: 1, version: 4, id: 's1', cwd: 'C:\\work\\demo', createdAt: 1 },
  {
    type: 'user/message',
    seq: 2,
    data: {
      turn: 1,
      source: { kind: 'user' },
      content: [{ type: 'text', text: '必须给 selftest 加一条改字的用例。' }],
    },
  },
]

console.log('\n== 1. 数据结构定稿 ==')
check('kind 是 8 种且冻结', () => {
  assertEqual(ENTRY_KINDS.length, 8, 'kind 数量')
  assertTrue(Object.isFrozen(ENTRY_KINDS), 'ENTRY_KINDS 应冻结')
  for (const k of ['goal', 'decision', 'constraint', 'prohibition', 'rejected_option', 'open_issue', 'tool_schema', 'permission']) {
    assertTrue(ENTRY_KINDS.includes(k), '缺 kind: ' + k)
  }
})
check('status 是 4 种且冻结', () => {
  assertEqual(ENTRY_STATUSES.length, 4, 'status 数量')
  assertTrue(Object.isFrozen(ENTRY_STATUSES), 'ENTRY_STATUSES 应冻结')
})
check('rejected_option 是唯一必须带 rationale 的 kind', () => {
  assertEqual(RATIONALE_REQUIRED_KINDS.length, 1, '数量')
  assertEqual(RATIONALE_REQUIRED_KINDS[0], 'rejected_option', 'kind')
})
check('KIND_ORDER 覆盖全部 kind 且无重复', () => {
  assertEqual(KIND_ORDER.length, ENTRY_KINDS.length, '数量')
  assertEqual(new Set(KIND_ORDER).size, ENTRY_KINDS.length, '去重后数量')
  for (const k of ENTRY_KINDS) assertTrue(KIND_ORDER.includes(k), '顺序表缺 ' + k)
})
check('normalizeEntry 支持 source 简写字符串', () => {
  const e = normalizeEntry({ id: ' x1 ', kind: 'constraint', statement: ' 甲乙 ', source: ' seq-9 ' })
  assertEqual(e.id, 'x1', 'id 去空白')
  assertEqual(e.statement, '甲乙', 'statement 去空白')
  assertEqual(e.source.ref, 'seq-9', 'source 简写展开')
  assertEqual(e.status, 'adopted', 'status 缺省 adopted')
  assertEqual(e.rationale, undefined, 'rationale 缺省 undefined')
  assertEqual(e.supersedes.length, 0, 'supersedes 缺省空数组')
})
check('normalizeEntry 把 supersedes 单值统一成数组', () => {
  const e = normalizeEntry({ id: 'x2', supersedes: 'c1' })
  assertEqual(JSON.stringify(e.supersedes), JSON.stringify(['c1']), 'supersedes')
})
check('parseRef 只认 seq-<n> / turn-<n>', () => {
  assertEqual(parseRef('seq-12').type, 'seq', 'seq')
  assertEqual(parseRef('seq-12').value, 12, 'seq 值')
  assertEqual(parseRef('turn-3').type, 'turn', 'turn')
  assertEqual(parseRef('seq12'), null, 'seq12 不是合法格式')
  assertEqual(parseRef('action-1'), null, 'action-1 不是合法格式')
  assertEqual(parseRef(''), null, '空串不是合法格式')
})
check('makeSeqRef 拼出来的 ref 能被 parseRef 解回', () => {
  const p = parseRef(makeSeqRef(77))
  assertEqual(p.type, 'seq', 'type')
  assertEqual(p.value, 77, 'value')
})

console.log('\n== 2. 原文索引（数据源四档）==')
check('平铺列表能建索引', () => {
  const idx = buildEventIndex(EVENTS)
  assertEqual(idx.sourceKind, 'plain-list', '数据源类型')
  assertEqual(idx.records.length, 6, '记录数')
  assertTrue(idx.byRef.get('seq-1').length === 1, 'seq-1 应有 1 条')
})
check('规范化会话能建索引（含 goal/todo/tool 结果）', () => {
  const norm = makeNorm()
  const idx = buildEventIndex(norm)
  assertEqual(idx.sourceKind, 'normalized', '数据源类型')
  const kinds = new Set(idx.records.map((r) => r.kind))
  for (const k of ['user', 'reasoning', 'assistant', 'tool-call', 'tool-result', 'goal', 'todo']) {
    assertTrue(kinds.has(k), '索引缺 kind ' + k)
  }
})
check('原始事件数组能建索引（内部转 normalizeSession）', () => {
  const idx = buildEventIndex(RAW_EVENTS)
  assertEqual(idx.sourceKind, 'raw-events', '数据源类型')
  assertTrue(idx.byRef.has('seq-2'), 'seq-2 应存在')
})
check('{ events: [...] } 包一层也认', () => {
  assertEqual(buildEventIndex({ events: EVENTS }).records.length, 6, '记录数')
})
check('extractMaterials 的输出被明确拒绝（不许静默降级）', () => {
  let threw = null
  try {
    buildEventIndex({ batches: [], suspects: [], rawText: 'abc', version: 4 })
  } catch (e) {
    threw = e
  }
  assertTrue(threw !== null, '应抛异常')
  assertTrue(threw instanceof CorpusError, '应是 CorpusError，实际 ' + threw.name)
  assertTrue(threw.message.includes('extractMaterials'), '报错应点明原因：' + threw.message)
})
check('空数据源报错而不是返回空索引', () => {
  let threw = null
  try { buildEventIndex([]) } catch (e) { threw = e }
  assertTrue(threw instanceof CorpusError, '空数组应抛 CorpusError')
})
check('跨记录拼接不会产生假命中（区间判定）', () => {
  // '甲乙' + '丙丁' 拼起来是 '甲乙丙丁'，但 '乙丙' 并不存在于任何一条记录里
  const idx = buildEventIndex([
    { seq: 1, text: '甲乙' },
    { seq: 2, text: '丙丁' },
  ])
  const r = validateEntries(
    [{ id: 'x1', kind: 'constraint', statement: '乙丙', source: { ref: 'seq-1' }, blocking: false }],
    idx
  )
  assertEqual(r.ok, false, '跨记录的假命中必须被抓')
  assertError(r, 'E_STATEMENT_NOT_FOUND', '假命中')
})

console.log('\n== 3. 断言①：statement 必须是原文子串 ==')
check('基线 4 条全部通过', () => {
  const r = validateEntries(goodEntries(), EVENTS)
  assertEqual(r.ok, true, '应通过')
  assertEqual(r.errors.length, 0, '错误数')
  assertEqual(r.entryCount, 4, '条目数')
  assertEqual(r.source.kind, 'plain-list', '数据源类型')
  assertTrue(r.stats.kindCounts.prohibition === 1, '统计 prohibition')
  assertEqual(r.stats.blockingCount, 1, 'blocking 计数')
})
check('故意改一个字 → 检出（核心防线）', () => {
  const bad = goodEntries()
  bad[0].statement = bad[0].statement.replace('文件', '文档') // 「不许删除任何文件」→「不许删除任何文档」
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_STATEMENT_NOT_FOUND', '改字')
  assertEqual(r.entries[0].ok, false, '该条目应标记失败')
  assertEqual(r.entries[1].ok, true, '不该牵连别的条目')
})
check('改写概括（把原话压成摘要）→ 检出', () => {
  const bad = goodEntries()
  bad[0].statement = '注意文件安全' // 典型的"AI 概括"
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_STATEMENT_NOT_FOUND', '概括')
})
check('凭空新增（原文里根本没有）→ 检出', () => {
  const bad = goodEntries()
  bad.push({
    id: 'p2',
    kind: 'prohibition',
    statement: '必须每天备份到云盘',
    source: { ref: 'seq-1' },
    blocking: true,
  })
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_STATEMENT_NOT_FOUND', '凭空新增')
})
check('仅空白不同 → 放行但记警告', () => {
  const ok = goodEntries()
  ok[0].statement = '不许删除任何文件，\n只归档到 D:\\archive' // 原文是一行，这里拆成两行
  const r = validateEntries(ok, EVENTS)
  assertEqual(r.ok, true, '应通过')
  assertWarning(r, 'W_WHITESPACE_ONLY', '空白差异')
  assertEqual(r.entries[0].statement.exact, false, '不应算精确命中')
})
check('空白放行不等于改字放行：改一个字仍失败', () => {
  const bad = goodEntries()
  bad[0].statement = '不许删除任何文件，\n只归档到 D:\\删掉'
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_STATEMENT_NOT_FOUND', '空白+改字')
})
check('stripWhitespace 只去掉空白', () => {
  assertEqual(stripWhitespace(' 甲\t乙\n丙 '), '甲乙丙', '去空白')
})

console.log('\n== 4. 断言②：出处必须解析到真实事件 ==')
check('出处不存在 → E_SOURCE_UNRESOLVED', () => {
  const bad = goodEntries()
  bad[1].source = { ref: 'seq-999' }
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  const e = assertError(r, 'E_SOURCE_UNRESOLVED', '出处不存在')
  assertEqual(e.ref, 'seq-999', '错误应带出处')
})
check('出处格式不对 → E_INVALID_SOURCE_REF', () => {
  const bad = goodEntries()
  bad[1].source = { ref: 'seq12' }
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_INVALID_SOURCE_REF', '格式错')
})
check('出处指到别的事件（原文确实存在）→ E_SOURCE_MISMATCH', () => {
  const bad = goodEntries()
  // 「先做校验器」只在 seq-3 里，这里故意指到 seq-2
  bad[2].source = { ref: 'seq-2' }
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  const e = assertError(r, 'E_SOURCE_MISMATCH', '出处指错')
  assertTrue(e.detail.foundIn.includes('seq-3'), '错误应指出原文实际在 seq-3：' + JSON.stringify(e.detail))
  assertEqual(r.entries[2].statement.ok, true, '原文本身是存在的（只是出处指错）')
})
check('allowAttributionMismatch=true 时出处指错降级为警告', () => {
  const bad = goodEntries()
  bad[2].source = { ref: 'seq-2' }
  const r = validateEntries(bad, EVENTS, { allowAttributionMismatch: true })
  assertEqual(r.ok, true, '应通过')
  assertWarning(r, 'W_ATTRIBUTION_MISMATCH', '降级警告')
})
check('turn-<n> 出处能解析到该轮全部事件', () => {
  const entries = [
    {
      id: 't1',
      kind: 'decision',
      statement: '先做校验器', // 在 seq-3，turn=2
      source: { ref: 'turn-2' },
      blocking: false,
    },
  ]
  const r = validateEntries(entries, EVENTS)
  assertEqual(r.ok, true, '应通过')
  assertEqual(r.entries[0].source.ok, true, '出处应解析成功')
})
check('数据源没有 turn 信息时 turn 出处报错并提示改用 seq', () => {
  const noTurn = EVENTS.map((e) => ({ seq: e.seq, text: e.text, kind: e.kind }))
  const r = validateEntries(
    [{ id: 't1', kind: 'decision', statement: '先做校验器', source: { ref: 'turn-2' }, blocking: false }],
    noTurn
  )
  const e = assertError(r, 'E_SOURCE_UNRESOLVED', 'turn 无法解析')
  assertTrue(e.message.includes('seq-'), '应提示改用 seq：' + e.message)
})
check('工具结果可被引用（seq-8 的 SYNTAX_OK）', () => {
  const r = validateEntries(
    [{ id: 'x1', kind: 'tool_schema', statement: 'SYNTAX_OK', source: { ref: 'seq-8' }, blocking: false }],
    makeNorm()
  )
  assertEqual(r.ok, true, '应通过')
})
check('条目缺 source → 报错（不许无出处）', () => {
  const bad = goodEntries()
  delete bad[0].source
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertTrue(
    r.errors.some((x) => x.code === 'E_INVALID_SOURCE_REF' || x.code === 'E_SOURCE_UNRESOLVED'),
    '应报出处类错误，实际 ' + JSON.stringify(r.errors.map((x) => x.code))
  )
})

console.log('\n== 5. 断言③：死路必须写清为什么 ==')
check('rejected_option 缺 rationale → 报错', () => {
  const bad = goodEntries()
  delete bad[3].rationale
  const r = validateEntries(bad, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_REJECTED_OPTION_NO_RATIONALE', '缺 rationale')
  assertEqual(r.entries[3].rationale.ok, false, '应标记 rationale 失败')
})
check('rejected_option 的 rationale 是空串 → 同样报错', () => {
  const bad = goodEntries()
  bad[3].rationale = '   '
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_REJECTED_OPTION_NO_RATIONALE', '空 rationale')
})
check('带着 rationale 时通过（基线已覆盖），且别的 kind 不强制 rationale', () => {
  const r = validateEntries(goodEntries(), EVENTS)
  assertNoError(r, 'E_REJECTED_OPTION_NO_RATIONALE', '基线不该报')
  assertEqual(goodEntries()[2].rationale !== undefined, true, 'decision 可以有 rationale')
  const noRationaleDecision = goodEntries()
  delete noRationaleDecision[2].rationale
  assertEqual(validateEntries(noRationaleDecision, EVENTS).ok, true, 'decision 没有 rationale 也应通过')
})

console.log('\n== 6. 结构校验（前提条件）==')
check('未知 kind → E_UNKNOWN_KIND', () => {
  const bad = goodEntries()
  bad[0].kind = 'requirement'
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_UNKNOWN_KIND', '未知 kind')
})
check('非法 status → E_INVALID_STATUS', () => {
  const bad = goodEntries()
  bad[0].status = 'done'
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_INVALID_STATUS', '非法 status')
})
check('id 重复 → E_DUPLICATE_ID', () => {
  const bad = goodEntries()
  bad[1].id = 'p1'
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_DUPLICATE_ID', 'id 重复')
})
check('缺 id → E_MISSING_ID', () => {
  const bad = goodEntries()
  bad[0].id = ''
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_MISSING_ID', '缺 id')
})
check('statement 为空 → E_EMPTY_STATEMENT', () => {
  const bad = goodEntries()
  bad[0].statement = '   '
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_EMPTY_STATEMENT', '空 statement')
})
check('blocking 缺失 → E_INVALID_BLOCKING（必须显式标注）', () => {
  const bad = goodEntries()
  delete bad[0].blocking
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_INVALID_BLOCKING', '缺 blocking')
})
check('blocking 写成字符串 "true" → E_INVALID_BLOCKING', () => {
  const bad = goodEntries()
  bad[0].blocking = 'true'
  const r = validateEntries(bad, EVENTS)
  assertError(r, 'E_INVALID_BLOCKING', '字符串 blocking')
})
check('条目集合不是数组 → E_ENTRIES_NOT_ARRAY', () => {
  const r = validateEntries({ entries: goodEntries() }, EVENTS)
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_ENTRIES_NOT_ARRAY', '不是数组')
})
check('空条目默认只警告；requireEntries=true 时当错误', () => {
  const w = validateEntries([], EVENTS)
  assertEqual(w.ok, true, '默认应通过')
  assertWarning(w, 'W_NO_ENTRIES', '空条目警告')
  const e = validateEntries([], EVENTS, { requireEntries: true })
  assertEqual(e.ok, false, '要求非空时应失败')
  assertError(e, 'E_NO_ENTRIES', '空条目')
})

console.log('\n== 7. 只追加铁律（supersedes 自洽）==')
check('supersedes 指向本批内旧条目，但旧条目没标 superseded → 报错', () => {
  const list = goodEntries()
  list[1].status = 'superseded' // 故意先改错方向：新条目顶替别人
  list.push({
    id: 'c2',
    kind: 'constraint',
    statement: 'README 用 UTF-8 无 BOM',
    supersedes: ['p1'], // p1 的 status 还是 adopted
    source: { ref: 'seq-2' },
    blocking: false,
  })
  const r = validateEntries(list, EVENTS)
  assertError(r, 'E_SUPERSEDE_TARGET_NOT_SUPERSEDED', '原地改写判据')
})
check('正确的 supersede 配对能通过', () => {
  const list = [
    {
      id: 'c1',
      kind: 'constraint',
      statement: 'README 用 UTF-8 无 BOM',
      status: 'superseded',
      source: { ref: 'seq-2' },
      blocking: false,
    },
    {
      id: 'c9',
      kind: 'constraint',
      statement: 'README 用 UTF-8 无 BOM',
      status: 'adopted',
      supersedes: ['c1'],
      rationale: '补一条更明确的说明',
      source: { ref: 'seq-2' },
      blocking: false,
    },
  ]
  const r = validateEntries(list, EVENTS)
  assertEqual(r.ok, true, '应通过：' + summarizeReport(r))
  assertNoError(r, 'E_SUPERSEDE_TARGET_NOT_SUPERSEDED', '不该报')
})
check('supersedes 指向自己 → E_SELF_SUPERSEDE', () => {
  const list = goodEntries()
  list[0].supersedes = ['p1']
  const r = validateEntries(list, EVENTS)
  assertError(r, 'E_SELF_SUPERSEDE', '自指')
})
check('supersedes 指向本批没有的 id → 只警告', () => {
  const list = goodEntries()
  list[3].supersedes = ['r0']
  const r = validateEntries(list, EVENTS)
  assertWarning(r, 'W_DANGLING_SUPERSEDES', '悬空 supersedes')
})
check('标了 superseded 却没有后继 → 警告', () => {
  const list = goodEntries()
  list[1].status = 'superseded'
  const r = validateEntries(list, EVENTS)
  assertWarning(r, 'W_SUPERSEDED_WITHOUT_SUCCESSOR', '无后继')
})

console.log('\n== 8. 跨跳三条断言（丢一条 / 原地改写）==')
check('条目一字未改 → 通过', () => {
  const prev = goodEntries()
  const r = checkStatusIntegrity(prev, goodEntries())
  assertEqual(r.ok, true, '应通过：' + summarizeReport({ ok: r.ok, errors: r.errors, warnings: r.warnings }))
  assertEqual(r.stats.previousCount, 4, '上一份条数')
  assertEqual(r.stats.added.length, 0, '不该有新增')
})
check('故意丢一条 → E_ENTRY_DISAPPEARED（断言 1）', () => {
  const prev = goodEntries()
  const curr = goodEntries().filter((e) => e.id !== 'r1')
  const r = checkStatusIntegrity(prev, curr)
  assertEqual(r.ok, false, '必须检出')
  const e = assertError(r, 'E_ENTRY_DISAPPEARED', '丢一条')
  assertEqual(e.entryId, 'r1', '应点名 r1')
})
check('被 supersede 的旧条目被原地改写 → E_ENTRY_REWRITTEN_IN_PLACE（断言 2）', () => {
  const prev = goodEntries()
  const curr = goodEntries()
  curr[1].status = 'superseded'
  curr[1].statement = 'README 一律 UTF-8 无 BOM' // 偷偷改了原话
  curr.push({
    id: 'c2',
    kind: 'constraint',
    statement: 'README 一律 UTF-8 无 BOM',
    supersedes: ['c1'],
    source: { ref: 'seq-2' },
    blocking: false,
  })
  const r = checkStatusIntegrity(prev, curr)
  assertEqual(r.ok, false, '必须检出')
  assertError(r, 'E_ENTRY_REWRITTEN_IN_PLACE', '原地改写')
})
check('未被 supersede 却变了 → E_ENTRY_CHANGED_WITHOUT_SUPERSEDE（断言 3）', () => {
  const prev = goodEntries()
  const curr = goodEntries()
  curr[2].rationale = '换个理由'
  const r = checkStatusIntegrity(prev, curr)
  assertEqual(r.ok, false, '必须检出')
  assertError(r, 'E_ENTRY_CHANGED_WITHOUT_SUPERSEDE', '未经修订就变')
})
check('悄悄标成 superseded 但没有后继 → E_SUPERSEDED_WITHOUT_SUCCESSOR', () => {
  const prev = goodEntries()
  const curr = goodEntries()
  curr[1].status = 'superseded'
  const r = checkStatusIntegrity(prev, curr)
  assertEqual(r.ok, false, '必须检出')
  assertError(r, 'E_SUPERSEDED_WITHOUT_SUCCESSOR', '悄悄删约束')
})
check('合法的 supersede（旧条目只改 status + 新条目顶替）→ 通过', () => {
  const prev = goodEntries()
  const curr = goodEntries()
  curr[1].status = 'superseded'
  curr.push({
    id: 'c2',
    kind: 'constraint',
    statement: 'README 用 UTF-8 无 BOM',
    supersedes: ['c1'],
    rationale: '把说法固定下来',
    source: { ref: 'seq-2' },
    blocking: false,
  })
  const r = checkStatusIntegrity(prev, curr)
  assertEqual(r.ok, true, '应通过：' + JSON.stringify(r.errors))
  assertNoError(r, 'E_SUPERSEDED_STATUS_NOT_SET', '状态已改')
})
check('只追加：本份新增条目不算错，但计数要如实', () => {
  const prev = goodEntries()
  const curr = goodEntries()
  curr.push({
    id: 'o1',
    kind: 'open_issue',
    statement: 'README 用 UTF-8 无 BOM',
    status: 'open',
    source: { ref: 'seq-2' },
    blocking: false,
  })
  const r = checkStatusIntegrity(prev, curr)
  assertEqual(r.ok, true, '应通过')
  assertEqual(JSON.stringify(r.stats.added), JSON.stringify(['o1']), '新增计数')
})
check('validateHandover 把跨跳结论并进同一份报告', () => {
  const prev = goodEntries()
  const curr = goodEntries().filter((e) => e.id !== 'p1')
  const r = validateHandover({ entries: curr, source: EVENTS, previousEntries: prev })
  assertEqual(r.crossChecked, true, '应做过跨跳检查')
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_ENTRY_DISAPPEARED', '合并后的报告')
  assertEqual(validateHandover({ entries: curr, source: EVENTS }).crossChecked, false, '没有 previous 时不到跨跳')
})

console.log('\n== 9. 目标覆盖（抓"丢一条目标"）==')
check('机械可知的 goal 没被任何条目引用 → 警告', () => {
  const r = validateEntries(goodEntries(), makeNorm())
  assertEqual(r.ok, true, '默认只警告')
  const w = assertWarning(r, 'W_GOAL_UNCOVERED', '目标未覆盖')
  assertTrue(w.message.includes('做出一份可用的会话交接插件'), '警告应点名目标：' + w.message)
})
check('requireGoalCoverage=true 时升级为错误', () => {
  const r = validateEntries(goodEntries(), makeNorm(), { requireGoalCoverage: true })
  assertEqual(r.ok, false, '必须不通过')
  assertError(r, 'E_GOAL_UNCOVERED', '目标未覆盖')
})
check('补上 goal 条目后不再警告', () => {
  const list = goodEntries()
  list.push({
    id: 'g1',
    kind: 'goal',
    statement: '做出一份可用的会话交接插件',
    status: 'adopted',
    source: { ref: 'seq-11' },
    blocking: true,
  })
  const r = validateEntries(list, makeNorm(), { requireGoalCoverage: true })
  assertEqual(r.ok, true, '应通过：' + summarizeReport(r))
  assertTrue(!r.warnings.some((x) => x.code === 'W_GOAL_UNCOVERED'), '不该再有目标未覆盖警告')
})
check('故意丢掉那条 goal 条目 → 检出（生成时就抓住"丢一条"）', () => {
  const full = goodEntries()
  full.push({
    id: 'g1',
    kind: 'goal',
    statement: '做出一份可用的会话交接插件',
    status: 'adopted',
    source: { ref: 'seq-11' },
    blocking: true,
  })
  const r = validateEntries(full, makeNorm(), { requireGoalCoverage: true })
  assertEqual(r.ok, true, '带 goal 时应通过')
  const dropped = full.filter((e) => e.id !== 'g1')
  const r2 = validateEntries(dropped, makeNorm(), { requireGoalCoverage: true })
  assertEqual(r2.ok, false, '丢一条必须检出')
  assertError(r2, 'E_GOAL_UNCOVERED', '丢目标')
})
check('同一目标出现在多条 goal/change 事件里不会重复报警', () => {
  const norm = makeNorm()
  norm.goals.push({ seq: 17, turn: 2, operation: 'complete', objective: '做出一份可用的会话交接插件', goalId: 'g1' })
  const list = goodEntries()
  list.push({
    id: 'g1',
    kind: 'goal',
    statement: '做出一份可用的会话交接插件',
    source: { ref: 'seq-17' }, // 引用后一条事件也算覆盖
    blocking: true,
  })
  const r = validateEntries(list, norm, { requireGoalCoverage: true })
  assertEqual(r.ok, true, '应按目标文本合并，不该报错：' + summarizeReport(r))
})

console.log('\n== 10. 报错不生成交接包（断言④）==')
check('有错时 assertValid 抛 HandoffValidationError，并带 report', () => {
  const bad = goodEntries()
  bad[0].statement = '不许删除任何文档'
  const report = validateEntries(bad, EVENTS)
  let threw = null
  try {
    assertValid(report)
  } catch (e) {
    threw = e
  }
  assertTrue(threw !== null, '应抛异常')
  assertTrue(threw instanceof HandoffValidationError, '应是 HandoffValidationError')
  assertEqual(threw.report.ok, false, '异常里应带报告')
  assertTrue(threw.message.includes('E_STATEMENT_NOT_FOUND'), '异常文案应含错误码：' + threw.message)
})
check('全部通过时 assertValid 原样返回报告', () => {
  const report = validateEntries(goodEntries(), EVENTS)
  assertEqual(assertValid(report), report, '应返回同一份报告')
})
check('assertValidHandover 的通过/失败两条路径', () => {
  const okReport = assertValidHandover({ entries: goodEntries(), source: EVENTS })
  assertEqual(okReport.ok, true, '通过路径')
  let threw = null
  try {
    assertValidHandover({ entries: goodEntries().slice(0, 1), source: EVENTS, previousEntries: goodEntries() })
  } catch (e) {
    threw = e
  }
  assertTrue(threw instanceof HandoffValidationError, '失败路径应抛错')
})
check('summarizeReport 说人话（含错误码与计数）', () => {
  const bad = goodEntries()
  delete bad[3].rationale
  const text = summarizeReport(validateEntries(bad, EVENTS))
  assertTrue(text.includes('校验未通过'), '应说明未通过：' + text)
  assertTrue(text.includes('E_REJECTED_OPTION_NO_RATIONALE'), '应含错误码')
  assertTrue(summarizeReport(null).includes('未执行'), 'null 也要能说清楚')
  assertTrue(summarizeReport(validateEntries(goodEntries(), EVENTS)).includes('校验通过'), '通过时要说明')
})

console.log('\n== 11. 真实会话数据（只读，不写盘）==')
const SESSIONS = join(homedir(), '.dsh', 'sessions')
let realNorm = null
let realFile = null
try {
  const files = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name === 'session.v4.jsonl.zstd') files.push(p)
    }
  }
  walk(SESSIONS)
  files.sort((a, b) => statSync(a).size - statSync(b).size)
  for (const p of files.slice(0, 12)) {
    const { events } = readSessionEvents(readFileSync(p))
    const norm = normalizeSession(events)
    const usable =
      norm.userMessages.filter((m) => typeof m.text === 'string' && m.text.length >= 25).length +
      norm.assistantSteps.filter((s) => typeof s.text === 'string' && s.text.length >= 25).length +
      norm.toolResults.filter((r) => typeof r.text === 'string' && r.text.length >= 25).length
    if (usable >= 2 && norm.userMessages.some((m) => typeof m.text === 'string' && m.text.length >= 60)) {
      realNorm = norm
      realFile = p
      break
    }
  }
} catch (err) {
  realNorm = null
}

if (!realNorm) {
  skip('真实会话用例', '没找到可用的本地 v4 会话（' + SESSIONS + '）')
} else {
  console.log('      样本: ' + realFile)
  const realIndex = buildEventIndex(realNorm)
  console.log(
    '      会话事件 ' + realNorm.stats.totalEvents + ' 条，索引记录 ' + realIndex.records.length +
    ' 条，原文 ' + (realIndex.chars / 10000).toFixed(1) + ' 万字'
  )

  const pool = []
  const pushCand = (seq, text) => {
    if (typeof seq !== 'number' || typeof text !== 'string') return
    if (text.length < 25) return
    if (pool.some((c) => c.seq === seq && c.text === text)) return
    pool.push({ seq, text })
  }
  for (const m of realNorm.userMessages) pushCand(m.seq, m.text)
  for (const s of realNorm.assistantSteps) {
    pushCand(s.seq, s.text)
    pushCand(s.seq, s.reasoning)
  }
  for (const r of realNorm.toolResults) pushCand(r.seq, r.text)

  const pick = (() => {
    for (const c of pool) {
      const statement = c.text.slice(0, 30).trim()
      if (statement.length < 10) continue
      const other = pool.find((o) => {
        if (o.seq === c.seq) return false
        const recs = realIndex.byRef.get(makeSeqRef(o.seq)) || []
        return recs.length > 0 && !recs.some((r) => r.text.includes(statement))
      })
      const second = pool.find((o) => o.seq !== c.seq)
      return { statement, seq: c.seq, otherSeq: other ? other.seq : null, second: second ?? null }
    }
    return null
  })()

  if (!pick) {
    skip('真实会话：原文/改字用例', '这个会话里找不到合适的用户原话样本')
  } else {
    check('真实原话做 statement → 校验通过', () => {
      const r = validateEntries(
        [{ id: 'z1', kind: 'constraint', statement: pick.statement, source: { ref: makeSeqRef(pick.seq) }, blocking: true }],
        realNorm
      )
      assertEqual(r.ok, true, '应通过：' + summarizeReport(r))
      assertEqual(r.entries[0].statement.exact, true, '应是精确命中原文')
    })
    check('真实数据上改一个字 → 检出', () => {
      const absent = ['※', '‡', '¤', '⁂', '\u2E80'].find((c) => !realIndex.corpus.text.includes(c))
      assertTrue(absent !== undefined, '找个原文里没有的字符')
      const at = Math.floor(pick.statement.length / 2)
      const mutated = pick.statement.slice(0, at) + absent + pick.statement.slice(at)
      const r = validateEntries(
        [{ id: 'z2', kind: 'constraint', statement: mutated, source: { ref: makeSeqRef(pick.seq) }, blocking: true }],
        realNorm
      )
      assertEqual(r.ok, false, '改一个字必须检出')
      assertError(r, 'E_STATEMENT_NOT_FOUND', '改字')
    })
    if (pick.otherSeq === null) {
      skip('真实会话：出处指错用例', '找不到第二条不含这段原文的用户消息')
    } else {
      check('真实数据上出处指到别的事件 → 检出', () => {
        const r = validateEntries(
          [{ id: 'z3', kind: 'constraint', statement: pick.statement, source: { ref: makeSeqRef(pick.otherSeq) }, blocking: true }],
          realNorm
        )
        assertEqual(r.ok, false, '出处指错必须检出')
        assertError(r, 'E_SOURCE_MISMATCH', '出处指错')
      })
    }
    check('真实数据上故意丢一条 → 跨跳检出', () => {
      const first = {
        id: 'k1',
        kind: 'constraint',
        statement: pick.statement,
        source: { ref: makeSeqRef(pick.seq) },
        blocking: true,
      }
      assertTrue(pick.second !== null, '需要第二段原文')
      const second = {
        id: 'k2',
        kind: 'decision',
        statement: pick.second.text.slice(0, 25).trim(),
        source: { ref: makeSeqRef(pick.second.seq) },
        blocking: false,
      }
      const prev = [first, second]
      const curr = [first]
      const r = validateHandover({ entries: curr, source: realNorm, previousEntries: prev })
      assertEqual(r.ok, false, '丢一条必须检出')
      const e = assertError(r, 'E_ENTRY_DISAPPEARED', '丢一条')
      assertEqual(e.entryId, 'k2', '应点名 k2')
    })
  }
}

console.log('\n== 结果：通过 ' + pass + '，失败 ' + fail + '，跳过 ' + skipped + ' ==')
if (fail > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log('  - ' + f.name + ': ' + f.error)
  process.exit(1)
}
console.log('全部通过 ✓')
