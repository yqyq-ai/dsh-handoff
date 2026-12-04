/**
 * 自测：会话解析器
 *
 * 跑法：node tools/selftest-parser.mjs
 *
 * 验证：
 *   1. 真实会话能正确分拣（用户原话 / 基础设施 / 其它注入 分得清）
 *   2. 工具结果的文字路径正确（data.message.content，写错会全变 0）
 *   3. goal / todo / deliverables / compaction / surfaceOp 都能提取
 *   4. 空事件、缺字段、畸形数据不崩
 *   5. v3 与 v4 都能处理
 *   6. aliveSeqs 还原不超出范围
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  normalizeSession,
  computeAliveSeqs,
  detectVersion,
  textOf,
  INFRA_KINDS,
} from '../src/session-parser.js'
import { readSessionEvents } from '../src/zstd-multiframe.js'

const SESSIONS = join(homedir(), '.dsh', 'sessions')

function collect(root, filename) {
  const out = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name === filename) out.push(p)
    }
  }
  walk(root)
  return out
}

let pass = 0
let fail = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    fail += 1
    failures.push({ name, error: String(err && err.message ? err.message : err) })
    console.log(`  ✗ ${name}\n      ${err && err.message ? err.message : err}`)
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: 期望 ${JSON.stringify(expected)}, 实际 ${JSON.stringify(actual)}`)
}
function assertTrue(cond, label) {
  if (!cond) throw new Error(label)
}

console.log('\n== 1. 纯函数单元测试 ==')

check('textOf 只取 text block', () => {
  const c = [{ type: 'text', text: 'abc' }, { type: 'reasoning', text: 'xyz' }, { type: 'tool-call', arguments: '{}' }]
  assertEqual(textOf(c), 'abc', 'textOf')
})
check('textOf 对非数组返回空串', () => {
  assertEqual(textOf(null), '', 'null')
  assertEqual(textOf(undefined), '', 'undefined')
  assertEqual(textOf('x'), '', 'string')
})
check('INFRA_KINDS 有 7 种', () => {
  assertEqual(INFRA_KINDS.size, 7, '数量')
})

check('空事件数组不崩', () => {
  const r = normalizeSession([])
  assertEqual(r.version, 4, '默认版本')
  assertEqual(r.userMessages.length, 0, '无用户消息')
})
check('detectVersion 能从 session 头读出 v3', () => {
  assertEqual(detectVersion([{ type: 'session', version: 3 }]), 3, 'v3')
  assertEqual(detectVersion([{ type: 'session', version: 4 }]), 4, 'v4')
})
check('畸形事件不崩', () => {
  const r = normalizeSession([null, undefined, {}, { type: 'user/message' }, { type: 'assistant/message' }])
  assertTrue(typeof r === 'object', '应返回对象')
})

console.log('\n== 2. 真实 v4 会话 ==')

const v4Files = collect(SESSIONS, 'session.v4.jsonl.zstd')
v4Files.sort((a, b) => statSync(a).size - statSync(b).size)
const sample4 = v4Files[v4Files.length - 1] // 最大的
console.log(`   样本: ${(statSync(sample4).size / 1024 / 1024).toFixed(1)} MB`)

let norm4 = null
check('能解析并分拣', () => {
  const { events } = readSessionEvents(readFileSync(sample4))
  norm4 = normalizeSession(events)
  assertEqual(norm4.version, 4, '版本')
  assertTrue(norm4.userMessages.length > 0, '应有用户原话')
  console.log(
    `      事件 ${norm4.stats.totalEvents}, ${norm4.turnCount} 轮, ` +
    `用户原话 ${norm4.userMessages.length} 条/${norm4.stats.userChars} 字, ` +
    `基础设施 ${norm4.infraInjection.length} 条/${norm4.stats.infraChars} 字`
  )
})

check('工具结果的文字路径正确（不是全 0）', () => {
  assertTrue(norm4.stats.toolResultChars > 0, `工具结果字符数应 > 0，实际 ${norm4.stats.toolResultChars}`)
  console.log(`      工具调用 ${norm4.stats.toolCallCount}, 结果 ${norm4.stats.toolResultCount}(${norm4.stats.toolResultChars} 字), 失败 ${norm4.stats.failedToolCount}`)
})

check('基础设施注入全部是可丢的 kind', () => {
  for (const m of norm4.infraInjection) {
    assertTrue(INFRA_KINDS.has(m.kind), `意外 kind: ${m.kind}`)
  }
})

check('用户原话与注入不混淆', () => {
  for (const m of norm4.userMessages) assertEqual(m.source, 'user', 'source 应为 user')
})

check('goal / todo / deliverables 提取', () => {
  assertTrue(norm4.goals.length > 0 || norm4.todos.length > 0 || norm4.deliverables.length > 0, '至少应有一样')
  console.log(
    `      goal ${norm4.goals.length}, todo ${norm4.todos.length}, ` +
    `deliverables ${norm4.deliverables.length}, compaction ${norm4.stats.compactionCount}, replace ${norm4.stats.replaceCount}`
  )
})

check('aliveSeqs 不超出事件范围', () => {
  const { events } = readSessionEvents(readFileSync(sample4))
  const { aliveSeqs, deadSeqs } = computeAliveSeqs(events)
  assertTrue(aliveSeqs.size > 0, 'chou应有存活事件')
  const maxSeq = Math.max(...events.map((e) => (typeof e.seq === 'number' ? e.seq : 0)))
  for (const s of aliveSeqs) assertTrue(s <= maxSeq, `存活 seq ${s} 超出最大 ${maxSeq}`)
  console.log(`      存活 ${aliveSeqs.size}, 已替换/剪掉 ${deadSeqs.size}`)
})

check('会话标题能从 session/title 事件读到', () => {
  // 标题不在 session 头里（实测数百个会话的头全都没有 title 字段），
  // 而在 `session/title` 事件的 data.title 里。
  assertTrue(typeof norm4.session.title === 'string', 'title 应是字符串')
  if (norm4.session.titleSeq !== null) {
    console.log(`      标题: "${norm4.session.title.slice(0, 40)}"（seq ${norm4.session.titleSeq}）`)
  } else {
    console.log('      该会话没有 session/title 事件（正常，不是所有会话都有）')
  }
})

check('session 头字段（证明标题不在头里）', () => {
  const { events } = readSessionEvents(readFileSync(sample4))
  const head = events.find((e) => e.type === 'session')
  assertTrue(head !== undefined, '应有 session 头')
  console.log(`      session 头字段: ${Object.keys(head).join(', ')}`)
  assertTrue(!('title' in head), 'session 头不应有 title 字段（这是实测事实）')
})

console.log('\n== 3. v3 老会话（2026-09 那批）==')

const v3Files = collect(SESSIONS, 'session.v3.jsonl.zstd')
console.log(`   找到 ${v3Files.length} 个 v3 文件`)

check('v3 也能解析，结构同 v4', () => {
  assertTrue(v3Files.length > 0, '应有 v3 文件')
  const p = v3Files.sort((a, b) => statSync(b).size - statSync(a).size)[0]
  const { events, badLines } = readSessionEvents(readFileSync(p))
  assertEqual(badLines, 0, 'v3 坏行')
  const r = normalizeSession(events)
  assertEqual(r.version, 3, 'v3 版本')
  assertTrue(r.stats.totalEvents > 0, 'v3 应有事件')
  console.log(
    `      样本 ${(statSync(p).size / 1024).toFixed(0)} KB: 事件 ${r.stats.totalEvents}, ` +
    `用户原话 ${r.userMessages.length}, 工具调用 ${r.stats.toolCallCount}`
  )
})

console.log('\n== 4. 全量冒烟（708 个 v4，只做解析不深入）==')

check('全部 v4 都能解析', () => {
  let ok = 0
  const errs = []
  let totalUser = 0
  let totalToolResults = 0
  for (const p of v4Files) {
    try {
      const { events, badLines } = readSessionEvents(readFileSync(p))
      if (badLines > 0) throw new Error(`坏行 ${badLines}`)
      const r = normalizeSession(events)
      totalUser += r.userMessages.length
      totalToolResults += r.stats.toolResultCount
      ok += 1
    } catch (err) {
      errs.push(`${p} :: ${err && err.message ? err.message : err}`)
    }
  }
  console.log(`      成功 ${ok}/${v4Files.length}，累计用户原话 ${totalUser} 条，工具结果 ${totalToolResults} 条`)
  // 会话文件可能损坏（写到一半断点、磁盘错误、测试残留的假文件）。
  // 容忍极小比例，但把清单打出来；明显异常才判失败。
  const tolerance = Math.max(1, Math.floor(v4Files.length * 0.01))
  if (errs.length > 0) {
    console.log(`      坏文件 ${errs.length} 个（容差 ${tolerance}）：`)
    for (const e of errs.slice(0, 5)) console.log(`        ${e}`)
  }
  if (errs.length > tolerance) throw new Error(`${errs.length} 个失败（超出容差 ${tolerance}），首个：${errs[0]}`)
})

console.log(`\n== 结果：通过 ${pass}，失败 ${fail} ==`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`)
  process.exit(1)
}
console.log('全部通过 ✓')
