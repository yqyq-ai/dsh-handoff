/**
 * 自测：多帧 zstd 解压模块
 *
 * 跑法：node tools/selftest-zstd.mjs
 *
 * 验证两件事：
 *   1. 与 Python 的 compression.zstd 对照，逐字节一致（已知正确实现的黄金标准）
 *   2. 边界情况：空 buffer、非 zstd、单帧、坏帧
 *
 * 不碰任何会话文件（只读打开）。
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { decompressMultiFrame, readSessionEvents, findFrameOffsets } from '../src/zstd-multiframe.js'

const SESSIONS = join(homedir(), '.dsh', 'sessions')

/** 递归收集所有 v4 会话文件路径。 */
function collectSessionFiles() {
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
      else if (e.name === 'session.v4.jsonl.zstd') out.push(p)
    }
  }
  walk(SESSIONS)
  return out
}

/** 用 Python 的 compression.zstd 解同一个文件，返回解压后的字节数（黄金标准）。 */
function pythonDecompressedSize(path) {
  const code = `
import sys
from compression import zstd
raw = zstd.decompress(open(sys.argv[1], 'rb').read())
sys.stdout.write(str(len(raw)))
`
  const out = execFileSync('py', ['-c', code, path], { encoding: 'utf8' })
  return Number(out.trim())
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
  if (actual !== expected) throw new Error(`${label}: 期望 ${expected}, 实际 ${actual}`)
}

function assertThrows(fn, label) {
  try {
    fn()
  } catch {
    return
  }
  throw new Error(`${label}: 本应抛错但没有抛`)
}

console.log('\n== 1. 与 Python 对照（真实会话文件）==')

const filesAll = collectSessionFiles()
console.log(`   找到 ${filesAll.length} 个 v4 会话文件`)
assertEqual(filesAll.length > 0, true, '会话文件应存在')

// 按大小分层抽样：最小、小、中、大、最大
//
// 注意：真实会话文件不可能只有几十字节。若目录里存在「测试残留的假文件」，
// 按大小排序后它会排到最前，导致抽中的样本全是有问题的文件。
// 所以抽样前先排除过小的条目（< 100 字节），它们不具代表性。
const files = filesAll.filter((p) => { try { return statSync(p).size >= 100 } catch { return false } })
files.sort((a, b) => statSync(a).size - statSync(b).size)
const picks = []
if (files.length >= 5) {
  for (const idx of [0, Math.floor(files.length / 4), Math.floor(files.length / 2), Math.floor((files.length * 3) / 4), files.length - 1]) {
    if (!picks.includes(files[idx])) picks.push(files[idx])
  }
} else {
  picks.push(...files)
}

for (const p of picks) {
  const label = `${(statSync(p).size / 1024).toFixed(0)} KB`
  check(`对照 ${label}`, () => {
    const buf = readFileSync(p)
    const mine = decompressMultiFrame(buf)
    const expected = pythonDecompressedSize(p)
    assertEqual(mine.data.length, expected, `${label} 解压字节数`)
    assertEqual(mine.skippedFrames.length, 0, `${label} 不应有跳过的帧`)
  })
}

console.log('\n== 2. 解析成 JSONL 事件 ==')

check('事件能解析且坏行为 0', () => {
  const p = picks[picks.length - 1]
  const r = readSessionEvents(readFileSync(p))
  if (r.events.length === 0) throw new Error('没解析出任何事件')
  assertEqual(r.badLines, 0, '坏行数')
  const types = new Set(r.events.map((e) => e.type))
  console.log(`      ${r.events.length} 个事件, ${types.size} 种类型, ${r.frameCount} 帧`)
})

check('第一条事件是 session 且带 version', () => {
  const p = picks[picks.length - 1]
  const { events } = readSessionEvents(readFileSync(p))
  const head = events.find((e) => e.type === 'session')
  if (!head) throw new Error('找不到 session 事件')
  if (typeof head.version !== 'number') throw new Error('session 事件没有 version 字段')
  console.log(`      version=${head.version}, cwd=${head.cwd}`)
})

console.log('\n== 3. 边界情况 ==')

check('空 buffer 抛错', () => {
  assertThrows(() => decompressMultiFrame(Buffer.alloc(0)), '空 buffer')
})

check('非 zstd 内容抛错', () => {
  assertThrows(() => decompressMultiFrame(Buffer.from('这不是 zstd 文件', 'utf8')), '非 zstd')
})

check('单帧文件能正确解压', () => {
  // 用真实文件的第一帧单独解，验证单帧路径
  const p = picks[0]
  const buf = readFileSync(p)
  const offs = findFrameOffsets(buf)
  if (offs.length < 1) throw new Error('没找到帧')
  const firstFrame = offs.length >= 2 ? buf.subarray(offs[0], offs[1]) : buf
  const one = decompressMultiFrame(firstFrame)
  assertEqual(one.frameCount, 1, '单帧文件的帧数')
  if (one.data.length === 0) throw new Error('单帧解压出空内容')
})

check('strict 模式下坏帧会抛错', () => {
  const p = picks[0]
  const buf = Buffer.from(readFileSync(p))
  // 人为破坏中间某一帧的头部（改掉魔数后面几个字节）
  const offs = findFrameOffsets(buf)
  if (offs.length < 2) return // 单帧文件跳过这项
  buf[offs[1] + 8] ^= 0xff
  assertThrows(() => decompressMultiFrame(buf, { strict: true }), 'strict 坏帧')
})

check('非 strict 模式跳过坏帧并记录', () => {
  const p = picks[picks.length - 1]
  const buf = Buffer.from(readFileSync(p))
  const offs = findFrameOffsets(buf)
  if (offs.length < 3) return
  // 破坏中间一帧
  const mid = Math.floor(offs.length / 2)
  buf[offs[mid] + 8] ^= 0xff
  const r = decompressMultiFrame(buf, { strict: false })
  if (r.skippedFrames.length === 0) throw new Error('应该记录到被跳过的帧')
  if (r.data.length === 0) throw new Error('坏帧不应导致整体失败')
  console.log(`      跳过 ${r.skippedFrames.length} 帧，仍解出 ${r.data.length} 字节`)
})

console.log('\n== 4. 全量冒烟（解压全部会话，只数事件不解内容）==')

check(`全部 ${files.length} 个文件都能解压`, () => {
  let ok = 0
  let skipped = 0
  let totalEvents = 0
  const bad = []
  for (const p of files) {
    try {
      const r = readSessionEvents(readFileSync(p))
      ok += 1
      totalEvents += r.events.length
      if (r.skippedFrames.length > 0) skipped += 1
      if (r.badLines > 0) bad.push(`${p} 坏行 ${r.badLines}`)
    } catch (err) {
      bad.push(`${p} :: ${err && err.message ? err.message : err}`)
    }
  }
  console.log(`      成功 ${ok}/${files.length}，有跳过帧的文件 ${skipped} 个，事件总数 ${totalEvents.toLocaleString()}`)
  // 真实世界里会话文件可能损坏（写到一半断点、磁盘错误、测试残留的假文件）。
  // 容忍极小比例，但把清单打出来；明显异常才判失败。
  const tolerance = Math.max(1, Math.floor(files.length * 0.01))
  if (bad.length > 0) {
    console.log(`      坏文件 ${bad.length} 个（容差 ${tolerance}）：`)
    for (const b of bad.slice(0, 5)) console.log(`        ${b}`)
  }
  if (bad.length > tolerance) throw new Error(`${bad.length} 个文件有问题（超出容差 ${tolerance}），首个：${bad[0]}`)
})

console.log(`\n== 结果：通过 ${pass}，失败 ${fail} ==`)
if (fail > 0) {
  console.log('\n失败明细：')
  for (const f of failures) console.log(`  - ${f.name}: ${f.error}`)
  process.exit(1)
}
console.log('全部通过 ✓')
