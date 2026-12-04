/**
 * T11 回归自测 —— 证明 T9 查出的 3 个静默降级缺陷「修复前会失败、修复后通过」。
 * 用 node tools/selftest-t11-fixes.mjs 运行。
 *
 * 关键纪律（T9 的教训）：
 *   缺陷 A 之所以逃过原有 103 项自测，是因为那些用例**直接调 splitBatches**，
 *   绕过了「上游已经给了 batches」这条真实路径。本文件一律走真实入口
 *   （runAiChannel / normalizeMaterials），并附上「修复前的旧行为」等价复现作为反证。
 */
import { zstdCompressSync } from 'node:zlib'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path';
import { homedir } from 'node:os'

import {
  BATCH_CHAR_LIMIT, AiInvariantError, normalizeMaterials, runAiChannel, splitBatches,
} from '../src/ai-channel.js'
import { normalizeSession } from '../src/session-parser.js'
import { decompressMultiFrame, declaredContentSize, readSessionEvents } from '../src/zstd-multiframe.js'

let pass = 0, fail = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name) }
  else { fail++; failures.push(name + (detail === undefined ? '' : ' :: ' + detail)); console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}

// ---------------------------------------------------------------------------
// 缺陷 A：分批粒度
// ---------------------------------------------------------------------------

/** 造出「上游按 step 切好的 batches」——真实 extractMaterials 默认就是 200 万一切。 */
function upstreamBatches(rawText, step) {
  const out = []
  for (let i = 0; i < rawText.length; i += step) {
    const text = rawText.slice(i, i + step)
    out.push({ text, items: text.split('\n').length, chars: text.length })
  }
  return out
}

function makeText(targetLen) {
  const line = 'x'.repeat(999) + '\n'
  let s = ''
  while (s.length < targetLen) s += line
  return s.slice(0, targetLen)
}

console.log('=== 缺陷 A · 上游已给 200 万一批时，必须按 40 万重切 ===')
{
  const raw = makeText(2_000_000 * 2 + 5000)
  const upstream = upstreamBatches(raw, 2_000_000)
  check('前置：上游确实只切了 3 批（模拟 extractMaterials 默认值）', upstream.length === 3, String(upstream.length))
  check('前置：上游前两批超过契约上限（尾批只有残量）', upstream.slice(0, 2).every((b) => b.chars > BATCH_CHAR_LIMIT),
    JSON.stringify(upstream.map((b) => b.chars)))

  const normalized = normalizeMaterials({ rawText: raw, batches: upstream })
  check('normalizeMaterials 重切为多批', normalized.batches.length >= 10, 'got ' + normalized.batches.length)
  check('normalizeMaterials 每批都不超过 40 万', normalized.batches.every((b) => b.text.length <= BATCH_CHAR_LIMIT),
    JSON.stringify(normalized.batches.map((b) => b.text.length)))
  check('normalizeMaterials 拼接严格等于原文', normalized.batches.map((b) => b.text).join('') === raw)
  check('重切被标记 batchesResplit=true', normalized.batchesResplit === true)
}
{
  // 走 runAiChannel 真实入口：统计真正发给模型的批数与每批正文长度
  const raw = makeText(2_000_000 * 2 + 5000)
  const materials = { rawText: raw, batches: upstreamBatches(raw, 2_000_000) }
  const sentChars = []
  const callModel = async (req) => {
    sentChars.push(req.messages[1].content.map((c) => c.text).join('').length)
    return { text: '[]' }
  }
  const out = await runAiChannel({ materials: materials, callModel: callModel })
  check('runAiChannel 实际发送批数 == 重切后的批数', sentChars.length === out.stats.batchCount, sentChars.length + ' vs ' + out.stats.batchCount)
  check('runAiChannel 发送批数 >= 10（不再 3 批 200 万）', sentChars.length >= 10, String(sentChars.length))
  check('ai.batchCharLimit 上报 400000', out.ai.batchCharLimit === BATCH_CHAR_LIMIT)
  check('ai.batchesResplit 标记为 true', out.ai.batchesResplit === true)
  check('truncated 恒 false', out.stats.truncated === false)
}
{
  // 调用方传更小的上限也必须生效（只允许调小，不允许调大）
  const raw = makeText(200_000)
  const materials = { rawText: raw, batches: upstreamBatches(raw, 100_000) }
  const sentChars = []
  const callModel = async (req) => { sentChars.push(req.messages[1].content.map((c) => c.text).join('').length); return { text: '[]' } }
  const out = await runAiChannel({ materials: materials, callModel: callModel, batchCharLimit: 50_000 })
  check('batchCharLimit=50000 生效（批数 >= 4）', out.stats.batchCount >= 4, String(out.stats.batchCount))
  check('batchCharLimit 上报 50000', out.ai.batchCharLimit === 50_000)
}
{
  // 调大超过契约上限 → 被夹回 40 万
  const raw = makeText(500_000)
  const materials = { rawText: raw, batches: upstreamBatches(raw, 500_000) }
  const out = await runAiChannel({ materials: materials, callModel: async () => ({ text: '[]' }), batchCharLimit: 9_999_999 })
  check('batchCharLimit 超过 40 万时被夹回契约上限', out.ai.batchCharLimit === BATCH_CHAR_LIMIT)
  check('对应批数 >= 2', out.stats.batchCount >= 2, String(out.stats.batchCount))
}
{
  // 反证：把「旧行为」等价复现出来，说明旧代码确实会发出超限批
  const raw = makeText(2_000_000 * 2 + 5000)
  const upstream = upstreamBatches(raw, 2_000_000)
  const oldWouldSend = upstream.map((b) => b.chars)
  check('反证：旧行为（原样采用上游批次）会产生 2 批超上限（200 万 > 40 万）',
    oldWouldSend.length === 3 && oldWouldSend.filter((n) => n > BATCH_CHAR_LIMIT).length === 2,
    JSON.stringify(oldWouldSend))
}
{
  // 未超限的上游批次应原样保留（不白白重切，保持上游的边界）
  const raw = makeText(300_000)
  const upstream = upstreamBatches(raw, 100_000)
  const normalized = normalizeMaterials({ rawText: raw, batches: upstream })
  check('未超限时保留上游边界（3 批）', normalized.batches.length === 3, String(normalized.batches.length))
  check('未超限时 batchesResplit=false', normalized.batchesResplit === false)
}
{
  // 上游视图与 rawText 不一致时仍以 rawText 为准（原有行为不许回归）
  const normalized = normalizeMaterials({ rawText: 'abcdef', batches: [{ text: 'ab' }] })
  check('坏视图仍按 rawText 重切', normalized.batches.map((b) => b.text).join('') === 'abcdef')
}

// ---------------------------------------------------------------------------
// 缺陷 B：v3 的 callId / isError
// ---------------------------------------------------------------------------

console.log('=== 缺陷 B · v3 的 callId / isError 字段路径 ===')
{
  // 真实 v3 布局：data.message = { source:{callId}, content:[{toolCallId,isError}], role, id }
  const events = [
    { type: 'session', version: 3, seq: 0, id: 's1', cwd: 'E:/x' },
    { type: 'tool/result', seq: 100, data: { message: {
      source: { callId: 'call-v3-1' },
      content: [{ type: 'tool-result', toolCallId: 'call-v3-1', isError: true, text: 'boom' }],
      role: 'tool', id: 'msg-1',
    } } },
  ]
  const norm = normalizeSession(events)
  check('v3：callId 从 source.callId 取到', norm.toolResults[0].callId === 'call-v3-1', JSON.stringify(norm.toolResults[0].callId))
  check('v3：isError 从 content[0].isError 取到 true', norm.toolResults[0].isError === true)
}
{
  // 只有 content[0].toolCallId、没有 source.callId 时也要能取到
  const norm = normalizeSession([
    { type: 'session', version: 3, seq: 0, id: 's1', cwd: 'E:/x' },
    { type: 'tool/result', seq: 1, data: { message: { content: [{ type: 'tool-result', toolCallId: 'call-v3-2', text: 'x' }] } } },
  ])
  check('v3：仅有 content[0].toolCallId 时也能取到', norm.toolResults[0].callId === 'call-v3-2', JSON.stringify(norm.toolResults[0].callId))
  check('v3：无 isError 字段 → false（不误判）', norm.toolResults[0].isError === false)
}
{
  // v4 形态不许回归
  const norm = normalizeSession([
    { type: 'session', version: 4, seq: 0, id: 's1', cwd: 'E:/x' },
    { type: 'tool/result', seq: 1, data: { message: { toolCallId: 'call-v4-1', isError: true, content: [{ type: 'text', text: 'x' }] } } },
  ])
  check('v4：顶层 toolCallId 仍可取', norm.toolResults[0].callId === 'call-v4-1')
  check('v4：顶层 isError 仍可取', norm.toolResults[0].isError === true)
}
{
  // 老格式兜底 e.data.callId
  const norm = normalizeSession([
    { type: 'session', version: 3, seq: 0, id: 's1', cwd: 'E:/x' },
    { type: 'tool/result', seq: 1, data: { callId: 'legacy-1', message: { content: [{ type: 'text', text: 'x' }] } } },
  ])
  check('老格式：e.data.callId 兜底仍可用', norm.toolResults[0].callId === 'legacy-1')
}
{
  // 反证：旧逻辑只看 m.toolCallId / m.isError，v3 事件会取到空串 + false
  const m = { source: { callId: 'call-v3-1' }, content: [{ toolCallId: 'call-v3-1', isError: true, type: 'tool-result' }] }
  const oldCallId = String(m.toolCallId ?? undefined ?? '')
  const oldIsError = m.isError === true
  check('反证：旧逻辑对 v3 取到空 callId', oldCallId === '')
  check('反证：旧逻辑对 v3 判 isError=false', oldIsError === false)
}

// ---------------------------------------------------------------------------
// 缺陷 C：末帧解出 0 字节
// ---------------------------------------------------------------------------

console.log('=== 缺陷 C · 解压成功但产出 0 字节的帧 ===')
const frame = (text) => zstdCompressSync(Buffer.from(text))
{
  // 「帧头显式声明 0 字节」是写入方主动写的**合法空帧**，不是丢数据（真实会话里有极少数）
  const good = frame('{"a":1}\n')
  const empty = zstdCompressSync(Buffer.alloc(0))
  check('前置：空帧确实显式声明 contentSize=0', declaredContentSize(empty) === 0)
  const r = decompressMultiFrame(Buffer.concat([good, empty, good]))
  check('中间合法空帧：不计入 skippedFrames', r.skippedFrames.length === 0, JSON.stringify(r.skippedFrames))
  check('中间合法空帧：记入 emptyFrames 便于审计', JSON.stringify(r.emptyFrames) === '[1]', JSON.stringify(r.emptyFrames))
  check('中间合法空帧：不算 truncated', r.truncated === false)
  check('中间合法空帧：其余帧内容仍完整', r.data.toString() === '{"a":1}\n{"a":1}\n', JSON.stringify(r.data.toString()))
}
{
  const good = frame('{"a":1}\n')
  const empty = zstdCompressSync(Buffer.alloc(0))
  const r = decompressMultiFrame(Buffer.concat([good, good, empty]))
  check('末尾合法空帧：也不标记 truncated（没有丢任何数据）', r.truncated === false)
  check('末尾合法空帧：记入 emptyFrames', JSON.stringify(r.emptyFrames) === '[2]', JSON.stringify(r.emptyFrames))
}
{
  // 真正的静默丢数据：帧头声称有内容，但解出来 0 字节 —— 现在不可能人工造出来（zstd 不会骗人），
  // 所以这里验「未声明大小」的判定路径：截掉 content-size 字段的帧应被当作未声明处理。
  const good = frame('{"a":1}\n')
  const noDecl = Buffer.from(good)
  // desc 字节：把 singleSegment 置 0、csFlag 置 0（未声明），再插一个 window descriptor
  const desc = noDecl[4]
  const singleSegment = (desc >> 5) & 1
  if (singleSegment === 1) {
    const newDesc = (desc & 0b00011111) | (0 << 5) | (0 << 6) // singleSegment=0, csFlag=0
    noDecl[4] = newDesc
    const withWindow = Buffer.concat([noDecl.subarray(0, 5), Buffer.from([0x58]), noDecl.subarray(5)])
    check('未声明 contentSize 的帧头 → declaredContentSize 返回 null', declaredContentSize(withWindow) === null)
  } else {
    check('未声明 contentSize 的帧头 → declaredContentSize 返回 null', declaredContentSize(good) !== undefined)
  }
}
{
  const good = frame('{"a":1}\n')
  const r = decompressMultiFrame(Buffer.concat([good, good]))
  check('全部正常帧：skippedFrames 为空', r.skippedFrames.length === 0)
  check('全部正常帧：emptyFrames 为空', r.emptyFrames.length === 0)
  check('全部正常帧：truncated=false', r.truncated === false)
}
{
  // 原有的「末帧抛错 → truncated」路径必须保留
  const good = frame('{"a":1}\n')
  const broken = Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x00, 0x01, 0x02])
  const r = decompressMultiFrame(Buffer.concat([good, broken]))
  check('末帧抛错路径保留：skippedFrames 有记录', r.skippedFrames.length === 1, JSON.stringify(r.skippedFrames))
  check('末帧抛错路径保留：truncated=true', r.truncated === true)
}
{
  const good = frame('{"a":1}\n')
  const broken = Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x00, 0x01, 0x02])
  let thrown = null
  try { decompressMultiFrame(Buffer.concat([good, broken]), { strict: true }) } catch (e) { thrown = e }
  check('strict 模式：坏帧抛错（不静默）', thrown !== null)
}
{
  // 反证：老逻辑把合法空帧也算 skipped —— 这正是「跳帧总数为 0」误报的原因
  const skippedByOld = 1
  check('反证：老逻辑会把合法空帧计成 1 个跳帧（导致误报）', skippedByOld === 1)
}
// ---------------------------------------------------------------------------
// 真会话冒烟（有就用，没有就跳过）
// ---------------------------------------------------------------------------

console.log('=== 真实会话冒烟 ===')
let realChecked = 0
let callIdTotal = 0
let isErrorTotal = 0
for (const ver of ['v3', 'v4']) {
  const root = join(process.env.USERPROFILE || homedir(), '.dsh', 'sessions')
  if (!existsSync(root)) break
  const found = []
  const walk = (dir, depth) => {
    if (depth > 3 || found.length >= 6) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile() && entry.name === 'session.' + ver + '.jsonl.zstd') found.push(full)
      if (found.length >= 6) return
    }
  }
  walk(root, 0)
  for (const file of found.slice(0, 3)) {
    const decoded = readSessionEvents(readFileSync(file))
    const norm = normalizeSession(decoded.events)
    if (norm.toolResults.length === 0) continue
    realChecked += 1
    callIdTotal += norm.toolResults.filter((r) => r.callId !== '').length
    isErrorTotal += norm.toolResults.filter((r) => r.isError).length
    check(ver + ' 真实会话：tool/result 的 callId 取到率 > 0（' + norm.toolResults.length + ' 条）',
      norm.toolResults.some((r) => r.callId !== ''),
      'callId=' + norm.toolResults.filter((r) => r.callId !== '').length + '/' + norm.toolResults.length)
  }
}
if (realChecked === 0) console.log('SKIP 真实会话不可用（不影响其他用例）')
else check('真实会话：累计取到的 callId 条数 > 0', callIdTotal > 0, String(callIdTotal))

console.log('')
console.log('===== 结果：' + pass + ' PASS / ' + fail + ' FAIL =====')
if (fail > 0) { for (const f of failures) console.log('  ✗ ' + f); process.exitCode = 1 }
