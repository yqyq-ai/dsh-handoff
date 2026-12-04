/**
 * 自测：渲染器（固定顺序交接包）
 *
 * 跑法：node tools/selftest-renderer.mjs
 *
 * 重点验证：
 *   ① 顺序是契约：assertSectionOrder 对渲染出的**字符串**逐节核对，乱序/缺节/多节/小节错位都必须报错；
 *   ② 内容多少不改变结构：每一节永远存在，没有内容写「（无）」；
 *   ③ blocking 渲染成「!」开头；statement 逐字；
 *   ④ 校验门：没通过校验的条目根本渲染不出来；
 *   ⑤ 真实会话端到端（只读，不写盘）。
 *
 * 隔离性：除第 6 节**只读**真实会话文件外，全部用内存假数据；不碰窗口、不改配置、不联网。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readSessionEvents } from '../src/zstd-multiframe.js'
import { normalizeSession } from '../src/session-parser.js'
import { extractMaterials } from '../src/extractor.js'
import {
  SECTION_KEYS,
  H2_HEADINGS,
  H2_ORDER,
  BINDING_SUBSECTIONS,
  EMPTY_PLACEHOLDER,
  USER_REQUEST_LEAD,
  RenderError,
  formatLocalTime,
  formatTimeRange,
  renderHandover,
  assertSectionOrder,
  sectionInventory,
} from '../src/renderer.js'
import { makeSeqRef, validateHandover, HandoffValidationError } from '../src/entry-rules.js'

const BT = String.fromCharCode(96)

let pass = 0
let fail = 0
const failures = []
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
function assertEqual(a, b, label) {
  if (a !== b) throw new Error(label + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a))
}
function assertTrue(c, label) {
  if (!c) throw new Error(label)
}
function assertThrows(fn, ctor, label) {
  let threw = null
  try { fn() } catch (e) { threw = e }
  if (threw === null) throw new Error(label + '：应抛异常但没有')
  if (ctor && !(threw instanceof ctor)) throw new Error(label + '：异常类型应是 ' + ctor.name + '，实际 ' + threw.name)
  return threw
}

// ---------------------------------------------------------------------------
// 假数据：规范化会话 → 真跑 extractMaterials → 真跑校验 → 真跑渲染
// （刻意走真实链条，而不是手搓 materials，那样测不出字段名写错）
// ---------------------------------------------------------------------------
const T0 = Date.UTC(2026, 10, 8, 1, 23) // 本地 +8 → 2026-11-08 09:23

function makeNorm(overrides) {
  const base = {
    version: 4,
    session: { id: 's-render-1', cwd: 'C:\\work\\demo', title: '渲染器自测会话', agentPreset: 'desktop' },
    turnCount: 3,
    stepCount: 2,
    timeRange: { start: T0, end: T0 + 2 * 3600 * 1000 },
    userMessages: [
      { seq: 1, turn: 1, text: '把交接包渲染出来。不许删除任何文件，只归档到 D:\\archive。' },
      { seq: 2, turn: 1, text: 'README 用 UTF-8 无 BOM。' },
      { seq: 3, turn: 2, text: '上一版用正则从日志里抽约束，误判太多，这条路不再走。' },
      { seq: 4, turn: 3, text: '交接包结构不能因为内容少就少一节。' },
    ],
    infraInjection: [],
    otherInjection: [],
    assistantSteps: [
      { seq: 5, turn: 1, reasoning: '先定结构再写代码。', text: '先把结构定死，再填内容。' },
      { seq: 6, turn: 2, reasoning: '', text: '结构固定住了，下面做渲染。' },
    ],
    toolCalls: [
      {
        seq: 7,
        turn: 1,
        callId: 'c1',
        name: 'write',
        arguments: '{"file_path":"renderer.js"}',
        parsedArgs: { file_path: 'C:\\work\\demo\\dsh-session-handoff\\src\\renderer.js' },
      },
      {
        seq: 8,
        turn: 2,
        callId: 'c2',
        name: 'write',
        arguments: '{"file_path":"selftest-renderer.mjs"}',
        parsedArgs: { file_path: 'C:\\work\\demo\\dsh-session-handoff\\tools\\selftest-renderer.mjs' },
      },
    ],
    toolResults: [{ seq: 9, callId: 'c1', isError: false, text: 'WROTE', chars: 5 }],
    goals: [
      { seq: 10, turn: 1, operation: 'create', objective: '把交接包按固定顺序渲染出来', goalId: 'g1' },
    ],
    todos: [
      {
        seq: 11,
        turn: 3,
        items: [
          { content: '写渲染器', status: 'completed' },
          { content: '补结构断言', status: 'in_progress' },
        ],
      },
    ],
    deliverables: [
      { seq: 12, turn: 3, files: [{ path: 'C:\\work\\demo\\dsh-session-handoff\\src\\renderer.js', description: '渲染器实现' }] },
    ],
    compactions: [{ seq: 13, kind: 'summary', summaryChars: 10, summary: '压缩摘要', error: null }],
    replaces: [],
    prunes: [],
    turnEnds: [],
    stats: {
      totalEvents: 13,
      replaceCount: 2,
      compactionCount: 1,
      compactionErrorCount: 0,
      toolCallCount: 2,
      toolResultCount: 1,
      failedToolCount: 0,
    },
  }
  return { ...base, ...(overrides ?? {}) }
}

/** 与 makeNorm 的 seq 对得上的条目（全部能过校验）。 */
function makeEntries() {
  return [
    { id: 'g1', kind: 'goal', statement: '把交接包按固定顺序渲染出来', status: 'adopted', source: { ref: 'seq-10' }, blocking: true },
    { id: 'p1', kind: 'prohibition', statement: '不许删除任何文件', status: 'adopted', source: { ref: 'seq-1' }, blocking: true, rationale: '全局硬约束' },
    { id: 'c1', kind: 'constraint', statement: 'README 用 UTF-8 无 BOM', status: 'adopted', source: { ref: 'seq-2' }, blocking: false },
    { id: 'd1', kind: 'decision', statement: '先把结构定死，再填内容', status: 'adopted', source: { ref: 'seq-5' }, blocking: false, rationale: '规则层比 AI 层好验证' },
    { id: 'c2', kind: 'constraint', statement: '交接包结构不能因为内容少就少一节', status: 'adopted', source: { ref: 'seq-4' }, blocking: false },
    { id: 'r1', kind: 'rejected_option', statement: '用正则从日志里抽约束', status: 'rejected', source: { ref: 'seq-3' }, blocking: false, rationale: '误判太多，这条路不再走' },
    { id: 'q1', kind: 'open_issue', statement: '先定结构再写代码', status: 'open', source: { ref: 'seq-5' }, blocking: false, rationale: '倾向先定结构' },
  ]
}

const AI = {
  learnings: ['多帧 zstd 必须自己拆帧', 'data.stream 占助理消息体积 73.7%'],
  landmines: ['不要动 node_modules 里的第三方包'],
  pointers: ['src/renderer.js:1 — 渲染器入口', 'docs/新总纲.md:177 — 渲染格式'],
  commands: ['node tools/selftest-renderer.mjs'],
  nextSteps: ['先跑结构断言', '再跑真实会话回归'],
  openQuestions: [{ question: '超大会话怎么分批', leaning: '按 40 万字切' }, '还有一条只有问题没有倾向'],
  targetForm: '可运行的插件 + 自测全绿',
  scoringRule: '结构断言通过、真实会话跑通',
}

function renderFixture(overrides) {
  const entries = (overrides && overrides.entries) || makeEntries()
  const norm = (overrides && overrides.norm) || makeNorm()
  const mats = (overrides && overrides.materials) || extractMaterials(norm)
  return renderHandover({
    entries,
    source: norm,
    materials: mats,
    ai: (overrides && overrides.ai) || AI,
    userRequest: (overrides && overrides.userRequest !== undefined)
      ? overrides.userRequest
      : '接着把 S6 注入做出来。\n不要重启应用。',
    ...(overrides && overrides.input ? overrides.input : {}),
  }).markdown
}

/** 取某一节的内容（不含标题行，到下一个二级标题为止）。 */
function sectionBody(markdown, heading) {
  const lines = markdown.split('\n')
  const start = lines.findIndex((l) => l === heading)
  if (start < 0) throw new Error('找不到节：' + heading)
  const out = []
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) break
    out.push(lines[i])
  }
  return out.join('\n')
}

const BASE = renderFixture()

console.log('\n== 1. 结构断言：顺序是契约 ==')
check('渲染成功，结构断言通过', () => {
  const r = assertSectionOrder(BASE)
  assertEqual(r.ok, true, '结构断言应通过：' + r.problems.join('；'))
  assertEqual(r.problems.length, 0, '不该有结构问题')
})
check('一级标题只有一个，且是「# 交接包：标题」', () => {
  const inv = sectionInventory(BASE)
  assertEqual(inv.h1.length, 1, '一级标题数量')
  assertTrue(inv.h1[0] === '# 交接包：渲染器自测会话', '一级标题应取会话标题，实际 ' + inv.h1[0])
})
check('七个二级标题的数量与顺序完全等于 H2_ORDER', () => {
  const inv = sectionInventory(BASE)
  assertEqual(inv.h2.length, 7, '二级标题数量')
  assertEqual(inv.h2.join('|'), H2_ORDER.join('|'), '二级标题顺序')
})
check('BINDING RECORD 小节顺序完全等于 BINDING_SUBSECTIONS', () => {
  const inv = sectionInventory(BASE)
  assertEqual(inv.bindingSubsections.join('|'), BINDING_SUBSECTIONS.join('|'), '小节顺序')
  // 任务说明书 §6 点名的五节必须在前
  assertEqual(inv.bindingSubsections.slice(0, 5).join('|'), 'goal|prohibition|constraint|decision|rejected_option', '前五节')
})
check('各节在全文中的位置严格递增（不是只有标题在、顺序却是乱的）', () => {
  const positions = H2_ORDER.map((h) => BASE.indexOf(h))
  for (let i = 0; i < positions.length; i++) {
    assertTrue(positions[i] >= 0, '缺少节：' + H2_ORDER[i])
    if (i > 0) assertTrue(positions[i] > positions[i - 1], '节顺序颠倒了：' + H2_ORDER[i])
  }
})
check('sections 的 key 顺序等于 SECTION_KEYS（含标题与用户追加段）', () => {
  const { sections } = renderHandover({
    entries: makeEntries(),
    source: makeNorm(),
    materials: extractMaterials(makeNorm()),
    ai: AI,
    userRequest: 'x',
  })
  assertEqual(sections.map((s) => s.key).join(','), SECTION_KEYS.join(','), 'key 顺序')
})
check('结尾是 --- 然后是「以下是我对新会话的要求：」再贴用户原文', () => {
  const lines = BASE.split('\n')
  const sep = lines.findIndex((l) => l.trim() === '---')
  assertTrue(sep > 0, '应有分隔线')
  assertEqual(lines[sep + 1].trim(), USER_REQUEST_LEAD, '分隔线后第一行')
  assertTrue(BASE.indexOf('接着把 S6 注入做出来。') > sep, '用户要求应在分隔线之后')
})
check('结构断言能抓「两个二级标题对调」', () => {
  const swapped = BASE
    .replace(H2_HEADINGS.learnings, '## __TMP__')
    .replace(H2_HEADINGS.pointers, H2_HEADINGS.learnings)
    .replace('## __TMP__', H2_HEADINGS.pointers)
  const r = assertSectionOrder(swapped)
  assertEqual(r.ok, false, '对调必须被抓')
  assertTrue(r.problems.some((p) => p.includes('应为')), '应指出顺序错误：' + r.problems.join('；'))
})
check('结构断言能抓「整节缺失」', () => {
  const body = sectionBody(BASE, H2_HEADINGS.pointers)
  const victim = H2_HEADINGS.pointers + '\n' + body
  assertTrue(BASE.includes(victim), '测试前提：要能定位到 POINTERS 整节原文')
  const missing = BASE.replace(victim, '')
  const r = assertSectionOrder(missing)
  assertEqual(r.ok, false, '缺节必须被抓')
  assertTrue(r.problems.some((p) => p.includes('二级标题应有')), '应指出数量不对：' + r.problems.join('；'))
})
check('结构断言能抓「多出一个二级标题」', () => {
  const extra = BASE.replace(H2_HEADINGS.pointers, H2_HEADINGS.pointers + '\n\n## EXTRA\n\n- x\n')
  const r = assertSectionOrder(extra)
  assertEqual(r.ok, false, '多节必须被抓')
})
check('结构断言能抓「BINDING 小节顺序错位」', () => {
  const swapped = BASE.replace('### goal', '### __TMP__').replace('### prohibition', '### goal').replace('### __TMP__', '### prohibition')
  const r = assertSectionOrder(swapped)
  assertEqual(r.ok, false, '小节错位必须被抓')
  assertTrue(r.problems.some((p) => p.includes('BINDING RECORD 小节')), '应指出小节顺序：' + r.problems.join('；'))
})
check('结构断言能抓「缺分隔线 ---」', () => {
  const noSep = BASE.replace('\n---\n', '\n')
  const r = assertSectionOrder(noSep)
  assertEqual(r.ok, false, '缺分隔线必须被抓')
})
check('结构断言能抓「缺用户追加段」', () => {
  const noLead = BASE.replace(USER_REQUEST_LEAD, '（被删掉的引导语）')
  const r = assertSectionOrder(noLead)
  assertEqual(r.ok, false, '缺引导语必须被抓')
})
check('用户追加要求里自带 Markdown 标题，不影响结构断言（那是用户自由文本）', () => {
  const md = renderFixture({ userRequest: '## 我的验收标准\n1. 不要重启应用\n### 附注\n随便写' })
  const r = assertSectionOrder(md)
  assertEqual(r.ok, true, '不该因为用户写了标题就失败：' + r.problems.join('；'))
  assertEqual(r.h2.length, 7, '二级标题仍然只有交接包自己的 7 个')
  assertTrue(md.includes('## 我的验收标准'), '用户原文要逐字保留')
})
check('多行原文（自带标题行）不会冒充交接包的节', () => {
  const norm = makeNorm()
  // 用一段真实原话，内部带换行和一个看起来像标题的行
  norm.userMessages.push({
    seq: 90,
    turn: 3,
    text: '下面是硬性要求：\n## 不许删除文件\n只归档到 D:\\archive。',
  })
  const entries = makeEntries()
  entries.push({
    id: 'c90',
    kind: 'prohibition',
    statement: '下面是硬性要求：\n## 不许删除文件\n只归档到 D:\\archive。',
    status: 'adopted',
    source: { ref: 'seq-90' },
    blocking: true,
  })
  const md = renderFixture({ norm, entries })
  const r = assertSectionOrder(md)
  assertEqual(r.ok, true, '结构应仍然成立：' + r.problems.join('；'))
  assertEqual(r.h2.length, 7, '二级标题仍只有 7 个')
  // 续行必须被缩进，不能顶格冒充标题
  const lines = md.split('\n')
  assertTrue(!lines.some((l) => l.startsWith('## 不许删除文件')), '续行不许顶格')
  assertTrue(lines.some((l) => l.trim() === '## 不许删除文件'), '内容本身要保留')
  // 去掉所有空白后，原文逐字仍在（缩进只动空白，不动文字）
  const squash = (x) => x.replace(/\s+/g, '')
  assertTrue(squash(md).includes(squash(entries[entries.length - 1].statement)), '去掉空白后应逐字保留')
})

console.log('\n== 2. 内容：逐字搬运与固定写法 ==')
check('blocking →「!」开头，非 blocking →「-」开头', () => {
  assertTrue(BASE.includes('! [p1] (adopted) 不许删除任何文件'), 'blocking 条目应「!」开头')
  assertTrue(BASE.includes('! [g1] (adopted) 把交接包按固定顺序渲染出来'), 'goal 也是 blocking')
  assertTrue(BASE.includes('- [c1] (adopted) README 用 UTF-8 无 BOM'), '非 blocking 应「-」开头')
  assertTrue(!BASE.includes('! [c1]'), '不许把非 blocking 写成「!」')
})
check('statement 逐字出现（一个字符都不许改）', () => {
  for (const e of makeEntries()) {
    assertTrue(BASE.includes(e.statement), '缺原文：' + e.statement)
  }
})
check('每条条目都带 source: 出处行', () => {
  for (const e of makeEntries()) {
    assertTrue(BASE.includes('    source: ' + e.source.ref), '缺出处行：' + e.id)
  }
})
check('死路的 rationale 带 ⭐，普通条目的 rationale 不带', () => {
  assertTrue(BASE.includes('    rationale: ⭐ 误判太多，这条路不再走'), '死路 rationale 应带星标')
  assertTrue(BASE.includes('    rationale: 规则层比 AI 层好验证'), '普通 rationale')
  assertTrue(!BASE.includes('rationale: ⭐ 规则层比 AI 层好验证'), '普通条目不该加星标')
})
check('open_issue 进 OPEN QUESTIONS 段，不进 BINDING RECORD 段', () => {
  const binding = sectionBody(BASE, H2_HEADINGS.binding)
  const open = sectionBody(BASE, H2_HEADINGS.openQuestions)
  assertTrue(!binding.includes('[q1]'), '未决问题不该出现在约束区')
  assertTrue(open.includes('- [q1] (open) 先定结构再写代码'), '未决问题应在 OPEN QUESTIONS')
  assertTrue(open.includes('    current_tendency: 倾向先定结构'), '应带当前倾向')
})
check('TASK 三行齐全，goal 取 goal 条目原文', () => {
  const task = sectionBody(BASE, H2_HEADINGS.task)
  assertTrue(task.startsWith('goal: 把交接包按固定顺序渲染出来'), 'goal 行')
  assertTrue(task.includes('target_form: 可运行的插件 + 自测全绿'), 'target_form 行')
  assertTrue(task.includes('scoring_rule: 结构断言通过、真实会话跑通'), 'scoring_rule 行')
})
check('没给 target_form / scoring_rule 时如实写「（未记录）」而不是瞎编', () => {
  const md = renderFixture({ ai: { learnings: ['x'] } })
  assertTrue(md.includes('target_form: （未记录）'), 'target_form 占位')
  assertTrue(md.includes('scoring_rule: （未记录）'), 'scoring_rule 占位')
})
check('STATE OF PLAY 有工作目录（反引号包住）、时间、轮次、事件数', () => {
  const sop = sectionBody(BASE, H2_HEADINGS.stateOfPlay)
  assertTrue(sop.includes('- 工作目录：' + BT + 'C:\\work\\demo' + BT), '工作目录行')
  assertTrue(/- 会话时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2} ~ \d{2}:\d{2}/.test(sop), '同一天应只写一次日期')
  assertTrue(sop.includes('- 轮次：3 轮'), '轮次')
  assertTrue(sop.includes('- 事件：13 条'), '事件数')
})
check('涉及文件按次数排序、路径带反引号、带次数', () => {
  const sop = sectionBody(BASE, H2_HEADINGS.stateOfPlay)
  assertTrue(sop.includes('- 涉及文件（按出现次数排序，最多 80 个）：'), '段头')
  assertTrue(sop.includes('  - ' + BT + 'C:\\work\\demo\\dsh-session-handoff\\src\\renderer.js' + BT + '（1 次）'), '文件行')
  assertTrue(sop.includes('selftest-renderer.mjs' + BT + '（1 次）'), '第二个文件行')
})
check('options.maxFiles 生效（段头与列表一致）', () => {
  const md = renderFixture({ input: { options: { maxFiles: 1 } } })
  const sop = sectionBody(md, H2_HEADINGS.stateOfPlay)
  assertTrue(sop.includes('最多 1 个'), '段头应写 1')
  const listed = sop.split('\n').filter((l) => l.startsWith('  - ') && l.includes(' 次）'))
  assertEqual(listed.length, 1, '只应列 1 个文件')
})
check('已完成/未完成来自任务清单，✅ / ⬜ 前缀', () => {
  const sop = sectionBody(BASE, H2_HEADINGS.stateOfPlay)
  assertTrue(sop.includes('- **已完成**（来自任务清单）：'), '已完成段头')
  assertTrue(sop.includes('  - ✅ 写渲染器'), '✅ 行')
  assertTrue(sop.includes('  - ⬜ 补结构断言（in_progress）'), '⬜ 行')
})
check('没有任务清单时如实写「无任务清单记录」并摘录最后几条回复', () => {
  const norm = makeNorm({ todos: [] })
  const md = renderFixture({ norm })
  const sop = sectionBody(md, H2_HEADINGS.stateOfPlay)
  assertTrue(sop.includes('- 任务清单：无任务清单记录'), '应如实写没有')
  assertTrue(sop.includes('- 最后几条回复的结尾（自动摘录，未经判断）：'), '摘录段头')
  assertTrue(sop.includes('结构固定住了，下面做渲染。'), '应摘到最后的回复')
})
check('上下文压缩情况与已产出文件', () => {
  const sop = sectionBody(BASE, H2_HEADINGS.stateOfPlay)
  assertTrue(sop.includes('- 上下文压缩：发生过 2 次整段替换 / 1 次摘要 / 0 次失败'), '压缩行')
  assertTrue(sop.includes('- 已产出的文件（deliverables）：'), '产出段头')
  assertTrue(sop.includes('  - ' + BT + 'C:\\work\\demo\\dsh-session-handoff\\src\\renderer.js' + BT + ' — 渲染器实现'), '产出文件行')
})
check('LEARNINGS 三组齐全', () => {
  const lea = sectionBody(BASE, H2_HEADINGS.learnings)
  assertTrue(lea.includes('- 非显然的发现：'), '第一组')
  assertTrue(lea.includes('  - 多帧 zstd 必须自己拆帧'), '发现内容')
  assertTrue(lea.includes('- 已排除的死路及原因：'), '第二组')
  assertTrue(lea.includes('- 别碰的区域：'), '第三组')
  assertTrue(lea.includes('  - 不要动 node_modules 里的第三方包'), '雷区内容')
})
check('AI 没给死路时，自动从 rejected_option 条目生成速查行', () => {
  const md = renderFixture({ ai: { learnings: ['只有发现'] } })
  const lea = sectionBody(md, H2_HEADINGS.learnings)
  assertTrue(lea.includes('[r1] 用正则从日志里抽约束 — 原因：误判太多，这条路不再走'), '应从条目录出死路：' + lea)
})
check('POINTERS 两组齐全', () => {
  const ptr = sectionBody(BASE, H2_HEADINGS.pointers)
  assertTrue(ptr.includes('- 关键锚点：'), '锚点组')
  assertTrue(ptr.includes('  - src/renderer.js:1 — 渲染器入口'), '锚点内容')
  assertTrue(ptr.includes('- 可复现命令：'), '命令组')
  assertTrue(ptr.includes('  - node tools/selftest-renderer.mjs'), '命令内容')
})
check('NEXT STEPS 编号且标题自带「以下只是建议」', () => {
  const nxt = sectionBody(BASE, H2_HEADINGS.nextSteps)
  assertTrue(nxt.includes('1. 先跑结构断言'), '第 1 条')
  assertTrue(nxt.includes('2. 再跑真实会话回归'), '第 2 条')
  assertTrue(H2_HEADINGS.nextSteps.includes('以下只是建议，你可以改'), '标题要标明建议')
})
check('NEXT STEPS 为空时写「（无）」，不许少一节', () => {
  const md = renderFixture({ ai: { learnings: ['x'] } })
  const nxt = sectionBody(md, H2_HEADINGS.nextSteps)
  assertEqual(nxt.trim(), EMPTY_PLACEHOLDER, '应为占位')
  assertEqual(assertSectionOrder(md).ok, true, '结构仍应完整')
})
check('OPEN QUESTIONS 同时支持条目与 AI 给的两种形态', () => {
  const open = sectionBody(BASE, H2_HEADINGS.openQuestions)
  assertTrue(open.includes('- 问题：超大会话怎么分批 ｜ 当前倾向：按 40 万字切'), '对象形态')
  assertTrue(open.includes('- 还有一条只有问题没有倾向'), '字符串形态')
})
check('用户追加要求逐字贴在最末（多行原样）', () => {
  const tail = BASE.slice(BASE.indexOf('---'))
  assertTrue(tail.includes('接着把 S6 注入做出来。\n不要重启应用。'), '多行原文应原样保留：' + JSON.stringify(tail.slice(-80)))
})
check('用户没写追加要求时也要有这一段（占位）', () => {
  const md = renderFixture({ userRequest: '' })
  assertTrue(md.includes('---\n以下是我对新会话的要求：\n（用户本次没有写追加要求）'), '应有占位：' + JSON.stringify(md.slice(-60)))
  assertEqual(assertSectionOrder(md).ok, true, '结构仍完整')
})
check('最小包（只有 1 条条目）结构仍完整、其余全是占位', () => {
  const norm = makeNorm({ todos: [], deliverables: [], compactions: [] })
  const md = renderFixture({
    norm,
    entries: [{ id: 'c1', kind: 'constraint', statement: 'README 用 UTF-8 无 BOM', status: 'adopted', source: { ref: 'seq-2' }, blocking: false }],
    ai: {},
    userRequest: undefined,
  })
  const r = assertSectionOrder(md)
  assertEqual(r.ok, true, '结构应完整：' + r.problems.join('；'))
  assertEqual(r.h2.length, 7, '七个二级标题都要在')
  for (const kind of ['decision', 'rejected_option', 'tool_schema', 'permission']) {
    assertTrue(sectionBody(md, H2_HEADINGS.binding).includes('### ' + kind + '\n' + EMPTY_PLACEHOLDER), '空小节应写占位：' + kind)
  }
})
check('superseded 条目要写清「由谁顶替」，不能静静躺着当有效约束', () => {
  const entries = makeEntries()
  entries[2].status = 'superseded' // c1
  entries.push({
    id: 'c9',
    kind: 'constraint',
    // 顶替条目必须也是原文（只追加铁律：新条目照旧走同一条校验），这里重述同一句话
    statement: 'README 用 UTF-8 无 BOM',
    status: 'adopted',
    supersedes: ['c1'],
    source: { ref: 'seq-2' },
    blocking: false,
    rationale: '把说法固定下来',
  })
  const md = renderFixture({ entries })
  assertTrue(md.includes('[c1] (superseded ⇢ 由 c9 顶替)'), '应写清顶替关系：' + sectionBody(md, H2_HEADINGS.binding).slice(0, 400))
})
check('幂等：同样输入渲染两次，输出逐字节相同', () => {
  const a = renderFixture()
  const b = renderFixture()
  assertEqual(a, b, '两次渲染应完全一致')
})
check('只用 LF、结尾恰好一个换行、无空行堆叠', () => {
  assertTrue(!BASE.includes('\r'), '不许有 CR')
  assertEqual(BASE.endsWith('\n'), true, '应以换行结尾')
  assertTrue(!BASE.endsWith('\n\n'), '结尾只许一个换行')
  assertTrue(!BASE.includes('\n\n\n'), '不许出现连续空行')
})
check('没有 undefined / [object Object] / NaN 漏进正文', () => {
  for (const bad of ['undefined', '[object Object]', 'NaN']) {
    assertTrue(!BASE.includes(bad), '正文里出现了 ' + bad)
  }
})

console.log('\n== 3. 校验门：没通过校验就渲染不出来 ==')
check('条目未通过校验 → 抛 HandoffValidationError（不是 RenderError，便于 UI 分类）', () => {
  const bad = makeEntries()
  bad[0].statement = bad[0].statement.replace('交接包', '交接袋')
  const err = assertThrows(
    () => renderHandover({ entries: bad, source: makeNorm(), materials: extractMaterials(makeNorm()) }),
    HandoffValidationError,
    '改字后'
  )
  assertEqual(err.report.ok, false, '异常里应带未通过的报告')
  assertTrue(err.message.includes('E_STATEMENT_NOT_FOUND'), '应说明原因：' + err.message.slice(0, 120))
})
check('既没 report 也没 source → RenderError（不许绕过校验）', () => {
  assertThrows(
    () => renderHandover({ entries: makeEntries(), materials: extractMaterials(makeNorm()) }),
    RenderError,
    '缺校验输入'
  )
})
check('缺 materials → RenderError（STATE OF PLAY 不能瞎写）', () => {
  assertThrows(
    () => renderHandover({ entries: makeEntries(), source: makeNorm() }),
    RenderError,
    '缺原料包'
  )
})
check('明确传入已通过的 report 时以它为准（校验责任在调用方）', () => {
  const bad = makeEntries()
  bad[0].statement = '这句话原文里没有'
  const out = renderHandover({
    entries: bad,
    source: makeNorm(),
    report: { ok: true, entryCount: 7, errors: [], warnings: [] },
    materials: extractMaterials(makeNorm()),
  })
  assertTrue(out.markdown.includes('这句话原文里没有'), '以 report 为准，照常渲染')
})
check('数据源是原始事件数组时也能渲染（标题回落到占位，不报错）', () => {
  const rawEvents = [
    { type: 'session', seq: 1, version: 4, id: 's-raw', cwd: 'C:\\work\\demo', createdAt: T0 },
    {
      type: 'user/message',
      seq: 2,
      data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '原始数组形态也要能渲染。' }] },
    },
    {
      type: 'user/message',
      seq: 3,
      data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '这条用来凑第二条原文。' }] },
    },
  ]
  const rawNorm = normalizeSession(rawEvents)
  const rawMats = extractMaterials(rawNorm)
  // 注意：rawEvents 这条路没有 session/title 事件，标题必须如实回落
  const out = renderHandover({
    entries: [{ id: 'c1', kind: 'constraint', statement: '原始数组形态也要能渲染', status: 'adopted', source: { ref: 'seq-2' }, blocking: false }],
    source: rawEvents,
    materials: rawMats,
  })
  assertTrue(out.markdown.startsWith('# 交接包：'), '应有标题行')
  assertEqual(assertSectionOrder(out.markdown).ok, true, '结构应完整')
  assertTrue(out.markdown.includes('原始数组形态也要能渲染'), '原文应逐字出现')
})
check('时间工具：同一天省略日期、跨天写两个日期、坏输入给 null', () => {
  const a = Date.UTC(2026, 10, 8, 1, 23)
  assertTrue(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} ~ \d{2}:\d{2}/.test(formatTimeRange(a, a + 3600 * 1000)), '同一天')
  const crossDay = formatTimeRange(a, a + 25 * 3600 * 1000)
  assertEqual((crossDay.match(/\d{4}-\d{2}-\d{2}/g) || []).length, 2, '跨天应有两个日期：' + crossDay)
  assertEqual(formatLocalTime('not-a-number'), null, '坏输入')
  assertEqual(formatTimeRange(null, null), null, '都为 null')
})

console.log('\n== 4. 真实会话端到端（只读，不写盘）==')
const SESSIONS = join(homedir(), '.dsh', 'sessions')
let real = null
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
  for (const p of files.slice(0, 40)) {
    const { events } = readSessionEvents(readFileSync(p))
    const norm = normalizeSession(events)
    const mats = extractMaterials(norm)
    const pool = []
    for (const m of norm.userMessages) if (m.text.trim().length >= 20) pool.push({ seq: m.seq, text: m.text })
    for (const s of norm.assistantSteps) {
      if (s.text.trim().length >= 20) pool.push({ seq: s.seq, text: s.text })
      if (s.reasoning.trim().length >= 20) pool.push({ seq: s.seq, text: s.reasoning })
    }
    if (pool.length >= 3) {
      // 优先挑「有涉及文件」的样本，这样 STATE OF PLAY 的文件清单能在真实数据上验到
      if (mats.touchedFiles.length > 0) {
        real = { file: p, norm, mats, pool }
        break
      }
      if (!real) real = { file: p, norm, mats, pool }
    }
  }
} catch (err) {
  real = null
}

if (!real) {
  console.log('  ⤼ SKIP 真实会话用例：没找到可用的本地 v4 会话（' + SESSIONS + '）')
} else {
  console.log('      样本: ' + real.file)
  console.log(
    '      事件 ' + real.norm.stats.totalEvents + ' 条，涉及文件 ' + real.mats.touchedFiles.length +
    ' 个，标题 ' + JSON.stringify(real.norm.session.title)
  )

  const pick = (i) => {
    const c = real.pool[i]
    return { seq: c.seq, statement: c.text.slice(0, 30).trim() }
  }
  const p0 = pick(0)
  const p1 = pick(1)
  const p2 = pick(2)
  const realEntries = [
    { id: 'g1', kind: 'goal', statement: p0.statement, status: 'adopted', source: { ref: makeSeqRef(p0.seq) }, blocking: true },
    { id: 'p1', kind: 'prohibition', statement: p1.statement, status: 'adopted', source: { ref: makeSeqRef(p1.seq) }, blocking: true, rationale: '用户/会话里明确要求' },
    { id: 'r1', kind: 'rejected_option', statement: p2.statement, status: 'rejected', source: { ref: makeSeqRef(p2.seq) }, blocking: false, rationale: '实测失败，不再尝试' },
  ]

  let realMd = null
  check('真实会话：校验 → 渲染 → 结构断言全部通过', () => {
    realMd = renderHandover({
      entries: realEntries,
      source: real.norm,
      materials: real.mats,
      ai: { learnings: ['真实会话上的抽查'], nextSteps: ['读 renderer.js 再改'] },
      userRequest: '接着往下做。',
    }).markdown
    const r = assertSectionOrder(realMd)
    assertEqual(r.ok, true, '结构断言应通过：' + r.problems.join('；'))
    assertEqual(r.h2.length, 7, '七个二级标题')
  })
  check('真实会话：statement 逐字出现在交接包里（多行原文按行缩进，文字不变）', () => {
    const squash = (x) => x.replace(/\s+/g, '')
    for (const e of realEntries) {
      const okExact = realMd.includes(e.statement)
      const okSquashed = squash(realMd).includes(squash(e.statement))
      assertTrue(okExact || okSquashed, '缺原文：' + e.statement)
      if (!e.statement.includes('\n')) assertTrue(okExact, '单行原文必须逐字原样出现：' + e.statement)
    }
  })
  check('真实会话：STATE OF PLAY 记录真实工作目录与涉及文件', () => {
    const sop = sectionBody(realMd, H2_HEADINGS.stateOfPlay)
    if (real.mats.environment.cwd) {
      assertTrue(sop.includes(BT + real.mats.environment.cwd + BT), '应记录工作目录：' + sop.slice(0, 300))
    }
    const firstFile = real.mats.touchedFiles[0]
    if (firstFile) {
      assertTrue(sop.includes(BT + firstFile.path + BT), '应列出涉及文件')
    }
  })
  check('真实会话：改一个字就渲染不出来（校验门在真实数据上也生效）', () => {
    const bad = realEntries.map((e) => ({ ...e }))
    bad[0].statement = bad[0].statement + '※'
    assertThrows(
      () => renderHandover({ entries: bad, source: real.norm, materials: real.mats }),
      HandoffValidationError,
      '真实数据改字'
    )
  })
}

console.log('\n== 结果：通过 ' + pass + '，失败 ' + fail + ' ==')
if (fail > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log('  - ' + f.name + ': ' + f.error)
  process.exit(1)
}
console.log('全部通过 ✓')
