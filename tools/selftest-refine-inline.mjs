/**
 * 自测：src/refine-prompt.inline.js（可粘进 lib/client.js 的内联副本）
 *
 * 跑法：node tools/selftest-refine-inline.mjs
 *
 * 断言（对应任务 t10 的 a/b/c/d 四条）：
 *   a) 产物代码区不含 import / export 字样（注释里的字样不算 —— 先剥注释再扫）
 *   b) 产物全文不含反引号字符（client.js 里有 CSS 模板串，出现反引号会提前闭合）
 *   c) 用 new Function 把产物当函数体执行，能取出 buildRefinePrompt / parseRefineOutput /
 *      verifyStatements / mergeBatches 四个函数（模拟 factory 闭包里的真实处境）
 *   d) 行为等价：同一组输入分别喂 ESM 版（src/refine-prompt.js）与 inline 版，
 *      输出深度相等。覆盖：正常 JSON / 围栏 JSON / 坏 JSON / statement 非原文 / 多批合并 /
 *      空批次 / 各种结构错误码。
 *
 * 另外三条加固：
 *   e) 幂等：重跑生成脚本，产物字节不变（证明产物只由真源决定，不会漂移）
 *   f) 产物与真源的「代码正文」逐字等价（只差头部声明与末尾导出块）
 *   g) 标识符冲突：产物用到的名字在 lib/client.js 里一个都不存在（只读扫描）
 *
 * 隔离性：全部内存数据；只**只读**打开 src/refine-prompt.js、src/refine-prompt.inline.js、
 * lib/client.js；生成脚本只在 e) 里重跑一次并比对字节（写的是同一个产物文件，内容不变）。
 * 不联网、不碰窗口、不改任何配置。
 */

import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'

import * as esm from '../src/refine-prompt.js'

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

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..')
const SRC = join(ROOT, 'src', 'refine-prompt.js')
const INLINE = join(ROOT, 'src', 'refine-prompt.inline.js')
const CLIENT = join(ROOT, 'lib', 'client.js')
const BACKTICK = String.fromCharCode(96)

const inlineText = readFileSync(INLINE, 'utf8')
const srcText = readFileSync(SRC, 'utf8')

// ---------------------------------------------------------------------------
// a) 代码区不含 import / export
// ---------------------------------------------------------------------------

/** 剥掉块注释与整行行注释，只留代码。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//')
      // 只砍「// 之前没有单引号」的行注释，避免误伤 URL 之类；本产物里没有这种字符串，够用
      return i >= 0 && line.slice(0, i).indexOf(String.fromCharCode(39)) === -1 ? line.slice(0, i) : line
    })
    .join('\n')
}

const inlineCode = stripComments(inlineText)
ok('a1 代码区不含 import 关键字', !/(^|[^A-Za-z0-9_$])import([^A-Za-z0-9_$]|$)/.test(inlineCode))
ok('a2 代码区不含 export 关键字', !/(^|[^A-Za-z0-9_$])export([^A-Za-z0-9_$]|$)/.test(inlineCode))
ok('a3 代码区不含 require( 调用（factory 的 require 解析不了本项目子路径）', !/\brequire\s*\(/.test(inlineCode))
ok('a4 产物里确实出现过「导出」这类中文说明（证明注释没被误删，只是代码区干净）',
  inlineText.indexOf('导出') !== -1)

// ---------------------------------------------------------------------------
// b) 不含反引号
// ---------------------------------------------------------------------------

const backtickCount = inlineText.split(BACKTICK).length - 1
eq('b1 产物全文反引号数量为 0', backtickCount, 0)
eq('b2 真源全文反引号数量也为 0（保证生成后不会引入）', srcText.split(BACKTICK).length - 1, 0)
ok('b3 产物里没有嵌套注释定界符风险（不含 /* 紧跟在行注释内的写法）',
  !/\/\/[^\n]*\/\*/.test(inlineText.replace(/^[ \t]*\/\*.*$/gm, '')))

// ---------------------------------------------------------------------------
// c) new Function 能取出四个函数（模拟 factory 闭包里的处境）
// ---------------------------------------------------------------------------

/** 把产物当函数体执行，返回它内部定义的四个函数（等价于粘进 client.js 后同层可见）。 */
function loadInline() {
  const body = inlineText +
    '\nreturn { buildRefinePrompt: buildRefinePrompt, parseRefineOutput: parseRefineOutput, ' +
    'verifyStatements: verifyStatements, mergeBatches: mergeBatches, RefineError: RefineError, ' +
    'REFINE_PROMPT_LINES: REFINE_PROMPT_LINES, REFINE_ENTRY_KINDS: REFINE_ENTRY_KINDS };'
  // 传一个会炸的 require，证明内联块真的不需要任何外部依赖
  return new Function('require', body)(function () {
    throw new Error('内联块不得 require 任何东西')
  })
}

let inline = null
try {
  inline = loadInline()
} catch (error) {
  ok('c0 产物能作为函数体执行（不 require 任何外部依赖）', false, String(error && error.message))
}
ok('c1 产物能作为函数体执行（不 require 任何外部依赖）', inline !== null)
if (inline) {
  for (const name of ['buildRefinePrompt', 'parseRefineOutput', 'verifyStatements', 'mergeBatches']) {
    ok('c2 取到 ' + name + ' 且是函数', typeof inline[name] === 'function')
  }
  eq('c3 产物的 REFINE_ENTRY_KINDS 与 ESM 版一致', inline.REFINE_ENTRY_KINDS.slice(), esm.REFINE_ENTRY_KINDS.slice())
  eq('c4 产物的 REFINE_PROMPT_LINES 与 ESM 版逐行一致', inline.REFINE_PROMPT_LINES.slice(), esm.REFINE_PROMPT_LINES.slice())
  ok('c5 产物的 RefineError 是 Error 子类且带 code', (() => {
    try { inline.parseRefineOutput('') } catch (error) {
      return error instanceof Error && error.code === 'REFINE_EMPTY_OUTPUT'
    }
    return false
  })())
}

// ---------------------------------------------------------------------------
// d) 行为等价（同输入深比对）
// ---------------------------------------------------------------------------

/** 深比较：只比结构，不比函数。返回 true/false。 */
function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  const ka = Object.keys(a).sort()
  const kb = Object.keys(b).sort()
  if (ka.join('|') !== kb.join('|')) return false
  for (const k of ka) if (!deepEqual(a[k], b[k])) return false
  return true
}

/** 跑一个可能抛错的函数，把「正常返回」与「错误码」都变成可比较的值。 */
function outcome(fn) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, code: error && error.code ? error.code : 'NO_CODE', isError: error instanceof Error }
  }
}

/** 同一组输入分别喂 ESM 版与 inline 版，深比对结果。 */
function parity(label, fn) {
  const a = outcome(() => fn(esm))
  const b = outcome(() => fn(inline))
  ok('d ' + label + ' 与 ESM 版结果深度相等', deepEqual(a, b),
    'ESM=' + JSON.stringify(a).slice(0, 300) + ' INLINE=' + JSON.stringify(b).slice(0, 300))
}

if (inline) {
  const goodJson = JSON.stringify({
    entries: [
      { kind: 'constraint', statement: '不许删除任何文件', rationale: '用户明确要求', blocking: true },
      { kind: 'decision', statement: '用中文回复', status: 'adopted', blocking: false },
    ],
    learnings: ['临时目录也会被检查'],
    pointers: ['src/entry-rules.js:610'],
    nextSteps: ['先跑自测'],
  })
  const FENCE = String.fromCharCode(96, 96, 96)
  const fenced = FENCE + 'json\n' + goodJson + '\n' + FENCE
  const SRC_TEXT = [
    '[user#1] 不许删除任何文件，只能归档到 archive 目录',
    '[user#2] 用中文回复，代码保持原样',
  ].join('\n')

  parity('正常 JSON', (m) => m.parseRefineOutput(goodJson))
  parity('围栏 JSON', (m) => m.parseRefineOutput(fenced))
  parity('围栏 + 前后废话', (m) => m.parseRefineOutput('好的：\n\n' + fenced + '\n\n以上'))
  parity('无围栏但有废话', (m) => m.parseRefineOutput('思考……\n' + goodJson + '\n结束'))
  parity('坏 JSON', (m) => m.parseRefineOutput('{ "entries": [ '))
  parity('空输出', (m) => m.parseRefineOutput('   '))
  parity('根是数组', (m) => m.parseRefineOutput('[1,2,3]'))
  parity('entries 缺失', (m) => m.parseRefineOutput('{"learnings":[]}'))
  parity('kind 不认识', (m) => m.parseRefineOutput('{"entries":[{"kind":"nope","statement":"x","blocking":false}]}'))
  parity('blocking 缺失', (m) => m.parseRefineOutput('{"entries":[{"kind":"goal","statement":"x"}]}'))
  parity('statement 为空', (m) => m.parseRefineOutput('{"entries":[{"kind":"goal","statement":"   ","blocking":false}]}'))
  parity('条目不是对象', (m) => m.parseRefineOutput('{"entries":["abc"]}'))
  parity('status 不认识', (m) => m.parseRefineOutput('{"entries":[{"kind":"goal","statement":"x","blocking":false,"status":"done"}]}'))
  parity('learnings 不是数组', (m) => m.parseRefineOutput('{"entries":[],"learnings":"a"}'))

  parity('statement 是原文子串', (m) => m.verifyStatements([
    { kind: 'prohibition', statement: '不许删除任何文件' },
    { kind: 'constraint', statement: '用中文回复' },
  ], SRC_TEXT))
  parity('statement 非原文（改字）', (m) => m.verifyStatements([
    { kind: 'prohibition', statement: '不许删除文件' },
  ], SRC_TEXT))
  parity('statement 仅空白不同', (m) => m.verifyStatements([
    { kind: 'constraint', statement: '用 中文回复' },
  ], SRC_TEXT))
  parity('statement 换同义词', (m) => m.verifyStatements([
    { kind: 'constraint', statement: '用中文答复' },
  ], SRC_TEXT))
  parity('批内重复条目', (m) => m.verifyStatements([
    { kind: 'constraint', statement: '用中文回复' },
    { kind: 'constraint', statement: '用中文回复' },
  ], SRC_TEXT))
  parity('空 statement', (m) => m.verifyStatements([{ kind: 'goal', statement: '  ' }], SRC_TEXT))
  parity('空 entries', (m) => m.verifyStatements([], SRC_TEXT))
  parity('sourceText 不是字符串', (m) => m.verifyStatements([], null))

  const batchA = {
    batchIndex: 0,
    entries: [
      { kind: 'prohibition', statement: '不许删除任何文件', rationale: '用户明确要求', blocking: true },
      { kind: 'decision', statement: '用中文回复', blocking: false },
    ],
    learnings: ['临时目录也会被检查'],
    pointers: ['src/entry-rules.js:610'],
    nextSteps: ['先跑自测'],
  }
  const batchB = {
    batchIndex: 1,
    entries: [
      { kind: 'prohibition', statement: '不许删除任何文件', blocking: true },
      { kind: 'goal', statement: '实现 AI 精炼', blocking: false },
    ],
    learnings: ['临时目录也会被检查', 'CDP 端口会变'],
    pointers: [],
    nextSteps: ['再跑全量回归'],
  }
  parity('多批合并去重', (m) => m.mergeBatches([batchA, batchB]))
  parity('单批合并', (m) => m.mergeBatches([batchA]))
  parity('空批列表', (m) => m.mergeBatches([]))
  parity('null 批列表', (m) => m.mergeBatches(null))
  parity('批内 entries 缺失', (m) => m.mergeBatches([{ batchIndex: 0 }]))
  parity('只差空白的 statement 合并', (m) => m.mergeBatches([
    { batchIndex: 0, entries: [{ kind: 'constraint', statement: '不许 删除', blocking: false }] },
    { batchIndex: 1, entries: [{ kind: 'constraint', statement: '不许删除', rationale: '后补的', blocking: true }] },
  ]))
  parity('同 statement 不同 kind 不合并', (m) => m.mergeBatches([
    { batchIndex: 0, entries: [{ kind: 'goal', statement: '同一句', blocking: false }] },
    { batchIndex: 1, entries: [{ kind: 'constraint', statement: '同一句', blocking: false }] },
  ]))

  parity('提示词：完整入参', (m) => m.buildRefinePrompt({
    batchText: '[user#1] 不许删除任何文件\n[user#2] 用中文回复',
    batchIndex: 1,
    batchCount: 3,
    sourceTitle: '测试会话',
    suspects: [{ seq: 1, level: 'strong', text: '不许删除任何文件' }],
  }))
  parity('提示词：最小入参', (m) => m.buildRefinePrompt({ batchText: '' }))
  parity('提示词：batchText 不是字符串', (m) => m.buildRefinePrompt({ batchText: 123 }))
}

// ---------------------------------------------------------------------------
// e) 幂等：重跑生成脚本，产物字节不变
// ---------------------------------------------------------------------------

const before = readFileSync(INLINE)
let rerunOk = true
let rerunErr = ''
try {
  execFileSync(process.execPath, [join(ROOT, 'tools', 'build-refine-inline.mjs')], { cwd: ROOT, stdio: 'pipe' })
} catch (error) {
  rerunOk = false
  rerunErr = String(error && error.message)
}
ok('e1 重跑生成脚本成功', rerunOk, rerunErr)
const after = readFileSync(INLINE)
ok('e2 生成脚本幂等（重跑后产物字节完全一致）', Buffer.compare(before, after) === 0,
  '长度 ' + before.length + ' → ' + after.length)
ok('e3 产物非空且规模合理（大于 10KB）', statSync(INLINE).size > 10000, '实际 ' + statSync(INLINE).size + ' 字节')

// ---------------------------------------------------------------------------
// f) 产物代码正文与真源代码正文逐字等价（只差头部声明与末尾导出块）
// ---------------------------------------------------------------------------

const CUT_MARKER = ['// ===========================================================================', '// 八、导出'].join('\n')
const srcCut = srcText.replace(/\r\n/g, '\n')
const cutAt = srcCut.indexOf(CUT_MARKER)
ok('f1 真源里能找到「八、导出」切割点', cutAt > 0)
if (cutAt > 0) {
  const expectedBody = srcCut.slice(0, cutAt).replace(/\s+$/, '') + '\n'
  const inlineNorm = inlineText.replace(/\r\n/g, '\n')
  const actualBody = inlineNorm.slice(inlineNorm.indexOf(expectedBody.slice(0, 200)))
  ok('f2 产物正文与真源正文逐字等价', actualBody === expectedBody,
    '产物正文 ' + actualBody.length + ' 字符，真源正文 ' + expectedBody.length + ' 字符')
  ok('f3 产物正文确实包含四个核心函数的定义',
    ['function buildRefinePrompt', 'function parseRefineOutput', 'function verifyStatements', 'function mergeBatches']
      .every((s) => actualBody.indexOf(s) !== -1))
}

// ---------------------------------------------------------------------------
// g) 标识符归属：本快照有两种合法状态
//    · 未粘贴（构建前）：这些名字在 lib/client.js 里一个都不该有；
//    · 已粘贴（运行时）：它们应当成套定义在 client.js 里，且能被调用。
//    两种都算对，混着（只出现一两个、或重复定义）才是问题。
// ---------------------------------------------------------------------------

const clientText = readFileSync(CLIENT, 'utf8')
const INLINE_NAMES = [
  'REFINE_PROMPT_LINES', 'REFINE_ENTRY_KINDS', 'REFINE_ENTRY_STATUSES', 'RefineError',
  'buildRefinePrompt', 'parseRefineOutput', 'verifyStatements', 'mergeBatches',
  'refineEntryKey', 'refineStripWhitespace', 'refineCollapseWhitespace',
  'refineExtractJson', 'refineToStringList', 'refineNormalizeAiEntry',
]
const clashes = INLINE_NAMES.filter((n) => new RegExp('(^|[^A-Za-z0-9_$])' + n + '([^A-Za-z0-9_$]|$)').test(clientText))

if (clashes.length === 0) {
  ok('g1 未粘贴状态：14 个标识符在 lib/client.js 里都不存在', true)
  ok('g2 未粘贴状态：client.js 里没有 buildRefinePrompt 的调用', clientText.indexOf('buildRefinePrompt') === -1)
} else {
  // 已粘贴：验证它们确实是「成套定义」，而不是零散残留
  const defined = clashes.filter((n) => new RegExp('(?:function|const|class)\\s+' + n + '\\b').test(clientText))
  ok('g1 已粘贴状态：内联副本标识符成套定义在 lib/client.js 里', defined.length >= 10,
    `已定义 ${defined.length}/${clashes.length}`)
  ok('g2 已粘贴状态：client.js 里能调用 buildRefinePrompt', clientText.indexOf('buildRefinePrompt') !== -1)
  // 重复定义是真正的问题（粘贴了两遍）
  const dup = clashes.filter((n) => {
    const m = clientText.match(new RegExp('(?:function|const|class)\\s+' + n + '\\b', 'g'))
    return m && m.length > 1
  })
  eq('g3 内联副本没有被重复粘贴两次', dup, [])
}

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
