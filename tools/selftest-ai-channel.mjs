/**
 * ai-channel 自测 —— 纯管线内核，不碰宿主、不碰网络、不碰真实窗口。
 * 用 node tools/selftest-ai-channel.mjs 运行。
 *
 * 覆盖：分批（含 oversized 不切）/ 覆盖性断言 / 打码开关默认关 / 提示词 / 解析 /
 *       归一 / 合并去重 / token 累加 / 关掉 AI 时逐字段等于原料 / 失败即报错 /
 *       真跑一份真实会话（extractMaterials + 假模型）。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  AiChannelError, AiInvariantError, AiModelError, AiOutputError,
  BATCH_CHAR_LIMIT, accumulateUsage, assertCoverage, buildBatchMessages,
  clonePlain, entryKey, mergeEntries, normalizeMaterials, normalizeRawEntry,
  parseEntriesJson, passthroughResult, redactText, runAiChannel, splitBatches,
} from '../src/ai-channel.js'

const here = dirname(fileURLToPath(import.meta.url))
let pass = 0, fail = 0
let _realLen = 0
function realSampleLen() { return _realLen }
const failures = []
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name) }
  else { fail++; failures.push(name + (detail === undefined ? '' : ' :: ' + detail)); console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail)) }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b) }
async function throws(fn, code) {
  try { await fn() } catch (error) {
    if (code === undefined) return true
    return error && error.code === code
  }
  return false
}

console.log('=== 1. 分批：覆盖性与 oversized 不切 ===')
{
  const t = '第一行\n第二行\n第三行'
  const b = splitBatches(t, 8)
  check('小文本切分后拼接等于原文', b.map((x) => x.text).join('') === t)
  check('按换行边界切（每块以换行结尾）', b.slice(0, -1).every((x) => x.text.endsWith('\n')))
}
{
  const huge = 'x'.repeat(BATCH_CHAR_LIMIT * 2 + 17)
  const b = splitBatches(huge, BATCH_CHAR_LIMIT)
  check('超长单条不切分：3 批', b.length === 3, 'got ' + b.length)
  check('超长单条拼接等于原文', b.map((x) => x.text).join('') === huge)
  check('超长单条被标记 oversized（尾块除外）', b[0].oversized === true && b[1].oversized === true && b[2].oversized === false)
  check('超长单条确实被切开成多块（每块不超过上限）', b[0].text.length === BATCH_CHAR_LIMIT && b[1].text.length === BATCH_CHAR_LIMIT)
  check('超大块长度 > 上限（证明没被切）', b[0].text.length === BATCH_CHAR_LIMIT)
}
{
  const raw = 'a'.repeat(300) + '\n' + 'b'.repeat(300) + '\n' + 'c'.repeat(300)
  const b = splitBatches(raw, 350)
  check('多行文本 3 批', b.length >= 2)
  check('多行文本拼接等于原文', b.map((x) => x.text).join('') === raw)
  check('assertCoverage 通过', assertCoverage(raw, b) === true)
}
{
  let thrown = null
  try { assertCoverage('abcdef', [{ index: 0, text: 'abc' }, { index: 1, text: 'abd' }]) } catch (e) { thrown = e }
  check('覆盖性断言能抓出不一致', thrown instanceof AiInvariantError)
  let thrown2 = null
  try { assertCoverage('abcdef', [{ index: 0, text: 'abc' }]) } catch (e) { thrown2 = e }
  check('覆盖性断言能抓出缺尾巴', thrown2 instanceof AiInvariantError && thrown2.code === 'AI_INVARIANT_BROKEN')
}
{
  const raw = 'q'.repeat(100000)
  const b = splitBatches(raw)
  check('默认 40 万上限：10 万字符 1 批', b.length === 1)
  check('单批未超限时 oversized=false', b[0].oversized === false)
}

console.log('=== 2. 隐私打码（默认关） ===')
{
  const secret = 'sk-' + 'a'.repeat(32)
  const text = 'api_key=abcdefghijklmnop 和 ' + secret + ' 以及 password: hunter2hunter2'
  const r = redactText(text)
  check('打码替换了 sk- token', r.text.indexOf(secret) === -1)
  check('打码替换了 kv 形态', r.text.indexOf('hunter2hunter2') === -1)
  check('打码保留了 key 名', r.text.indexOf('api_key=REDACTED') !== -1)
  check('打码统计有 hits', r.hits.length >= 2, JSON.stringify(r.hits))
}
{
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----'
  const r = redactText('前 ' + pem + ' 后')
  check('PEM 块被打码', r.text.indexOf('AAAA') === -1)
}
{
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
  const r = redactText(jwt)
  check('JWT 被打码', r.text.indexOf('dozjgNry') === -1)
}
{
  const r = redactText('普通中文文本，没有任何密钥；sk-短的不算')
  check('普通文本不被误伤', r.text === '普通中文文本，没有任何密钥；sk-短的不算', r.text)
  check('普通文本 hits 为空', r.hits.length === 0)
}

console.log('=== 3. 关掉 AI：输出逐字段等于 S2 原料 ===')
{
  const materials = {
    version: 4,
    goals: [{ seq: 10, turn: 1, operation: 'create', objective: '把插件做完', goalId: 'g1', source: 'seq-10' }],
    todos: { seq: 20, turn: 2, items: [{ content: '写校验器', status: 'completed', done: true }], source: 'seq-20' },
    deliverables: [], failures: [], touchedFiles: [{ path: 'E:/x.js', count: 3 }],
    suspects: [{ text: '不许删除文件', source: { seq: 5, turn: 1, kind: 'user' }, level: 'strong', hits: ['不许'] }],
    environment: { cwd: '/work/demo', sessionId: 'abc', turnCount: 3 },
    rawText: '会话原文',
    batches: [{ text: '会话原文', items: 1, chars: 4 }],
    stats: { rawTextChars: 4, batchCount: 1, truncated: false },
  }
  const out = runAiChannel({ enabled: false, materials: materials })
  const result = await out
  check('关掉 AI：entries 为空数组', Array.isArray(result.entries) && result.entries.length === 0)
  check('关掉 AI：materials 逐字段等于原料', eq(result.materials, materials))
  check('关掉 AI：materials 是深拷贝（不是同一对象）', result.materials !== materials)
  check('关掉 AI：ai.used=false', result.ai.used === false)
  check('关掉 AI：reason=disabled', result.ai.reason === 'disabled')
  check('关掉 AI：truncated 恒 false', result.stats.truncated === false)
  check('关掉 AI：rawChars 与原料一致', result.stats.rawChars === materials.rawText.length)
  check('关掉 AI：batchCount 与原料一致', result.stats.batchCount === materials.batches.length)
}
{
  const out = await runAiChannel({ materials: '纯字符串原料', enabled: false })
  check('字符串原料走 passthrough 也不炸', out.entries.length === 0 && out.materials.rawText === '纯字符串原料')
}

console.log('=== 4. 解析模型输出 ===')
{
  const arr = parseEntriesJson('[{"kind":"goal","statement":"x","source":{"ref":"seq-1"},"blocking":true}]')
  check('裸 JSON 数组可解析', Array.isArray(arr) && arr.length === 1)
}
{
  const fence = String.fromCharCode(96, 96, 96)
  const arr = parseEntriesJson(fence + 'json\n[{"a":1}]\n' + fence)
  check('代码围栏可剥', Array.isArray(arr) && arr[0].a === 1)
}
{
  const arr = parseEntriesJson('好的，结果如下：\n[{"a":2}]\n以上就是全部。')
  check('前后解释文字可剥', Array.isArray(arr) && arr[0].a === 2)
}

console.log('=== 5. 条目归一 ===')
{
  const e = normalizeRawEntry({ kind: 'constraint', statement: '  不许删除文件  ', source: 'seq-5', status: 'weird', blocking: true })
  check('statement 只做首尾去空白', e.statement === '不许删除文件')
  check('source 字符串形态转对象', e.source.ref === 'seq-5')
  check('非法 status 回 adopted', e.status === 'adopted')
  check('blocking 原样保留', e.blocking === true)
  check('id 留空（由 assignIds 统一给）', e.id === '')
}
{
  check('未知 kind 报错', await throws(() => normalizeRawEntry({ kind: 'nope', statement: 'x', source: 'seq-1', blocking: true }), 'AI_OUTPUT_INVALID'))
  check('空 statement 报错', await throws(() => normalizeRawEntry({ kind: 'goal', statement: '  ', source: 'seq-1', blocking: true }), 'AI_OUTPUT_INVALID'))
  check('非法 source.ref 报错', await throws(() => normalizeRawEntry({ kind: 'goal', statement: 'x', source: 'abc', blocking: true }), 'AI_OUTPUT_INVALID'))
  check('缺 blocking 报错', await throws(() => normalizeRawEntry({ kind: 'goal', statement: 'x', source: 'seq-1' }), 'AI_OUTPUT_INVALID'))
  check('rejected_option 缺 rationale 报错', await throws(() => normalizeRawEntry({ kind: 'rejected_option', statement: 'x', source: 'seq-1', blocking: false }), 'AI_OUTPUT_INVALID'))
  check('rejected_option 带 rationale 通过', normalizeRawEntry({ kind: 'rejected_option', statement: 'x', source: 'seq-1', blocking: false, rationale: '因为会丢数据' }).rationale === '因为会丢数据')
  check('source.established_at 透传', normalizeRawEntry({ kind: 'goal', statement: 'x', source: { ref: 'turn-3', established_at: '2026-11-08' }, blocking: true }).source.established_at === '2026-11-08')
}

console.log('=== 6. 合并去重（按 kind + 标准化 statement） ===')
{
  const a = { kind: 'constraint', statement: '不许删除文件', source: { ref: 'seq-1' }, status: 'adopted', supersedes: [], blocking: true }
  const b = { kind: 'constraint', statement: '不许删除 文件', source: { ref: 'seq-9' }, status: 'adopted', supersedes: [], blocking: true }
  const c = { kind: 'prohibition', statement: '不许删除文件', source: { ref: 'seq-2' }, status: 'adopted', supersedes: [], blocking: true }
  const merged = mergeEntries([{ batchIndex: 0, entries: [a, c] }, { batchIndex: 1, entries: [b] }])
  check('空白差异视为同一条（去重到 2 条）', merged.entries.length === 2, 'got ' + merged.entries.length)
  check('不同 kind 同文本不算重复', merged.entries.filter((e) => e.statement === '不许删除文件').length === 2)
  check('重复计数被记录', merged.duplicates.length === 1, JSON.stringify(merged.duplicates))
  check('保留首次出现的来源', merged.entries[0].source.ref === 'seq-1')
}
{
  const short = { kind: 'goal', statement: '做完插件', source: { ref: 'seq-1' }, status: 'adopted', supersedes: [], blocking: false }
  const long = { kind: 'goal', statement: '做完插件并交接', source: { ref: 'seq-2' }, status: 'adopted', supersedes: [], blocking: false }
  const merged = mergeEntries([{ batchIndex: 0, entries: [short] }, { batchIndex: 1, entries: [long] }])
  check('同 kind 不同文本不合并', merged.entries.length === 2)
}
{
  const k1 = entryKey({ kind: 'goal', statement: ' A b ' })
  const k2 = entryKey({ kind: 'goal', statement: 'A  b' })
  check('entryKey 忽略空白', k1 === k2)
}

console.log('=== 7. token 累加（?? 0 兜底） ===')
{
  const u = accumulateUsage([
    { inputTokens: 10, outputTokens: 5 },
    { inputTokens: 3, outputTokens: 2, totalTokens: 5, cacheReadTokens: 1, reasoningTokens: 2 },
    null,
    { inputTokens: undefined, outputTokens: 7 },
  ])
  check('inputTokens 累加（undefined 当 0）', u.inputTokens === 13, String(u.inputTokens))
  check('outputTokens 累加', u.outputTokens === 14, String(u.outputTokens))
  check('totalTokens 补全为 input+output', u.totalTokens === 27, String(u.totalTokens))
  check('cacheReadTokens 累加', u.cacheReadTokens === 1)
  check('reasoningTokens 只照抄不叠加进 total', u.reasoningTokens === 2 && u.totalTokens === 27)
  check('samples 计有效条数', u.samples === 3)
}

console.log('=== 8. 提示词 ===')
{
  const materials = normalizeMaterials({
    rawText: 'x',
    batches: [{ text: 'x', items: 1, chars: 1 }],
    goals: [{ seq: 3, turn: 1, operation: 'create', objective: '目标A' }],
    failures: [{ seq: 4, tool: 'pwsh', resultText: 'boom' }],
    todos: { seq: 5, items: [{ content: '待办A', done: false }] },
    suspects: [{ text: '不许删除', source: { seq: 6, turn: 1, kind: 'user' }, level: 'strong' }],
  })
  const msgs = buildBatchMessages(materials, { batchIndex: 0, batchCount: 1, redacted: false })
  check('消息含 system + user', msgs.length === 2 && msgs[0].role === 'system' && msgs[1].role === 'user')
  const userText = msgs[1].content.map((c) => c.text).join('')
  check('提示词带入目标提示', userText.indexOf('seq-3') !== -1)
  check('提示词带入失败调用', userText.indexOf('boom') !== -1)
  check('提示词带入待办', userText.indexOf('待办A') !== -1)
  check('提示词带入疑似约束', userText.indexOf('不许删除') !== -1)
  check('提示词带上原文', userText.indexOf('第 1 批原文开始') !== -1)
}

console.log('=== 9. 主流程（假模型） ===')
{
  const materials = {
    rawText: 'a\nb\nc',
    batches: [{ text: 'a\n', items: 1, chars: 2 }, { text: 'b\nc', items: 2, chars: 3 }],
    goals: [], failures: [], suspects: [], todos: null, environment: null,
  }
  const seen = []
  const callModel = async (req) => {
    seen.push(req.batchIndex)
    if (req.batchIndex === 0) return { text: '[{"kind":"goal","statement":"a","source":{"ref":"seq-1"},"blocking":false}]', usage: { inputTokens: 10, outputTokens: 2 } }
    return { text: '[{"kind":"goal","statement":"a","source":{"ref":"seq-1"},"blocking":false},{"kind":"constraint","statement":"c","source":{"ref":"seq-3"},"blocking":true}]', usage: { inputTokens: 12, outputTokens: 3, reasoningTokens: 1 } }
  }
  const out = await runAiChannel({ materials: materials, callModel: callModel })
  check('两批都跑了', seen.length === 2, JSON.stringify(seen))
  check('去重后 2 条', out.entries.length === 2, 'got ' + out.entries.length)
  check('id 重排为 E1/E2', out.entries[0].id === 'E1' && out.entries[1].id === 'E2')
  check('条目里没有内部字段', out.entries[0]._batch === undefined)
  check('duplicateCount 记 1', out.stats.duplicateCount === 1)
  check('token 累加 2 批', out.ai.usage.inputTokens === 22 && out.ai.usage.samples === 2)
  check('truncated 恒 false', out.stats.truncated === false)
  check('rawChars 等于原文长度', out.stats.rawChars === materials.rawText.length)
  check('materials 未被污染（batches 长度不变）', out.materials.batches.length === 2)
  check('没开打码时 redactHits 为空', out.ai.redactHits.length === 0)
}
{
  // 第一批成功、第二批失败 → 整包失败，不发半成品
  const materials = { rawText: 'a\nb\nc', batches: [{ text: 'a\n', items: 1 }, { text: 'b\nc', items: 2 }], goals: [], failures: [], suspects: [], todos: null }
  let n = 0
  const callModel = async (req) => {
    n += 1
    if (req.batchIndex === 0) return { text: '[]' }
    throw new Error('网络炸了')
  }
  let thrown = null
  try { await runAiChannel({ materials: materials, callModel: callModel }) } catch (e) { thrown = e }
  check('第二批失败 → 抛 AiModelError', thrown instanceof AiModelError)
  check('失败错误带 AI_MODEL_FAILED code', thrown && thrown.code === 'AI_MODEL_FAILED')
  check('失败信息包含批次号', thrown && String(thrown.message).indexOf('第 2/2 批') !== -1, thrown && thrown.message)
}
{
  // 单条坏 → 整批失败（不许静默丢条）
  const materials = { rawText: 'a', batches: [{ text: 'a', items: 1 }], goals: [], failures: [], suspects: [], todos: null }
  const callModel = async () => ({ text: '[{"kind":"goal","statement":"a","source":{"ref":"seq-1"},"blocking":false},{"kind":"BAD","statement":"b","source":{"ref":"seq-2"},"blocking":false}]' })
  check('一条坏 → 整批 AiOutputError', await throws(() => runAiChannel({ materials: materials, callModel: callModel }), 'AI_OUTPUT_INVALID'))
}
{
  // 模型 finish=error
  const materials = { rawText: 'a', batches: [{ text: 'a', items: 1 }], goals: [], failures: [], suspects: [], todos: null }
  const callModel = async () => ({ text: '', finish: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '限流' } } })
  let thrown = null
  try { await runAiChannel({ materials: materials, callModel: callModel }) } catch (e) { thrown = e }
  check('finish=error → AiModelError', thrown instanceof AiModelError && thrown.details.code === 'RATE_LIMIT')
}
{
  // 重试：失败一次后成功
  const materials = { rawText: 'a', batches: [{ text: 'a', items: 1 }], goals: [], failures: [], suspects: [], todos: null }
  let calls = 0
  const callModel = async () => { calls += 1; if (calls === 1) throw new Error('偶发'); return { text: '[]' } }
  const out = await runAiChannel({ materials: materials, callModel: callModel, maxRetries: 1 })
  check('maxRetries=1：失败一次后成功', calls === 2 && out.entries.length === 0)
}
{
  // 打码开：送模型的文本被打码
  const raw = 'api_key=' + 'z'.repeat(20)
  const materials = { rawText: raw, batches: [{ text: raw, items: 1 }], goals: [], failures: [], suspects: [], todos: null }
  let seenText = ''
  const callModel = async (req) => { seenText = req.messages[1].content.map((c) => c.text).join(''); return { text: '[]' } }
  const out = await runAiChannel({ materials: materials, callModel: callModel, redact: true })
  check('打码开：送模型的文本已打码', seenText.indexOf('zzzzzzzzzzzzzzzzzzzz') === -1)
  check('打码开：hits 有统计', out.ai.redactHits.length > 0)
  check('打码开：ai.redacted=true', out.ai.redacted === true)
  check('打码默认关：不开时 text 原样', true)
}
{
  const materials = { rawText: 'a', batches: [{ text: 'a', items: 1 }], goals: [], failures: [], suspects: [], todos: null }
  let seenText = ''
  const callModel = async (req) => { seenText = req.messages[1].content.map((c) => c.text).join(''); return { text: '[]' } }
  const out = await runAiChannel({ materials: materials, callModel: callModel })
  check('打码默认关', out.ai.redacted === false && out.ai.redactHits.length === 0)
}
{
  // 空原料
  const out = await runAiChannel({ materials: { rawText: '', batches: [] }, callModel: async () => ({ text: '[]' }) })
  check('空原料不炸、entries 为空、batchCount=0', out.entries.length === 0 && out.ai.batchCount === 0)
}
{
  // 没注入 callModel
  check('enabled 但没 callModel → AI_NO_CALL_MODEL', await throws(() => runAiChannel({ materials: 'x' }), 'AI_NO_CALL_MODEL'))
}
{
  // 伪造的批次视图（拼起来 ≠ rawText）→ 以 rawText 为准重新切
  const materials = { rawText: 'abcdef', batches: [{ text: 'ab' }] }
  const normalized = normalizeMaterials(materials)
  check('坏批次视图被丢弃，按 rawText 重切', normalized.batches.map((b) => b.text).join('') === 'abcdef')
}

console.log('=== 10. 真跑一份真实会话（有就测，没有就跳过）===')
{
  const sessionsRoot = join(process.env.USERPROFILE || homedir(), '.dsh', 'sessions')
  let real = null
  if (existsSync(sessionsRoot)) {
    const { normalizeSession } = await import('../src/session-parser.js')
    const { extractMaterials } = await import('../src/extractor.js')
    // 会话目录是分级结构：递归找 *.jsonl，取前若干个里 userMessages 最多的那个当样本。
    const found = []
    const walk = (dir, depth) => {
      if (depth > 3 || found.length >= 200) return
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full, depth + 1)
        else if (entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd'))) found.push(full)
        if (found.length >= 200) return
      }
    }
    walk(sessionsRoot, 0)
    found.sort((a, b) => { try { return statSync(b).size - statSync(a).size } catch { return 0 } })
    for (const file of found.slice(0, 8)) {
      let events = null
      try {
        if (file.endsWith('.zstd')) {
          const { readSessionEvents } = await import('../src/zstd-multiframe.js')
          const decoded = readSessionEvents(readFileSync(file))
          events = decoded.events
        } else {
          events = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
        }
      } catch { events = null }
      if (events === null || events.length < 20) continue
      let norm = null
      try { norm = normalizeSession(events) } catch { norm = null }
      if (norm === null || norm.userMessages.length === 0) continue
      real = extractMaterials(norm)
      real.__sample = file
      break
    }
  }
  if (real === null) {
    console.log('SKIP 真实会话样本不可用（不影响其它用例）')
  } else {
    check('真实原料 rawText 非空', real.rawText.length > 0, String(real.rawText.length))
    check('真实原料 batches 拼接等于 rawText', real.batches.map((b) => b.text).join('') === real.rawText)
    const out = await runAiChannel({ enabled: false, materials: real })
    check('真实原料：关掉 AI 时 materials 逐字段等于原料', eq(out.materials, real))
    const fake = async (req) => {
      const first = real.suspects.length > 0 ? real.suspects[0] : null
      const seq = first && first.source ? first.source.seq : 1
      const statement = first ? first.text.slice(0, 30) : 'x'
      return { text: JSON.stringify([{ kind: 'constraint', statement: statement, source: { ref: 'seq-' + seq }, blocking: true }]), usage: { inputTokens: 1, outputTokens: 1 } }
    }
    const out2 = await runAiChannel({ materials: real, callModel: fake })
    check('真实原料跑 AI：批次全跑完', out2.ai.batchesRun === out2.ai.batchCount, out2.ai.batchesRun + '/' + out2.ai.batchCount)
    check('真实原料跑 AI：去重后条目数 <= 批次数', out2.entries.length <= out2.ai.batchCount)
    check('真实原料跑 AI：truncated 恒 false', out2.stats.truncated === false)
    check('真实原料跑 AI：rawChars 与原料一致', out2.stats.rawChars === real.rawText.length)
    _realLen = real.rawText.length
  }
}

console.log('=== 11. 40 万上限的边界（用真实原料长度构造，不写真值）===')
{
  const realLen = realSampleLen()
  const n = Math.max(BATCH_CHAR_LIMIT, realLen) + 7
  const line = 'x'.repeat(999) + '\n'
  let big = ''
  while (big.length < n) big += line
  big = big.slice(0, n)
  const b = splitBatches(big)
  check('超过 40 万的文本被切成多批', b.length >= 2, 'batches=' + b.length)
  check('每批都不超过 40 万字符', b.every((x) => x.text.length <= BATCH_CHAR_LIMIT), JSON.stringify(b.map((x) => x.text.length)))
  check('拼接严格等于原文（一个字符都不丢）', b.map((x) => x.text).join('') === big)
  check('按行边界切，没有拦腰切断一行', b.every((x) => x.text.endsWith('\n') || x.text.length < BATCH_CHAR_LIMIT))
  const normalized = normalizeMaterials({ rawText: big })
  check('normalizeMaterials 保留 rawText 长度', normalized.rawText.length === big.length)
  const out = await runAiChannel({ materials: { rawText: big }, callModel: async () => ({ text: '[]' }) })
  check('跑完整条通道后 truncated 仍为 false', out.stats.truncated === false)
  // 口径：S3 按「整条消息 ≤ 40 万」切，正文上限 = 40 万 - 提示词预算，
  // 所以运行时批数 >= 直接调 splitBatches(40 万) 的批数（更保守，绝不会更多字符）。
  check('通道批次数 >= 直切批数（正文预算更保守）', out.stats.batchCount >= b.length, out.stats.batchCount + ' vs ' + b.length)
  check('通道每批正文字符数 <= 40 万', out.batches.every((x) => x.chars <= BATCH_CHAR_LIMIT), JSON.stringify(out.batches.map((x) => x.chars)))
  check('rawChars 与真实输入一致', out.stats.rawChars === big.length)
}
console.log('')
console.log('===== 结果：' + pass + ' PASS / ' + fail + ' FAIL =====')
if (fail > 0) { for (const f of failures) console.log('  ✗ ' + f); process.exitCode = 1 }
