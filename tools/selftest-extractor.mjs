/**
 * 自测：提取器
 *
 * 跑法：node tools/selftest-extractor.mjs
 *
 * 重点验证「误判排除」——这是方案 B 最大的风险点：
 * 词表初筛如果误判太多，反而会污染 AI 的输入。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readSessionEvents } from '../src/zstd-multiframe.js'
import { normalizeSession } from '../src/session-parser.js'
import { extractMaterials, screenConstraints, splitSentences } from '../src/extractor.js'

const SESSIONS = join(homedir(), '.dsh', 'sessions')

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
function assertEqual(a, b, label) {
  if (a !== b) throw new Error(`${label}: 期望 ${JSON.stringify(b)}, 实际 ${JSON.stringify(a)}`)
}
function assertTrue(c, label) {
  if (!c) throw new Error(label)
}

console.log('\n== 1. 切句 ==')
check('中文标点切分', () => {
  const s = splitSentences('第一句。第二句！第三句？')
  assertEqual(s.length, 3, '句数')
  assertEqual(s[0].text, '第一句。', '第一句')
})
check('换行也算切分', () => {
  assertEqual(splitSentences('甲\n乙').length, 2, '句数')
})
check('空文本返回空数组', () => {
  assertEqual(splitSentences('').length, 0, '句数')
})

console.log('\n== 2. 约束初筛（含误判排除）==')

const META = { seq: 1, turn: 1, kind: 'user' }

check('强词能抓到', () => {
  const r = screenConstraints('不许删除任何文件。', META)
  assertEqual(r.length, 1, '句数')
  assertEqual(r[0].level, 'strong', '等级')
})
check('弱词也抓到但标记 weak', () => {
  const r = screenConstraints('这个功能应该早点做。', META)
  assertEqual(r.length, 1, '句数')
  assertEqual(r[0].level, 'weak', '等级')
})
check('「不要紧」不是约束', () => {
  const r = screenConstraints('这个不要紧。', META)
  assertEqual(r.length, 0, '应为 0 句')
})
check('「不要钱」不是约束', () => {
  assertEqual(screenConstraints('这东西不要钱。', META).length, 0, '应为 0 句')
})
check('「不少」不是约束', () => {
  assertEqual(screenConstraints('花了不少时间。', META).length, 0, '应为 0 句')
})
check('「不错」不是约束', () => {
  assertEqual(screenConstraints('效果不错。', META).length, 0, '应为 0 句')
})
check('词表句整句跳过（约束词 ≥4 个）', () => {
  const r = screenConstraints('不许 不准 禁止 严禁 必须 务必 不得 不可', META)
  assertEqual(r.length, 0, '词表句应跳过')
})
check('真约束能穿过词表句判定', () => {
  const r = screenConstraints('不许删除文件，必须备份。', META)
  assertEqual(r.length, 1, '这句只有 2 个词，应保留')
})
check('空文本不崩', () => {
  assertEqual(screenConstraints('', META).length, 0, '空')
  assertEqual(screenConstraints(null, META).length, 0, 'null')
})
check('超长句被截到 500 字', () => {
  const r = screenConstraints('必须' + 'a'.repeat(2000) + '。', META)
  assertTrue(r.length > 0 && r[0].text.length <= 501, `长度 ${r[0]?.text.length}`)
})

console.log('\n== 3. 真实会话提取 ==')

const files = []
;(function walk(dir) {
  let es
  try {
    es = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of es) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name === 'session.v4.jsonl.zstd') files.push(p)
  }
})(SESSIONS)
// 真实会话文件不可能只有几十字节；过小的条目是测试残留或残损文件，不具代表性。
for (let i = files.length - 1; i >= 0; i--) {
  try { if (statSync(files[i]).size < 100) files.splice(i, 1) } catch { files.splice(i, 1) }
}
files.sort((a, b) => statSync(a).size - statSync(b).size)

const sample = files[files.length - 1]
console.log(`   样本: ${(statSync(sample).size / 1024 / 1024).toFixed(1)} MB`)

let mats = null
check('能产出原料包', () => {
  const { events } = readSessionEvents(readFileSync(sample))
  const norm = normalizeSession(events)
  mats = extractMaterials(norm)
  assertTrue(mats.stats.totalEvents > 0, '应有事件')
  console.log(
    `      goal ${mats.stats.goalCount}, todo ${mats.stats.todoItemCount}, ` +
    `deliverables ${mats.stats.deliverableCount}, 失败调用 ${mats.stats.failureCount}`
  )
  console.log(
    `      疑似约束 ${mats.stats.suspectCount} 条（强 ${mats.stats.strongSuspectCount}）` +
    `, 涉及文件 ${mats.touchedFiles.length}, 时间线 ${mats.stats.timelineItems} 项`
  )
  console.log(`      原始文本 ${(mats.stats.rawTextChars / 10000).toFixed(1)} 万字${mats.stats.truncated ? '（已截断）' : ''}`)
})

check('环境状态有工作目录', () => {
  assertTrue(typeof mats.environment.cwd === 'string', 'cwd')
  assertTrue(mats.environment.cwd.length > 0, 'cwd 不应为空')
})

check('涉及文件是从结构化字段取的（不是正则瞎猜）', () => {
  // 路径应当看起来像路径，不该夹带中文句子
  let suspicious = 0
  for (const f of mats.touchedFiles) {
    if (/[，。！？；]/.test(f.path)) suspicious += 1
  }
  assertEqual(suspicious, 0, '不该出现夹带中文标点的"路径"')
})

check('失败的调用带工具名和结果', () => {
  for (const f of mats.failures.slice(0, 5)) {
    assertTrue(typeof f.tool === 'string' && f.tool.length > 0, '失败项应有工具名')
  }
})

check('疑似约束都有出处', () => {
  for (const s of mats.suspects) {
    assertTrue(s.source && typeof s.source.seq === 'number', '应带 seq 出处')
  }
})

console.log('\n== 4. 分批（绝不截断）==')

check('超上限时切成分批，内容一点不丢', () => {
  const { events } = readSessionEvents(readFileSync(sample))
  const norm = normalizeSession(events)
  // 故意设一个很小的上限，逼它分批
  const small = extractMaterials(norm, { maxRawChars: 50000 })
  assertTrue(small.batches.length > 1, `应切成多批，实际 ${small.batches.length} 批`)
  // 关键断言：所有批次拼起来 == rawText，且没有任何内容被丢弃
  const joined = small.batches.map((b) => b.text).join('')
  assertEqual(joined.length, small.rawText.length, '批次拼接长度应等于 rawText')
  assertEqual(small.stats.truncated, false, 'truncated 应永远为 false（不截断）')
  console.log(`      上限 5 万字 → ${small.batches.length} 批，合计 ${(small.rawText.length / 10000).toFixed(1)} 万字（未丢）`)
})

check('批次长度不超过上限（超大单条除外）', () => {
  const { events } = readSessionEvents(readFileSync(sample))
  const norm = normalizeSession(events)
  const limit = 50000
  const r = extractMaterials(norm, { maxRawChars: limit })
  for (const b of r.batches) {
    if (b.oversized) continue // 单条就超限的，单独成批，允许超过
    assertTrue(b.chars <= limit, `批次 ${b.chars} 超过上限 ${limit}`)
  }
  console.log(`      超大单条 ${r.stats.oversizedBatches} 个（单独成批，不切）`)
})

check('不分批时 rawText 是完整内容', () => {
  const { events } = readSessionEvents(readFileSync(sample))
  const norm = normalizeSession(events)
  const r = extractMaterials(norm) // 默认 200 万字上限
  const joined = r.batches.map((b) => b.text).join('')
  assertEqual(joined.length, r.rawText.length, '完整文本一致性')
})

console.log('\n== 5. 全量冒烟（误判率抽样）==')

check('在 30 个会话上跑，统计初筛质量', () => {
  const step = Math.max(1, Math.floor(files.length / 30))
  const picks = files.filter((_, i) => i % step === 0).slice(0, 30)
  let totalSuspects = 0
  let totalStrong = 0
  let totalUser = 0
  let errs = 0
  const samples = []
  for (const p of picks) {
    try {
      const { events } = readSessionEvents(readFileSync(p))
      const norm = normalizeSession(events)
      const m = extractMaterials(norm, { maxRawChars: 100000 })
      totalSuspects += m.stats.suspectCount
      totalStrong += m.stats.strongSuspectCount
      totalUser += norm.userMessages.length
      if (samples.length < 3 && m.suspects.length > 0) {
        samples.push(...m.suspects.slice(0, 2).map((s) => s.text.slice(0, 60)))
      }
    } catch {
      errs += 1
    }
  }
  console.log(`      30 个会话: 用户原话 ${totalUser} 条 → 疑似约束 ${totalSuspects} 条（强 ${totalStrong}），失败 ${errs}`)
  console.log('      初筛样例:')
  for (const s of samples) console.log(`        · ${s}`)
  // 会话文件可能损坏；个别失败不判死，明显异常才失败。
  const tolerance = Math.max(1, Math.floor(picks.length * 0.1))
  if (errs > tolerance) throw new Error(`${errs} 个会话提取失败（超出容差 ${tolerance}）`)
})

console.log(`\n== 结果：通过 ${pass}，失败 ${fail} ==`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`)
  process.exit(1)
}
console.log('全部通过 ✓')
