/**
 * 自测：AI 精炼纯函数层（src/refine-prompt.js）
 *
 * 跑法：node tools/selftest-refine-prompt.mjs
 *
 * 覆盖分支（任务书要求的 6 条全覆盖）：
 *   ① 正常 JSON 输出解析
 *   ② 围栏 JSON（带 json 标注 / 不带标注 / 前后有废话）
 *   ③ 坏 JSON / 结构不合法（每种错误码都要真的抛出来）
 *   ④ statement 非原文（逐字铁律；仅空白不同要放行）
 *   ⑤ 空批次（空 entries / 空批列表 / 空字符串输出）
 *   ⑥ 多批合并去重（跨批同一条只留一份，且绝不二次总结）
 *
 * 另外两条强断言：
 *   ⑦ 提示词正文与 docs/方案-AI精炼-v2.md 第四章逐字一致（契约，改字就红）
 *   ⑧ statement 回查口径与 src/entry-rules.js validateEntries() 判决一致（交叉验证）
 *
 * 隔离性：全部内存数据；只只读打开 docs/方案-AI精炼-v2.md（不写盘）、
 * 不联网、不碰窗口、不改任何配置。
 */

import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  RefineError,
  REFINE_ENTRY_KINDS,
  REFINE_ENTRY_STATUSES,
  REFINE_PROMPT_LINES,
  buildRefinePrompt,
  parseRefineOutput,
  verifyStatements,
  mergeBatches,
  refineEntryKey,
  refineStripWhitespace,
} from '../src/refine-prompt.js'
import { ENTRY_KINDS, ENTRY_STATUSES, validateEntries } from '../src/entry-rules.js'
import { mergeEntries } from '../src/ai-channel.js'

let pass = 0
let fail = 0
const failures = []

function ok(name, cond, extra) {
  if (cond) {
    pass += 1
  } else {
    fail += 1
    failures.push(name + (extra === undefined ? '' : ' — ' + extra))
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(name, a === e, '实际 ' + a + ' 不等于期望 ' + e)
}

/** 断言某次调用抛出指定 code 的 RefineError。 */
function throwsCode(name, fn, code) {
  try {
    fn()
  } catch (error) {
    ok(name, error instanceof RefineError && error.code === code, '抛的是 ' + (error && error.code ? error.code : String(error)))
    return
  }
  ok(name, false, '没有抛错（期望 ' + code + '）')
}

const FENCE = String.fromCharCode(96, 96, 96)   // 三个反引号，避免源码里出现裸反引号

// ---------------------------------------------------------------------------
// 0. 常量与既有模块一致
// ---------------------------------------------------------------------------

eq('0.1 kind 集合与 entry-rules.js 完全一致', REFINE_ENTRY_KINDS.slice(), ENTRY_KINDS.slice())
eq('0.2 status 集合与 entry-rules.js 完全一致', REFINE_ENTRY_STATUSES.slice(), ENTRY_STATUSES.slice())

// ---------------------------------------------------------------------------
// 7. 提示词：与方案文档第四章逐字一致
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url))
const docPath = join(here, '..', 'docs', '方案-AI精炼-v2.md')

// 方案文档是开发过程记录，含本机信息，**不进开源仓库**（见 .gitignore）。
// 所以：有就做逐字对照；没有就明确跳过这几条，不当作失败。
if (existsSync(docPath)) {
  const docLines = readFileSync(docPath, 'utf8').replace(/\r\n/g, '\n').split('\n')

  // 第四章的代码块：找到第一个以「你是上下文精炼器」开头的行，往下取到下一个围栏为止
  let start = -1
  for (let i = 0; i < docLines.length; i++) {
    if (docLines[i].indexOf('你是上下文精炼器。下面是一段会话素材。') === 0) { start = i; break }
  }
  ok('7.1 能在方案文档里定位到提示词正文起点', start !== -1, '没找到起始行')
  let end = -1
  for (let i = start + 1; i < docLines.length; i++) {
    if (docLines[i].trim() === FENCE) { end = i; break }
  }
  ok('7.2 能在方案文档里定位到提示词正文终点', end > start, '没找到结束围栏')
  const docPromptLines = start >= 0 && end > start ? docLines.slice(start, end) : []
  eq('7.3 提示词正文与文档第四章逐字一致（行数+内容）', REFINE_PROMPT_LINES.slice(), docPromptLines)
} else {
  console.log('（跳过 7.1-7.3：方案文档 docs/方案-AI精炼-v2.md 不在仓库里，这是刻意的隐私决定）')
}
ok('7.4 提示词正文里含铁律那句', REFINE_PROMPT_LINES.join('\n').indexOf('改成自己的话 = 这一条作废') !== -1)

const built = buildRefinePrompt({
  batchText: '[user#1] 不许删除任何文件\n[user#2] 用中文回复',
  batchIndex: 1,
  batchCount: 3,
  sourceTitle: '测试会话',
  suspects: [{ seq: 1, level: 'strong', text: '不许删除任何文件' }],
})
ok('7.5 buildRefinePrompt 返回 system/user/text/messages/meta', ['system', 'user', 'text', 'messages', 'meta'].every((k) => k in built))
eq('7.6 system 就是第四章正文', built.system, REFINE_PROMPT_LINES.join('\n'))
ok('7.7 user 里含批次序号 2/3', built.user.indexOf('第 2 / 3 批') !== -1, built.user.slice(0, 80))
ok('7.8 user 里含来源标题', built.user.indexOf('来源会话：测试会话') !== -1)
ok('7.9 user 里含素材原文', built.user.indexOf('[user#1] 不许删除任何文件') !== -1)
ok('7.10 user 里含疑似约束提示 seq-1', built.user.indexOf('- seq-1 [强]') !== -1)
eq('7.11 messages 两条且角色为 system/user', built.messages.map((m) => m.role), ['system', 'user'])
eq('7.12 messages 的 system 文本等于 built.system', built.messages[0].content[0].text, built.system)
eq('7.13 meta 记下批次信息', built.meta.batchIndex, 1)
throwsCode('7.14 batchText 不是字符串要抛 REFINE_BAD_INPUT', () => buildRefinePrompt({ batchText: 123 }), 'REFINE_BAD_INPUT')

// ---------------------------------------------------------------------------
// 1. 正常 JSON
// ---------------------------------------------------------------------------

const good = JSON.stringify({
  entries: [
    { kind: 'constraint', statement: '不许删除任何文件', rationale: '用户明确要求', blocking: true },
    { kind: 'decision', statement: '用中文回复', status: 'adopted', blocking: false },
  ],
  learnings: ['临时目录也会被检查'],
  pointers: ['src/entry-rules.js:610'],
  nextSteps: ['先跑自测'],
})
const parsedGood = parseRefineOutput(good)
eq('1.1 正常 JSON 解析出 2 条 entries', parsedGood.entries.length, 2)
eq('1.2 第一条 kind/statement 正确', [parsedGood.entries[0].kind, parsedGood.entries[0].statement], ['constraint', '不许删除任何文件'])
eq('1.3 id 被重新分配为 E1/E2（AI 的 id 不可信）', parsedGood.entries.map((e) => e.id), ['E1', 'E2'])
eq('1.4 status 缺省补 adopted', parsedGood.entries[1].status, 'adopted')
eq('1.5 blocking 原样保留', parsedGood.entries.map((e) => e.blocking), [true, false])
eq('1.6 learnings/pointers/nextSteps 抽出来了', [parsedGood.learnings.length, parsedGood.pointers.length, parsedGood.nextSteps.length], [1, 1, 1])
eq('1.7 没给 source 时 ref 留空（绝不编造）', parsedGood.entries[0].source.ref, '')
ok('1.8 没给 rationale 时该字段不存在', !('rationale' in parsedGood.entries[1]))

const withSource = parseRefineOutput(JSON.stringify({
  entries: [{ kind: 'goal', statement: 'x', blocking: false, source: { ref: 'seq-12', established_at: '2026-11-08' } }],
}))
eq('1.9 source 对象被搬过来', withSource.entries[0].source, { ref: 'seq-12', established_at: '2026-11-08' })

const listOfObjects = parseRefineOutput(JSON.stringify({
  entries: [{ kind: 'goal', statement: 'x', blocking: false }],
  learnings: [{ text: '对象形式也要收' }, '纯字符串', '', 42],
}))
eq('1.10 learnings 收对象 text 字段、丢非字符串', listOfObjects.learnings, ['对象形式也要收', '纯字符串'])

// ---------------------------------------------------------------------------
// 2. 围栏 JSON（带标注 / 不带标注 / 前后废话）
// ---------------------------------------------------------------------------

const fencedJson = FENCE + 'json\n' + good + '\n' + FENCE
eq('2.1 带 json 标注的代码围栏能解析', parseRefineOutput(fencedJson).entries.length, 2)

const fencedPlain = FENCE + '\n' + good + '\n' + FENCE
eq('2.2 无语言标注的代码围栏能解析', parseRefineOutput(fencedPlain).entries.length, 2)

const chattery = '好的，我分析完了。下面是结果：\n\n' + fencedJson + '\n\n以上，请查收。'
eq('2.3 围栏加前后废话能解析', parseRefineOutput(chattery).entries.length, 2)

const bareChatty = '思考过程……\n' + good + '\n结束。'
eq('2.4 无围栏但有前后废话能解析', parseRefineOutput(bareChatty).entries.length, 2)

const leadingBlank = '\n\n   \n' + good + '\n\n'
eq('2.5 首尾空白能容忍', parseRefineOutput(leadingBlank).entries.length, 2)

// ---------------------------------------------------------------------------
// 3. 坏 JSON / 结构不合法（每种 code 都要真抛）
// ---------------------------------------------------------------------------

throwsCode('3.1 空字符串 REFINE_EMPTY_OUTPUT', () => parseRefineOutput('   \n  '), 'REFINE_EMPTY_OUTPUT')
throwsCode('3.2 非字符串入参 REFINE_BAD_INPUT', () => parseRefineOutput(null), 'REFINE_BAD_INPUT')
throwsCode('3.3 坏 JSON REFINE_BAD_JSON', () => parseRefineOutput('{ "entries": [ '), 'REFINE_BAD_JSON')
throwsCode('3.4 纯文本没有 JSON REFINE_BAD_JSON', () => parseRefineOutput('我不想输出 JSON'), 'REFINE_BAD_JSON')
throwsCode('3.5 根是数组 REFINE_NOT_OBJECT', () => parseRefineOutput('[1,2,3]'), 'REFINE_NOT_OBJECT')
throwsCode('3.6 entries 缺失 REFINE_BAD_ENTRIES', () => parseRefineOutput('{"learnings":[]}'), 'REFINE_BAD_ENTRIES')
throwsCode('3.7 entries 不是数组 REFINE_BAD_ENTRIES', () => parseRefineOutput('{"entries":{}}'), 'REFINE_BAD_ENTRIES')
throwsCode('3.8 条目不是对象 REFINE_BAD_ENTRY', () => parseRefineOutput('{"entries":["abc"]}'), 'REFINE_BAD_ENTRY')
throwsCode('3.9 kind 不认识 REFINE_BAD_KIND', () => parseRefineOutput('{"entries":[{"kind":"nope","statement":"x","blocking":false}]}'), 'REFINE_BAD_KIND')
throwsCode('3.10 statement 为空 REFINE_BAD_STATEMENT', () => parseRefineOutput('{"entries":[{"kind":"goal","statement":"   ","blocking":false}]}'), 'REFINE_BAD_STATEMENT')
throwsCode('3.11 blocking 缺失 REFINE_BAD_BLOCKING', () => parseRefineOutput('{"entries":[{"kind":"goal","statement":"x"}]}'), 'REFINE_BAD_BLOCKING')
throwsCode('3.12 blocking 写成字符串 REFINE_BAD_BLOCKING', () => parseRefineOutput('{"entries":[{"kind":"goal","statement":"x","blocking":"true"}]}'), 'REFINE_BAD_BLOCKING')
throwsCode('3.13 status 不认识 REFINE_BAD_STATUS', () => parseRefineOutput('{"entries":[{"kind":"goal","statement":"x","blocking":false,"status":"done"}]}'), 'REFINE_BAD_STATUS')
throwsCode('3.14 learnings 不是数组 REFINE_BAD_LIST', () => parseRefineOutput('{"entries":[],"learnings":"a"}'), 'REFINE_BAD_LIST')
throwsCode('3.15 sourceText 不是字符串 REFINE_BAD_SOURCE', () => verifyStatements([], null), 'REFINE_BAD_SOURCE')

// ---------------------------------------------------------------------------
// 4. statement 原文回查（逐字铁律）
// ---------------------------------------------------------------------------

const SRC = [
  '[user#1] 不许删除任何文件，只能归档到 archive 目录',
  '[user#2] 用中文回复，代码保持原样',
  '[user#3] 这条 有 多余  空白',
].join('\n')

const v1 = verifyStatements([
  { kind: 'prohibition', statement: '不许删除任何文件' },
  { kind: 'constraint', statement: '用中文回复' },
], SRC)
eq('4.1 两条原文子串都通过', v1.valid.length, 2)
eq('4.2 精确命中时 exact=true', v1.valid.map((x) => x.exact), [true, true])
eq('4.3 精确命中给出偏移量（不小于 0）', v1.valid.every((x) => x.at >= 0), true)
eq('4.4 没有不通过的条目', v1.invalid.length, 0)

const v2 = verifyStatements([{ kind: 'prohibition', statement: '不许删除文件' }], SRC)
eq('4.5 改了字（删掉「任何」）判为不通过', v2.invalid.length, 1)
eq('4.6 不通过的原因是 statement_not_found', v2.invalid[0].reason, 'statement_not_found')
eq('4.7 不通过的条目同时进 dropped', v2.dropped.length, 1)
eq('4.8 不通过时 valid 为空', v2.valid.length, 0)

const v3 = verifyStatements([{ kind: 'constraint', statement: '用 中文回复' }], SRC)
eq('4.9 只多一个空格仍放行（仅空白不同）', v3.valid.length, 1)
eq('4.10 仅空白不同时 exact=false 且 whitespaceOnly=true', [v3.valid[0].exact, v3.valid[0].whitespaceOnly], [false, true])

const v4 = verifyStatements([{ kind: 'constraint', statement: '用中文答复' }], SRC)
eq('4.11 换同义词不通过（铁律不放行）', v4.invalid.length, 1)

const v5 = verifyStatements([
  { kind: 'constraint', statement: '用中文回复' },
  { kind: 'constraint', statement: '用中文回复' },
], SRC)
eq('4.12 批内重复条目只留第一条', v5.valid.length, 1)
eq('4.13 重复条目进 dropped 且 reason=duplicate', v5.dropped[0].reason, 'duplicate')

const v6 = verifyStatements([{ kind: 'goal', statement: '   ' }], SRC)
eq('4.14 空 statement 进 dropped（reason=empty_statement）', v6.dropped[0].reason, 'empty_statement')

const v7 = verifyStatements([{ kind: 'goal', statement: 'x' }], '')
eq('4.15 空原文时任何 statement 都不通过', v7.invalid.length, 1)

// ---- 交叉验证：判决必须与 entry-rules.js 的校验器一致 ----
const crossCases = [
  { label: '原文子串', statement: '不许删除任何文件' },
  { label: '改字', statement: '不许删除文件' },
  { label: '仅空白不同', statement: '用 中文回复' },
  { label: '换词', statement: '用中文答复' },
]
for (const c of crossCases) {
  const mine = verifyStatements([{ kind: 'constraint', statement: c.statement }], SRC).valid.length === 1
  const report = validateEntries(
    [{ id: 'E1', kind: 'constraint', statement: c.statement, status: 'adopted', source: { ref: 'seq-1' }, blocking: false }],
    [{ seq: 1, text: SRC }]
  )
  const theirs = report.ok === true
  ok('4.16 交叉验证「' + c.label + '」判决与 entry-rules.js 一致（我=' + mine + ' 它=' + theirs + '）', mine === theirs)
}

// ---------------------------------------------------------------------------
// 5. 空批次
// ---------------------------------------------------------------------------

const empty1 = parseRefineOutput('{"entries":[],"learnings":[],"pointers":[],"nextSteps":[]}')
eq('5.1 entries 为空数组是合法的（不是错误）', empty1.entries.length, 0)
eq('5.2 空批次的三个列表都是空数组', [empty1.learnings.length, empty1.pointers.length, empty1.nextSteps.length], [0, 0, 0])

const empty2 = parseRefineOutput('{"entries":[]}')
eq('5.3 只给 entries 时其余字段补空数组', [empty2.learnings.length, empty2.pointers.length, empty2.nextSteps.length], [0, 0, 0])

const mergedEmpty = mergeBatches([])
eq('5.4 mergeBatches 空数组不炸且全空', [mergedEmpty.entries.length, mergedEmpty.learnings.length, mergedEmpty.duplicates.length], [0, 0, 0])
eq('5.5 mergeBatches(null) 不炸', mergeBatches(null).entries.length, 0)
eq('5.6 批次里 entries 缺失时按空处理', mergeBatches([{ batchIndex: 0 }]).entries.length, 0)
const vEmpty = verifyStatements([], SRC)
eq('5.7 verifyStatements 空数组时全空', [vEmpty.valid.length, vEmpty.invalid.length, vEmpty.dropped.length], [0, 0, 0])
eq('5.8 verifyStatements(null, src) 不炸', verifyStatements(null, SRC).valid.length, 0)
eq('5.9 buildRefinePrompt 空 batchText 也能出提示词', buildRefinePrompt({ batchText: '' }).meta.chars, 0)

// ---------------------------------------------------------------------------
// 6. 多批合并去重（只拼接，绝不二次总结）
// ---------------------------------------------------------------------------

const batchA = parseRefineOutput(JSON.stringify({
  entries: [
    { kind: 'prohibition', statement: '不许删除任何文件', rationale: '用户明确要求', blocking: true },
    { kind: 'decision', statement: '用中文回复', blocking: false },
  ],
  learnings: ['临时目录也会被检查'],
  pointers: ['src/entry-rules.js:610'],
  nextSteps: ['先跑自测'],
}))
const batchB = parseRefineOutput(JSON.stringify({
  entries: [
    { kind: 'prohibition', statement: '不许删除任何文件', blocking: true },
    { kind: 'goal', statement: '实现 AI 精炼', blocking: false },
  ],
  learnings: ['临时目录也会被检查', 'CDP 端口会变'],
  pointers: [],
  nextSteps: ['再跑全量回归'],
}))

const merged = mergeBatches([
  { batchIndex: 0, entries: batchA.entries, learnings: batchA.learnings, pointers: batchA.pointers, nextSteps: batchA.nextSteps },
  { batchIndex: 1, entries: batchB.entries, learnings: batchB.learnings, pointers: batchB.pointers, nextSteps: batchB.nextSteps },
])

eq('6.1 跨批去重后 3 条（2+2 去掉 1 条重复）', merged.entries.length, 3)
eq('6.2 顺序保持批内加批间', merged.entries.map((e) => e.statement), ['不许删除任何文件', '用中文回复', '实现 AI 精炼'])
eq('6.3 id 重排为 E1/E2/E3', merged.entries.map((e) => e.id), ['E1', 'E2', 'E3'])
eq('6.4 重复的那条被记进 duplicates（keptFrom=0）', [merged.duplicates.length, merged.duplicates[0].keptFrom], [1, 0])
eq('6.5 statement 一个字都没被改写', merged.entries[0].statement, '不许删除任何文件')
eq('6.6 先出现的 rationale 保留', merged.entries[0].rationale, '用户明确要求')
eq('6.7 learnings 拼接去重（3 条变 2 条）', merged.learnings, ['临时目录也会被检查', 'CDP 端口会变'])
eq('6.8 pointers 只有 A 的一条', merged.pointers, ['src/entry-rules.js:610'])
eq('6.9 nextSteps 拼接去重（两条都在）', merged.nextSteps, ['先跑自测', '再跑全量回归'])
ok('6.10 合并结果每条 statement 都是字符串', merged.entries.every((e) => typeof e.statement === 'string'))

// 只差空白的 statement：去重键相同 ⇒ 视为同一条（但已留的原文不被改写）
const wsPair = mergeBatches([
  { batchIndex: 0, entries: [{ kind: 'constraint', statement: '不许 删除', blocking: false }] },
  { batchIndex: 1, entries: [{ kind: 'constraint', statement: '不许删除', rationale: '后补的', blocking: true }] },
])
eq('6.11 只差空白的 statement 视为同一条（去重键相同）', wsPair.entries.length, 1)
eq('6.12 同一条时后批的 rationale/blocking 补进来，但已留的原文不改写',
  [wsPair.entries[0].statement, wsPair.entries[0].rationale, wsPair.entries[0].blocking], ['不许 删除', '后补的', true])
eq('6.12b 非空白差异的 statement 绝不合并（不缩写、不概括）',
  mergeBatches([
    { batchIndex: 0, entries: [{ kind: 'constraint', statement: '不许删除', blocking: false }] },
    { batchIndex: 1, entries: [{ kind: 'constraint', statement: '不许删除任何文件', blocking: true }] },
  ]).entries.length, 2)

// ---- 交叉验证：与 src/ai-channel.js 的 mergeEntries 逐条对齐 ----
const parityCases = [
  [
    { batchIndex: 0, entries: [{ kind: 'goal', statement: '甲', blocking: false }, { kind: 'constraint', statement: '乙', blocking: true }] },
    { batchIndex: 1, entries: [{ kind: 'goal', statement: '甲', blocking: false }, { kind: 'decision', statement: '丙', blocking: false }] },
  ],
  [
    { batchIndex: 0, entries: [{ kind: 'goal', statement: '同 一句', blocking: false }] },
    { batchIndex: 1, entries: [{ kind: 'goal', statement: '同一句', blocking: false }] },
  ],
  [{ batchIndex: 0, entries: [] }, { batchIndex: 1, entries: [{ kind: 'open_issue', statement: '丁', blocking: false }] }],
]
for (let i = 0; i < parityCases.length; i++) {
  const mine = mergeBatches(parityCases[i])
  const theirs = mergeEntries(parityCases[i])
  const minePairs = mine.entries.map((e) => e.kind + '|' + e.statement)
  const theirPairs = theirs.entries.map((e) => e.kind + '|' + e.statement)
  eq('6.16 第 ' + (i + 1) + ' 组与 ai-channel.js mergeEntries 的条目逐条一致', minePairs, theirPairs)
  eq('6.17 第 ' + (i + 1) + ' 组 duplicates 条数与 mergeEntries 一致', mine.duplicates.length, theirs.duplicates.length)
}

const diffKind = mergeBatches([
  { batchIndex: 0, entries: [{ kind: 'goal', statement: '同一句', blocking: false }] },
  { batchIndex: 1, entries: [{ kind: 'constraint', statement: '同一句', blocking: false }] },
])
eq('6.13 同 statement 不同 kind 不合并', diffKind.entries.length, 2)

eq('6.14 去重键对空白不敏感', refineEntryKey({ kind: 'goal', statement: 'a b' }), refineEntryKey({ kind: 'goal', statement: 'ab' }))
eq('6.15 refineStripWhitespace 与 entry-rules stripWhitespace 同口径', refineStripWhitespace(' 用 中文 \n 回复 '), '用中文回复')

ok('6.16 合并后的每条都有 id/kind/statement/status/source/supersedes/blocking',
  merged.entries.every((e) => typeof e.id === 'string' && typeof e.kind === 'string' &&
    typeof e.statement === 'string' && typeof e.status === 'string' &&
    e.source && typeof e.source.ref === 'string' && Array.isArray(e.supersedes) &&
    (e.blocking === true || e.blocking === false)))

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const total = pass + fail
if (fail === 0) {
  console.log('PASS ' + pass + '/' + total + ' 条断言全部通过')
  process.exit(0)
} else {
  console.log('FAIL ' + fail + '/' + total + ' 条断言未通过：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
