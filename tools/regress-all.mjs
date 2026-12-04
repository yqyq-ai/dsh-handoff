/**
 * dsh-session-handoff 全量回归 + 边界样本验证（T9）
 *
 * 用法：
 *   node tools/regress-all.mjs                 # 全量扫描全部会话 + 7 类边界样本深度断言
 *   node tools/regress-all.mjs --only=scan     # 只跑全量扫描（约 40 秒）
 *   node tools/regress-all.mjs --only=samples  # 只跑边界样本（需先有 scan 缓存）
 *   node tools/regress-all.mjs --out=xxx.json  # 指定结果表路径（默认落到系统临时目录）
 *
 * 铁律：
 *   - **只读**会话文件，任何情况下不写 ~/.dsh/sessions
 *   - 每个断言一条记录，失败不中断（跑完全部再汇总），最后按 section 打印
 *   - 输出机器可读的结果表（JSON）+ 人可读的汇总（stdout / Markdown）
 *
 * 覆盖的边界样本（任务说明书 §十）：
 *   min / median(≈27.8 万字) / huge(≈542 万字，测分批) / compressed / compaction-failed / v3 / empty+malformed
 */

import { readdirSync, statSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'

import { readSessionEvents, decompressMultiFrame, findFrameOffsets } from '../src/zstd-multiframe.js'
import { normalizeSession, detectVersion } from '../src/session-parser.js'
import { extractMaterials } from '../src/extractor.js'
import { buildEventIndex, validateEntries, makeSeqRef, summarizeReport, assertValidHandover } from '../src/entry-rules.js'
import { renderHandover, assertSectionOrder, H2_ORDER, BINDING_SUBSECTIONS } from '../src/renderer.js'
import { runAiChannel, passthroughResult, normalizeMaterials, splitBatches, assertCoverage, BATCH_CHAR_LIMIT } from '../src/ai-channel.js'

const here = dirname(fileURLToPath(import.meta.url))
const SESSIONS = join(homedir(), '.dsh', 'sessions')
const args = new Map(process.argv.slice(2).map((a) => {
  const i = a.indexOf('=')
  return i === -1 ? [a.replace(/^--/, ''), 'true'] : [a.slice(2, i), a.slice(i + 1)]
}))
const ONLY = args.get('only') || 'all'

/*
 * 默认写到系统临时目录，**不写进插件目录**。
 *
 * 为什么（2026-11-18 开源前审查）：这两个文件含真实隐私 ——
 *   .regress-scan-cache.json  数百个真实会话 id、C:\Users\<用户名> 绝对路径、真实对话标题
 *   regress-report.json       sessionsRoot 绝对路径、目标原文摘录
 * .gitignore 能拦住它们进仓库，但文件本体留在待发布目录里，一次手滑就全泄。
 * 实测：归档后重跑回归，它们又原地重新生成。所以默认位置必须挪走。
 * 需要指定位置时用 --out=<路径>。
 */
const OUT_JSON = args.get('out') || join(tmpdir(), 'dsh-session-handoff-regress-report.json')
const CACHE = args.get('cache') || join(dirname(OUT_JSON), '.dsh-session-handoff-regress-cache.json')

// ---------------------------------------------------------------------------
// 结果表
// ---------------------------------------------------------------------------
const rows = []
function record(section, sample, assertion, status, detail) {
  rows.push({ section, sample, assertion, status, detail: detail === undefined ? '' : String(detail) })
  if (status === 'FAIL') console.log('  FAIL [' + section + '] ' + sample + ' :: ' + assertion + (detail ? ' — ' + detail : ''))
}
function ok(section, sample, assertion, cond, detail) {
  record(section, sample, assertion, cond ? 'PASS' : 'FAIL', cond ? detail : detail)
  return cond
}
const failed = () => rows.filter((r) => r.status === 'FAIL')
const bySection = (s) => rows.filter((r) => r.section === s)

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (typeof a !== 'object') return false
  const ka = Object.keys(a); const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!deepEqual(a[k], b[k])) return false
  return true
}

// ---------------------------------------------------------------------------
// A. 全量扫描
// ---------------------------------------------------------------------------
/**
 * 列出全部会话文件。
 *
 * ⚠ 2026-12-04 修：原来会把**正在被写入的活会话**也扫进来。DSH 边跑边追加帧，
 *   读到的就是半截文件。实测后果有两级：
 *     ① 轻：JSONL 坏行数不为 0 → 断言偶发失败（撞到过 badLines=2）；
 *     ② 重：半截的 **zstd 帧**送进 zstdDecompressSync 时在原生层崩溃，
 *        进程直接退出（exit=-1073741819 = 0xC0000005 ACCESS_VIOLATION），
 *        JS 的 try/catch **接不住**这种原生崩溃。
 *   ⇒ 必须靠「别去碰正在写的文件」来防，不能靠捕获异常。
 *
 *   判据：跳过最近 ACTIVE_WINDOW_MS 内被修改过的文件。
 *   窗口取 15 秒（不是 5 秒）：实测 5 秒仍会偶发崩溃，因为 DSH 的写入是批量落盘的，
 *   mtime 与实际写盘时刻可能差好几秒。多跳过几个文件对覆盖率无实质影响
 *   （全量 1500+ 个，通常只跳过 1~3 个）。
 */
const ACTIVE_WINDOW_MS = 15000

/**
 * 判断一个文件是否「可能正在被写」。
 * 除了 mtime 窗口，再加一条：文件大小在极短时间内变化过 —— 但那样要读两次，
 * 代价高且仍可能撞上，所以只保留 mtime 判据，靠把窗口放大到 15 秒来兜。
 */
function isLikelyBeingWritten(mtimeMs, now) {
  return mtimeMs > 0 && now - mtimeMs < ACTIVE_WINDOW_MS
}

function listSessionFiles() {
  const out = []
  const skippedActive = []
  const now = Date.now()
  const walk = (d) => {
    let es = []
    try { es = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of es) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/^session\.v[34]\.jsonl\.zstd$/.test(e.name)) {
        let size = 0
        let mtimeMs = 0
        try { const st = statSync(p); size = st.size; mtimeMs = st.mtimeMs } catch { continue }
        // 正在写入的活会话：跳过（半截帧会让 zstd 解压在原生层崩溃，接不住）
        if (isLikelyBeingWritten(mtimeMs, now)) {
          skippedActive.push({ path: p, ageMs: now - mtimeMs })
          continue
        }
        out.push({ path: p, size, ver: e.name.includes('.v3.') ? 3 : 4 })
      }
    }
  }
  walk(SESSIONS)
  out.sort((a, b) => a.size - b.size)
  if (skippedActive.length > 0) {
    console.log('  跳过正在写入的活会话 ' + skippedActive.length + ' 个（最近 ' + (ACTIVE_WINDOW_MS / 1000) + ' 秒内有写入）')
  }
  return out
}

/** 单文件全链路（只读），返回指标；任何一步抛错都记进 error 字段。 */
function measure(file) {
  const m = { path: file.path, size: file.size, fileVer: file.ver, ver: file.ver }
  try {
    const dec = readSessionEvents(readFileSync(file.path))
    m.frames = dec.frameCount
    m.skippedFrames = dec.skippedFrames.length
    m.truncated = dec.truncated
    m.badLines = dec.badLines
    m.events = dec.events.length
    const norm = normalizeSession(dec.events)
    m.version = norm.version
    m.users = norm.userMessages.length
    m.turns = norm.turnCount
    m.title = norm.session.title
    const s = norm.stats
    m.realChars = s.userChars + s.otherInjectionChars + s.reasoningChars + s.assistantTextChars + s.toolCallChars + s.toolResultChars
    m.infraChars = s.infraChars
    m.replace = s.replaceCount
    m.compaction = s.compactionCount
    m.compactionErr = s.compactionErrorCount
    m.toolResults = norm.toolResults.length
    m.toolResultsWithCallId = norm.toolResults.filter((r) => typeof r.callId === 'string' && r.callId.length > 0).length
    m.toolErrors = norm.toolResults.filter((r) => r.isError).length
    // 原始事件里真实标记了 isError 的条数（在 message.isError 或 content[0].isError 任一层）
    let rawErr = 0
    for (const e of dec.events) {
      if (!e || e.type !== 'tool/result') continue
      const mm = e.data?.message ?? {}
      if (mm.isError === true || (Array.isArray(mm.content) && mm.content[0] && mm.content[0].isError === true)) rawErr += 1
    }
    m.rawToolErrors = rawErr
    const mat = extractMaterials(norm)
    m.rawChars = mat.rawText.length
    m.batches = mat.batches.length
    m.oversized = mat.stats.oversizedBatches
    m.suspects = mat.suspects.length
    m.goals = mat.goals.length
    m.todos = mat.todos ? mat.todos.items.length : 0
    m.failures = mat.failures.length
  } catch (err) {
    m.error = err && err.message ? err.message : String(err)
  }
  return m
}

const pct = (arr, q) => {
  if (arr.length === 0) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]
}

function runScan() {
  console.log('== A. 全量扫描（只读）==')
  const files = listSessionFiles()
  console.log('  会话文件 ' + files.length + ' 个（v3 ' + files.filter((f) => f.ver === 3).length + ' / v4 ' + files.filter((f) => f.ver === 4).length + '）')
  const t0 = Date.now()
  const metrics = []
  for (const f of files) metrics.push(measure(f))
  const ms = Date.now() - t0

  const good = metrics.filter((m) => !m.error)
  const bad = metrics.filter((m) => m.error)

  ok('scan', 'ALL', '全部会话文件解码+归一+提取不抛错', bad.length === 0, bad.length === 0 ? good.length + '/' + metrics.length : JSON.stringify(bad.slice(0, 3).map((b) => ({ p: b.path, e: b.error }))))

  /* ---- 损伤类断言的容差（2026-12-04）----
   *
   * 这三条原来都是硬断言 `=== 0`，与 README 的承诺不符：
   *   README：「若你的会话目录里存在损坏的会话文件……极小比例（<1%）在容差内，不会被判失败。」
   *   代码：  badLines === 0 / skippedFrames === 0 / truncated 文件数 === 0
   *
   * 后果：只要目录里有**任何一个**坏文件（写到一半、磁盘错误、或者刚才还活着的
   * 会话在 15 秒窗口外被扫到），整条就红 —— 别人机器上 CI 必挂，而且偶发。
   *
   * 现在按 README 的口径给容差：损伤文件占比 < 1% 就算通过，但**必须把受损文件
   * 清单打出来**（不静默）。这样「代码坏了」仍然能抓到（比例会远超 1%），
   * 而「别人的目录里本来就有个把坏文件」不再误判。
   */
  const TOLERANCE_RATIO = 0.01
  const totalScanned = good.length
  const damaged = good.filter((m) => m.badLines > 0 || m.skippedFrames > 0 || m.truncated === true)
  const damagedRatio = totalScanned === 0 ? 0 : damaged.length / totalScanned
  const withinTolerance = damagedRatio < TOLERANCE_RATIO
  const damagedBrief = damaged.slice(0, 5).map((m) => ({
    p: m.path,
    badLines: m.badLines,
    skipped: m.skippedFrames,
    truncated: m.truncated,
  }))

  ok('scan', 'ALL', '受损会话占比 < 1%（README 容差口径）',
    withinTolerance,
    '受损 ' + damaged.length + '/' + totalScanned + ' = ' + (damagedRatio * 100).toFixed(2) + '%' +
    (damaged.length > 0 ? ' :: ' + JSON.stringify(damagedBrief) : ''))

  // 下面三条保留为「损伤明细」记录：在容差内只报数字不判红，超容差才判红。
  const badLinesTotal = good.reduce((n, m) => n + m.badLines, 0)
  const skippedTotal = good.reduce((n, m) => n + m.skippedFrames, 0)
  const truncatedCount = good.filter((m) => m.truncated).length
  ok('scan', 'ALL', 'JSONL 坏行数在容差内', withinTolerance, 'badLines=' + badLinesTotal)
  ok('scan', 'ALL', 'zstd 跳帧数在容差内', withinTolerance, 'skipped=' + skippedTotal)
  ok('scan', 'ALL', 'truncated 文件数在容差内', withinTolerance, 'truncatedFiles=' + truncatedCount)
  if (damaged.length > 0) {
    console.log('  ⚠ 受损会话明细（占比 ' + (damagedRatio * 100).toFixed(2) + '%，容差 ' + (TOLERANCE_RATIO * 100) + '%）:')
    for (const d of damagedBrief) {
      console.log('     ' + d.p + '  badLines=' + d.badLines + ' skipped=' + d.skipped + ' truncated=' + d.truncated)
    }
  }
  ok('scan', 'ALL', 'v3 文件全部可读（106 个口径）', good.filter((m) => m.fileVer === 3).length === metrics.filter((m) => m.fileVer === 3).length, good.filter((m) => m.fileVer === 3).length + '/' + metrics.filter((m) => m.fileVer === 3).length)
  ok('scan', 'ALL', '每个文件都能解出至少 1 条事件', good.every((m) => m.events > 0), 'minEvents=' + Math.min(...good.map((m) => m.events)))

  // ---- 契约口径（全量，不是抽样） ----
  // 契约：S3「≤40 万一次发完，超了 40 万分批」（ai-channel.js BATCH_CHAR_LIMIT=400000）
  // 判据必须看**实际发送给模型的每批字符数**，而不是"批数 > 1"（批数>1 也可能是每批 200 万）
  const overLimitSessions = good.filter((m) => m.rawChars > BATCH_CHAR_LIMIT)
  ok('contract', 'ALL', 'rawChars > 40 万、必须分批的会话数（口径记录）', true, overLimitSessions.length + '/' + good.length)
  // ⚠️ 口径修正（T11）：
  //   旧版本这里量的是 **m.batches**，那是 extractMaterials() 自己按 maxRawChars=2_000_000 切出来的批数
  //   （extractor.js:187），属于**上游视图**，不是 S3 实际发给模型的批。
  //   S3 契约管的是「S3 发出去的每批 ≤ 40 万」，所以判据必须走 normalizeMaterials（S3 的真实入口），
  //   它现在会对超限的上游批次按 40 万重切（见 ai-channel.js normalizeMaterials 的 batchesResplit 逻辑）。
  //
  //   两边含义记录下来，便于审计：
  //     · 上游视图  m.batches  —— extractMaterials 的分批，默认 200 万一批（本任务不改它，避免影响 S2/S5）
  //     · S3 实际   实际按 40 万重切后的批数（下面 s3Batches）
  const overUpstream = good.filter((m) => m.batches > 0 && m.rawChars / m.batches > BATCH_CHAR_LIMIT)
  ok('contract', 'ALL', '（口径记录）上游 extractMaterials 按 200 万切、批均超 40 万的会话数', true,
    overUpstream.length + '/' + good.length + ' —— 属于 S2 上游视图，由 S3 的 normalizeMaterials 重切')

  let s3Violations = 0
  let worst = ''
  let s3OverLimitBatches = 0
  for (const m of good) {
    if (m.rawChars <= 0) continue
    // 用与运行时完全一致的原料形态（rawText + 上游 batches）走 S3 真实入口
    const mat = { rawText: '', batches: [] }
    // 只重建长度信息即可：normalizeMaterials 只用到 rawText 与 batches[].text
    // 为了不重复读盘，这里用「等长的合成文本」也可以，但为了判据严谨，回读原文。
    let text = m.__rawText
    if (text === undefined) {
      try { text = extractMaterials(normalizeSession(readSessionEvents(readFileSync(m.path)).events)).rawText } catch { continue }
    }
    const nm = normalizeMaterials({ rawText: text, batches: [{ text, items: 1, chars: text.length }] })
    const over = nm.batches.filter((b) => b.text.length > BATCH_CHAR_LIMIT)
    if (over.length > 0) { s3Violations += 1; if (worst === '') worst = m.path }
    s3OverLimitBatches += over.length
  }
  ok('contract', 'ALL', 'S3 实际发送的每批正文 <= 40 万（走 normalizeMaterials 真实入口）',
    s3Violations === 0,
    s3Violations === 0
      ? '全部 ' + good.length + ' 个会话通过（超限批 ' + s3OverLimitBatches + ' 个）'
      : '违反 ' + s3Violations + ' 个会话；首个 ' + worst)

  // 契约：v3/v4 的 tool/result 都要能取到 callId（死路清单靠它关联工具名）
  const v3m = good.filter((m) => m.ver === 3)
  const v4m = good.filter((m) => m.ver === 4)
  const sum = (arr, k) => arr.reduce((n, m) => n + (m[k] || 0), 0)
  ok('contract', 'v4', 'v4 的 tool/result callId 提取率 > 99%', (() => {
    const t = sum(v4m, 'toolResults'); if (t === 0) return true
    return sum(v4m, 'toolResultsWithCallId') / t > 0.99
  })(), sum(v4m, 'toolResultsWithCallId') + '/' + sum(v4m, 'toolResults'))
  ok('contract', 'v3', 'v3 的 tool/result callId 提取率 > 99%', (() => {
    const t = sum(v3m, 'toolResults'); if (t === 0) return true
    return sum(v3m, 'toolResultsWithCallId') / t > 0.99
  })(), sum(v3m, 'toolResultsWithCallId') + '/' + sum(v3m, 'toolResults'))
  // 契约：失败调用（死路原料）必须能识别出来 —— 任务说明书 §5.2「死路清单是价值最高的内容」
  ok('contract', 'v3', 'v3 的失败调用能被识别（isError 提取率 > 99%）', (() => {
    const raw = sum(v3m, 'rawToolErrors'); if (raw === 0) return true
    return sum(v3m, 'toolErrors') / raw > 0.99
  })(), '提取到 ' + sum(v3m, 'toolErrors') + ' / 原始标记 ' + sum(v3m, 'rawToolErrors'))
  ok('contract', 'v4', 'v4 的失败调用能被识别（isError 提取率 > 99%）', (() => {
    const raw = sum(v4m, 'rawToolErrors'); if (raw === 0) return true
    return sum(v4m, 'toolErrors') / raw > 0.99
  })(), '提取到 ' + sum(v4m, 'toolErrors') + ' / 原始标记 ' + sum(v4m, 'rawToolErrors'))

  const raw = good.map((m) => m.rawChars)
  const real = good.map((m) => m.realChars)
  const all = good.map((m) => m.rawChars + m.infraChars)
  const summary = {
    files: metrics.length, ok: good.length, failed: bad.length, ms,
    v3: metrics.filter((m) => m.ver === 3).length, v4: metrics.filter((m) => m.ver === 4).length,
    badLines: good.reduce((n, m) => n + m.badLines, 0),
    skippedFrames: good.reduce((n, m) => n + m.skippedFrames, 0),
    truncatedFiles: good.filter((m) => m.truncated).length,
    rawChars: { p50: pct(raw, 0.5), p90: pct(raw, 0.9), p99: pct(raw, 0.99), max: Math.max(...raw) },
    realChars: { p50: pct(real, 0.5), p90: pct(real, 0.9), p99: pct(real, 0.99), max: Math.max(...real) },
    allChars: { p50: pct(all, 0.5), p90: pct(all, 0.9), p99: pct(all, 0.99), max: Math.max(...all) },
    compressed: good.filter((m) => m.replace > 0 || m.compaction > 0).length,
    compactionFailed: good.filter((m) => m.compactionErr > 0).length,
    withGoals: good.filter((m) => m.goals > 0).length,
    withTodos: good.filter((m) => m.todos > 0).length,
    withFailures: good.filter((m) => m.failures > 0).length,
    multiBatch: good.filter((m) => m.batches > 1).length,
    oversizedBatches: good.filter((m) => m.oversized > 0).length,
  }
  console.log('  用时 ' + ms + ' ms；rawChars p50=' + summary.rawChars.p50 + ' p90=' + summary.rawChars.p90 + ' p99=' + summary.rawChars.p99 + ' max=' + summary.rawChars.max)
  console.log('  压缩过 ' + summary.compressed + ' 个 / 压缩失败 ' + summary.compactionFailed + ' 个 / 多批 ' + summary.multiBatch + ' 个')
  writeFileSync(CACHE, JSON.stringify({ at: new Date().toISOString(), summary, metrics }, null, 0))
  return { metrics, summary }
}

// ---------------------------------------------------------------------------
// B. 从全量指标里按确定性规则挑边界样本
// ---------------------------------------------------------------------------
function pickSamples(metrics) {
  const good = metrics.filter((m) => !m.error)
  const bySize = [...good].sort((a, b) => a.size - b.size)
  const byRaw = [...good].sort((a, b) => a.rawChars - b.rawChars)
  const picks = []
  const add = (key, m, why) => { if (m && !picks.some((p) => p.path === m.path)) picks.push({ key, path: m.path, why, metric: m }) }

  // 1) 最小会话
  add('min', bySize[0], '字节数最小的会话（空会话边界）')

  // 2) 中位会话：rawChars 最接近全量 p50（≈27.8 万字）的 v4 文件
  const p50 = pct(good.map((m) => m.rawChars), 0.5)
  const medianCand = good.filter((m) => m.ver === 4 && m.rawChars > 100000)
    .sort((a, b) => Math.abs(a.rawChars - p50) - Math.abs(b.rawChars - p50))[0]
  add('median', medianCand, 'rawChars 最接近全量 p50=' + p50 + ' 的 v4 会话')

  // 3) 超大会话：rawChars 最大
  add('huge', byRaw[byRaw.length - 1], 'rawChars 最大的会话（测分批）')

  // 4) 压缩过的会话：replace>0 或 compaction>0，rawChars 落在 10–120 万之间取第一个
  add('compressed', good.filter((m) => (m.replace > 0 || m.compaction > 0) && m.rawChars >= 100000 && m.rawChars <= 1200000)
    .sort((a, b) => b.rawChars - a.rawChars)[0], '压缩过的会话（replace/compaction > 0）')

  // 5) 压缩失败的会话
  add('compaction-failed', good.filter((m) => m.compactionErr > 0).sort((a, b) => a.size - b.size)[0], '有过 compaction/end error 的会话')

  // 6) v3 老会话：v3 里 rawChars 中位
  const v3 = good.filter((m) => m.ver === 3)
  const v3Sorted = [...v3].sort((a, b) => a.rawChars - b.rawChars)
  add('v3', v3Sorted[Math.floor(v3Sorted.length / 2)], 'v3 老会话里 rawChars 中位的一个')

  // 7) 有 goal / 有 todo / 有失败调用的会话（覆盖机械可得字段）
  add('with-goals', good.filter((m) => m.goals > 0 && m.rawChars > 50000).sort((a, b) => b.goals - a.goals)[0], 'goal/change 事件最多的会话')
  add('with-todos', good.filter((m) => m.todos > 0 && m.rawChars > 50000).sort((a, b) => b.todos - a.todos)[0], '任务清单条目最多的会话')

  return picks
}

// ---------------------------------------------------------------------------
// C. 单样本深度断言
// ---------------------------------------------------------------------------
function pickRealStatement(norm, index) {
  const pool = []
  for (const m of norm.userMessages) if (typeof m.text === 'string' && m.text.length >= 25) pool.push(m)
  for (const s of norm.assistantSteps) if (typeof s.text === 'string' && s.text.length >= 25) pool.push({ seq: s.seq, text: s.text })
  for (const r of norm.toolResults) if (typeof r.text === 'string' && r.text.length >= 25) pool.push({ seq: r.seq, text: r.text })
  for (const c of pool) {
    const statement = c.text.slice(0, 30).trim()
    if (statement.length < 10) continue
    const other = pool.find((o) => {
      if (o.seq === c.seq) return false
      const recs = index.byRef.get(makeSeqRef(o.seq)) || []
      return recs.length > 0 && !recs.some((r) => r.text.includes(statement))
    })
    return { statement, seq: c.seq, otherSeq: other ? other.seq : null }
  }
  return null
}

function deepCheck(sample) {
  const tag = sample.key
  const m = sample.metric
  console.log('-- 样本 ' + tag + '：' + m.rawChars + ' 字符 / ' + m.events + ' 事件 / ' + sample.path)

  let dec; let norm; let mat
  try {
    dec = readSessionEvents(readFileSync(sample.path))
    norm = normalizeSession(dec.events)
    mat = extractMaterials(norm)
  } catch (err) {
    record('deep', tag, '读取+归一+提取不抛错', 'FAIL', err && err.message ? err.message : String(err))
    return
  }
  ok('deep', tag, '读取+归一+提取不抛错', true, 'events=' + dec.events.length)

  // ---- 解码层 ----
  ok('decode', tag, 'JSONL 坏行为 0', dec.badLines === 0, 'badLines=' + dec.badLines)
  ok('decode', tag, 'zstd 跳帧为 0', dec.skippedFrames.length === 0, 'skipped=' + dec.skippedFrames.length + ' frames=' + dec.frameCount)
  ok('decode', tag, '帧魔数扫描与帧数一致', findFrameOffsets(readFileSync(sample.path)).length === dec.frameCount, 'offsets=' + findFrameOffsets(readFileSync(sample.path)).length)
  ok('decode', tag, '版本识别与文件名一致', detectVersion(dec.events) === (m.ver || detectVersion(dec.events)), 'detect=' + detectVersion(dec.events) + ' fileVer=' + m.ver)

  // ---- 归一层 ----
  ok('norm', tag, 'stats.totalEvents 等于事件条数', norm.stats.totalEvents === dec.events.length, norm.stats.totalEvents + ' vs ' + dec.events.length)
  ok('norm', tag, '时间范围 start<=end', norm.timeRange.start === null || norm.timeRange.start <= norm.timeRange.end, JSON.stringify(norm.timeRange))
  ok('norm', tag, 'tool 结果 callId 非空比例 > 0.9', (() => {
    if (norm.toolResults.length === 0) return true
    const withId = norm.toolResults.filter((r) => typeof r.callId === 'string' && r.callId.length > 0).length
    return withId / norm.toolResults.length > 0.9
  })(), (() => {
    if (norm.toolResults.length === 0) return 'n/a'
    const withId = norm.toolResults.filter((r) => typeof r.callId === 'string' && r.callId.length > 0).length
    return withId + '/' + norm.toolResults.length
  })())

  // ---- 提取层 ----
  const joined = mat.batches.map((b) => b.text).join('')
  ok('extract', tag, '批次拼接严格等于 rawText（不丢字）', joined === mat.rawText, 'joined=' + joined.length + ' raw=' + mat.rawText.length)
  ok('extract', tag, 'stats.rawTextChars 等于 rawText.length', mat.stats.rawTextChars === mat.rawText.length, mat.stats.rawTextChars + ' vs ' + mat.rawText.length)
  ok('extract', tag, 'truncated 恒 false', mat.stats.truncated === false, String(mat.stats.truncated))
  ok('extract', tag, 'batchCount 等于 batches.length', mat.stats.batchCount === mat.batches.length, mat.stats.batchCount + ' vs ' + mat.batches.length)

  // ---- 校验层 ----
  const index = buildEventIndex(norm)
  if (index.records.length === 0) {
    record('validate', tag, '索引记录数 > 0（有原文可校验）', 'SKIP', '空会话：没有任何可校验的原文记录（records=0 chars=0），这是合法的')
  } else {
    ok('validate', tag, '索引记录数 > 0（有原文可校验）', true, 'records=' + index.records.length + ' chars=' + index.chars)
  }

  const picked = index.records.length === 0 ? null : pickRealStatement(norm, index)
  if (!picked) {
    record('validate', tag, '真实原话用例', 'SKIP', '该会话里找不到 >=25 字的原文片段')
  } else {
    const goodEntry = [{ id: 'z1', kind: 'constraint', statement: picked.statement, source: { ref: makeSeqRef(picked.seq) }, blocking: true }]
    const r1 = validateEntries(goodEntry, norm)
    ok('validate', tag, '真实原话做 statement → 校验通过', r1.ok === true, summarizeReport(r1).slice(0, 160))
    ok('validate', tag, '真实原话被判定为精确命中', r1.entries[0] && r1.entries[0].statement.exact === true, JSON.stringify(r1.entries[0] && r1.entries[0].statement))

    const absent = ['※', '‡', '¤', '⁂'].find((c) => !index.corpus.text.includes(c)) || '※'
    const at = Math.floor(picked.statement.length / 2)
    const mutated = picked.statement.slice(0, at) + absent + picked.statement.slice(at)
    const r2 = validateEntries([{ id: 'z2', kind: 'constraint', statement: mutated, source: { ref: makeSeqRef(picked.seq) }, blocking: true }], norm)
    ok('validate', tag, '改一个字 → 检出 E_STATEMENT_NOT_FOUND', r2.ok === false && r2.errors.some((e) => e.code === 'E_STATEMENT_NOT_FOUND'), r2.errors.map((e) => e.code).join(','))

    if (picked.otherSeq === null) {
      record('validate', tag, '出处指错用例', 'SKIP', '找不到第二条不含该原文的事件')
    } else {
      const r3 = validateEntries([{ id: 'z3', kind: 'constraint', statement: picked.statement, source: { ref: makeSeqRef(picked.otherSeq) }, blocking: true }], norm)
      ok('validate', tag, '出处指错 → 检出 E_SOURCE_MISMATCH', r3.ok === false && r3.errors.some((e) => e.code === 'E_SOURCE_MISMATCH'), r3.errors.map((e) => e.code).join(','))
    }

    const r4 = validateEntries([{ id: 'z4', kind: 'constraint', statement: picked.statement, source: { ref: 'seq-99999999' }, blocking: true }], norm)
    ok('validate', tag, '出处不存在 → 检出 E_SOURCE_UNRESOLVED', r4.ok === false && r4.errors.some((e) => e.code === 'E_SOURCE_UNRESOLVED'), r4.errors.map((e) => e.code).join(','))

    const r5 = validateEntries([{ id: 'z5', kind: 'rejected_option', statement: picked.statement, source: { ref: makeSeqRef(picked.seq) }, blocking: true }], norm)
    ok('validate', tag, 'rejected_option 缺 rationale → 检出', r5.ok === false && r5.errors.some((e) => e.code === 'E_REJECTED_OPTION_NO_RATIONALE'), r5.errors.map((e) => e.code).join(','))

    // ---- 渲染层 ----
    const entries = [{
      id: 'c1', kind: 'constraint', statement: picked.statement, status: 'adopted',
      source: { ref: makeSeqRef(picked.seq) }, blocking: true,
    }]
    let rendered = null
    try {
      rendered = renderHandover({ entries, source: norm, materials: mat, ai: {}, userRequest: '回归样本', title: norm.session.title })
    } catch (err) {
      record('render', tag, '渲染不抛错', 'FAIL', err && err.message ? err.message : String(err))
    }
    if (rendered) {
      ok('render', tag, '渲染不抛错', true, 'markdown=' + rendered.markdown.length + ' 字符')
      const chk = assertSectionOrder(rendered.markdown)
      ok('render', tag, '结构断言通过（7 个 H2 + 7 个 BINDING 小节 + 分隔线）', chk.ok === true, chk.problems.join('；') || 'ok')
      ok('render', tag, 'H2 顺序与契约逐字一致', JSON.stringify(chk.h2) === JSON.stringify([...H2_ORDER]), chk.h2.length + ' 节')
      ok('render', tag, 'BINDING 小节顺序与契约逐字一致', JSON.stringify(chk.bindingSubsections) === JSON.stringify([...BINDING_SUBSECTIONS]), chk.bindingSubsections.join('/'))
      ok('render', tag, '约束 statement 逐字出现在交接包里', rendered.markdown.includes(picked.statement), 'len=' + picked.statement.length)
      ok('render', tag, 'blocking:true 用「!」开头', /^! \[c1\]/m.test(rendered.markdown), (rendered.markdown.match(/^! \[c1\].{0,20}/m) || [''])[0])
      const again = renderHandover({ entries, source: norm, materials: mat, ai: {}, userRequest: '回归样本', title: norm.session.title })
      ok('render', tag, '同输入二次渲染逐字节一致（确定性）', again.markdown === rendered.markdown, again.markdown.length + ' vs ' + rendered.markdown.length)

      // 空条目也能渲染出完整结构（每节永远存在）
      try {
        const empty = renderHandover({ entries: [], source: norm, materials: mat, ai: {}, userRequest: '' })
        ok('render', tag, '空条目仍渲染出完整 7 节结构', assertSectionOrder(empty.markdown).ok === true, 'len=' + empty.markdown.length)
      } catch (err) {
        record('render', tag, '空条目仍渲染出完整 7 节结构', 'FAIL', err && err.message ? err.message : String(err))
      }
    }
  }

  // ---- AI 通道 ----
  return (async () => {
    const off = await runAiChannel({ enabled: false, materials: mat })
    ok('ai', tag, '关掉 AI：materials 逐字段等于原料（深比较）', deepEqual(off.materials, mat), 'entries=' + off.entries.length + ' used=' + off.ai.used)
    ok('ai', tag, '关掉 AI：条目为空、truncated=false', off.entries.length === 0 && off.stats.truncated === false, JSON.stringify(off.stats))

    const sent = []
    let out = null
    try {
      out = await runAiChannel({
        materials: mat,
        callModel: async (req) => {
          let chars = 0
          for (const msg of req.messages) for (const c of (msg.content || [])) chars += (c.text || '').length
          sent.push(chars)
          const first = mat.suspects.length > 0 ? mat.suspects[0] : null
          const seq = first && first.source && typeof first.source.seq === 'number' ? first.source.seq : 1
          const statement = first ? first.text.slice(0, 30) : 'x'
          return { text: JSON.stringify([{ kind: 'constraint', statement: statement, source: { ref: 'seq-' + seq }, blocking: true }]), usage: { inputTokens: 10, outputTokens: 5 } }
        },
      })
    } catch (err) {
      record('ai', tag, '开 AI（假模型）：整条管线跑通', 'FAIL', err && err.message ? err.message : String(err))
      return
    }
    ok('ai', tag, '开 AI（假模型）：整条管线跑通', true, 'batches=' + out.ai.batchCount + ' entries=' + out.entries.length)
    ok('ai', tag, '开 AI：批次全跑完', out.ai.batchesRun === out.ai.batchCount, out.ai.batchesRun + '/' + out.ai.batchCount)
    ok('ai', tag, '开 AI：truncated 恒 false', out.stats.truncated === false, String(out.stats.truncated))
    ok('ai', tag, '开 AI：rawChars 与原料一致', out.stats.rawChars === mat.rawText.length, out.stats.rawChars + ' vs ' + mat.rawText.length)

    // 分批契约：每批实际发送的字符数不得超过 BATCH_CHAR_LIMIT
    const over = sent.filter((n) => n > BATCH_CHAR_LIMIT)
    ok('batch', tag, '每批发送字符数 <= ' + BATCH_CHAR_LIMIT, over.length === 0, '批数=' + sent.length + ' 超限=' + over.length + ' 最大=' + (sent.length ? Math.max(...sent) : 0) + ' 上限=' + BATCH_CHAR_LIMIT)

    const nm = normalizeMaterials(mat)
    let coverage = true
    try { assertCoverage(nm.rawText, nm.batches) } catch { coverage = false }
    ok('batch', tag, 'normalizeMaterials 后批次覆盖原文', coverage, 'batches=' + nm.batches.length)
    const direct = splitBatches(mat.rawText)
    ok('batch', tag, 'splitBatches 按 40 万直切后覆盖原文', direct.map((b) => b.text).join('') === mat.rawText, 'batches=' + direct.length + ' 最大=' + Math.max(...direct.map((b) => b.text.length)))
    ok('batch', tag, 'splitBatches 每批 <= 40 万', direct.every((b) => b.text.length <= BATCH_CHAR_LIMIT), JSON.stringify(direct.map((b) => b.text.length).slice(0, 8)))
  })()
}

// ---------------------------------------------------------------------------
// D. 空会话 / 畸形数据（合成，纯内存，不写盘）
// ---------------------------------------------------------------------------
function synthChecks() {
  console.log('== D. 空会话 / 畸形数据（合成）==')
  const tag = 'synthetic'

  // 1) 空 Buffer
  try { decompressMultiFrame(Buffer.alloc(0)); record('malformed', tag, '空 Buffer 抛明确错误', 'FAIL', '没有抛错') }
  catch (err) { ok('malformed', tag, '空 Buffer 抛明确错误', /输入为空/.test(err.message), err.message) }

  // 2) 非 zstd（纯文本）
  try { decompressMultiFrame(Buffer.from('this is not zstd at all')); record('malformed', tag, '非 zstd 输入抛明确错误', 'FAIL', '没有抛错') }
  catch (err) { ok('malformed', tag, '非 zstd 输入抛明确错误', /帧魔数/.test(err.message), err.message) }

  // 3) 坏 JSON 行（zstd 压缩后混入非法行）
  {
    const good = zstdCompressSync(Buffer.from('{"type":"session","version":4,"id":"x"}\n'))
    const body = Buffer.from('{not json at all}\n{"type":"session/title","seq":2,"data":{"title":"T"}}\n')
    const bad = zstdCompressSync(body)
    const dec = readSessionEvents(Buffer.concat([good, bad]))
    ok('malformed', tag, '坏 JSON 行被计数且不吞掉好行', dec.badLines === 1 && dec.events.length === 2, 'badLines=' + dec.badLines + ' events=' + dec.events.length)
    const norm = normalizeSession(dec.events)
    ok('malformed', tag, '含坏行的会话仍能归一', norm.session.title === 'T', JSON.stringify(norm.session.title))
  }

  // 4) 截断文件 —— 三种真实坏法，逐条判定"要么报错、要么明确标记、要么可证明无损失"
  {
    const files = listSessionFiles()
    const target = files.filter((f) => f.size > 200000 && f.ver === 4).sort((a, b) => b.size - a.size)[0]
    if (!target) {
      record('malformed', tag, '截断用例', 'SKIP', '找不到 >200KB 的 v4 文件')
    } else {
      const buf = readFileSync(target.path)
      const offs = findFrameOffsets(buf)
      const full = readSessionEvents(buf)

      // (a) 末帧截掉几个字节 —— 真实崩溃场景（写入被中断）
      const lastLen = buf.length - offs[offs.length - 1]
      const cutA = buf.length - Math.min(8, Math.max(1, lastLen - 1))
      const a = readSessionEvents(buf.subarray(0, cutA))
      // 判据：要么明确报损（skippedFrames / truncated / badLines），要么事件数与完整文件**完全一致**（可证明无损失）。
      // 两者都不成立 = 静默丢事件，这是「不许静默丢内容」铁律的违反。
      const lostEvents = full.events.length - a.events.length
      ok('malformed', tag, '末帧被截断：要么有明确信号，要么可证明无损失（不许静默丢事件）',
        a.skippedFrames.length > 0 || a.truncated === true || a.badLines > 0 || lostEvents === 0,
        'skipped=' + a.skippedFrames.length + ' truncated=' + a.truncated + ' badLines=' + a.badLines +
        ' events=' + a.events.length + '/' + full.events.length + '（静默丢 ' + Math.max(0, lostEvents) + ' 条）')

      // (b) 中间某帧截半 —— 后面所有帧都还在，帧魔数扫描会找到它们
      const mid = Math.floor(offs.length / 2)
      const midCut = offs[mid] + Math.floor((offs[mid + 1] - offs[mid]) / 2)
      const b = readSessionEvents(buf.subarray(0, midCut))
      ok('malformed', tag, '中间帧被截断：不静默当成完整文件（必须有信号：坏帧/坏行/截断标记，或事件数变化被调用方可见）',
        b.skippedFrames.length > 0 || b.truncated === true || b.badLines > 0 || b.events.length !== full.events.length,
        'skipped=' + b.skippedFrames.length + ' truncated=' + b.truncated + ' badLines=' + b.badLines + ' events=' + b.events.length + '/' + full.events.length)

      // (c) 截断后仍要能跑完管线（不许崩）
      const norm = normalizeSession(b.events)
      let pipelineOk = true
      let why = ''
      try {
        const mat = extractMaterials(norm)
        renderHandover({ entries: [], source: norm, materials: mat, ai: {}, userRequest: '' })
      } catch (err) { pipelineOk = false; why = err && err.message ? err.message : String(err) }
      ok('malformed', tag, '截断后的数据仍能跑完整条管线（不崩）', pipelineOk, why || 'events=' + b.events.length)
    }
  }

  // 5) 无 session 头
  {
    const events = [{ type: 'user/message', seq: 1, time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '无头会话里的一句话，长度足够做校验样本。' }] } }]
    const norm = normalizeSession(events)
    ok('malformed', tag, '没有 session 头时版本兜底为 4', norm.version === 4, 'version=' + norm.version)
    ok('malformed', tag, '没有 session 头仍能提取用户原话', norm.userMessages.length === 1, 'users=' + norm.userMessages.length)
    const mat = extractMaterials(norm)
    const r = renderHandover({ entries: [], source: norm, materials: mat, ai: {}, userRequest: '' })
    ok('malformed', tag, '没有 session 头仍能渲染出完整结构', assertSectionOrder(r.markdown).ok === true, 'len=' + r.markdown.length)
  }

  // 6) 只有 session 头（真实最小会话的另一形态）
  {
    const events = [{ type: 'session', version: 4, id: 'only-head', createdAt: 1, cwd: 'C:\\x' }]
    const norm = normalizeSession(events)
    const mat = extractMaterials(norm)
    ok('malformed', tag, '只有 session 头：rawText 为空', mat.rawText === '', 'raw=' + mat.rawText.length)
    ok('malformed', tag, '只有 session 头：batches 为空数组', Array.isArray(mat.batches) && mat.batches.length === 0, 'batches=' + mat.batches.length)
    const off = passthroughResult(mat)
    ok('malformed', tag, '只有 session 头：关 AI 走空批分支', off.ai.batchCount === 0 && off.stats.rawChars === 0, JSON.stringify(off.stats))
  }

  // 7) 空事件数组
  {
    const norm = normalizeSession([])
    ok('malformed', tag, '空事件数组不抛错', norm.stats.totalEvents === 0, 'events=' + norm.stats.totalEvents)
    const mat = extractMaterials(norm)
    const r = renderHandover({ entries: [], source: norm, materials: mat, ai: {}, userRequest: '' })
    ok('malformed', tag, '空事件数组仍渲染出 7 节结构', assertSectionOrder(r.markdown).ok === true, 'len=' + r.markdown.length)
    const v = validateEntries([], norm)
    ok('malformed', tag, '空条目校验只给 warning 不报错', v.ok === true && v.warnings.some((w) => w.code === 'W_NO_ENTRIES'), JSON.stringify(v.warnings.map((w) => w.code)))
  }

  // 8) 校验器的数据源防呆：extractMaterials 的输出必须被拒绝
  {
    const norm = normalizeSession([{ type: 'session', version: 4, id: 's', createdAt: 1, cwd: 'C:\\x' }])
    const mat = extractMaterials(norm)
    try {
      buildEventIndex(mat)
      record('malformed', tag, '把 materials 传给校验器会被拒绝（CorpusError）', 'FAIL', '没有抛错')
    } catch (err) {
      ok('malformed', tag, '把 materials 传给校验器会被拒绝（CorpusError）', err.name === 'CorpusError' || /extractMaterials/.test(err.message), err.message.slice(0, 120))
    }
  }

  // 9) U+2028 / U+0085 行分隔符（历史坑：str.splitlines 会误切）
  {
    const line = JSON.stringify({ type: 'session/title', seq: 2, data: { title: 'a\u2028b\u0085c' } })
    const dec = readSessionEvents(zstdCompressSync(Buffer.from(line + '\n')))
    ok('malformed', tag, 'U+2028/U+0085 不被误切行', dec.events.length === 1 && dec.badLines === 0, 'events=' + dec.events.length + ' badLines=' + dec.badLines)
    ok('malformed', tag, 'U+2028 内容原样保留', dec.events[0].data.title === 'a\u2028b\u0085c', JSON.stringify(dec.events[0].data.title))
  }

  // 10) 超长单行（oversized 分支：整条成批，绝不切开）
  {
    const big = 'x'.repeat(450000)
    const text = big + '\n'
    const b = splitBatches(text)
    ok('malformed', tag, '超长单条不切开（整条成批或按行边界切）', b.map((x) => x.text).join('') === text, 'batches=' + b.length + ' lens=' + JSON.stringify(b.map((x) => x.text.length)))
    const mat = { rawText: text, batches: b, suspects: [], goals: [], todos: null, failures: [], environment: null }
    const nm = normalizeMaterials(mat)
    let cov = true
    try { assertCoverage(nm.rawText, nm.batches) } catch { cov = false }
    ok('malformed', tag, '超长单条仍满足覆盖断言', cov, 'batches=' + nm.batches.length)
  }
}

// ---------------------------------------------------------------------------
// E. 输出
// ---------------------------------------------------------------------------
function report() {
  const fails = failed()
  const sections = [...new Set(rows.map((r) => r.section))]
  console.log('\n== 结果汇总 ==')
  for (const s of sections) {
    const list = bySection(s)
    const p = list.filter((r) => r.status === 'PASS').length
    const f = list.filter((r) => r.status === 'FAIL').length
    const k = list.filter((r) => r.status === 'SKIP').length
    console.log('  ' + s.padEnd(10) + ' PASS=' + String(p).padStart(4) + ' FAIL=' + String(f).padStart(3) + ' SKIP=' + k)
  }
  console.log('  ' + 'TOTAL'.padEnd(10) + ' PASS=' + String(rows.filter((r) => r.status === 'PASS').length).padStart(4) +
    ' FAIL=' + String(fails.length).padStart(3) + ' SKIP=' + rows.filter((r) => r.status === 'SKIP').length)

  const out = {
    at: new Date().toISOString(),
    sessionsRoot: SESSIONS,
    only: ONLY,
    totals: {
      pass: rows.filter((r) => r.status === 'PASS').length,
      fail: fails.length,
      skip: rows.filter((r) => r.status === 'SKIP').length,
    },
    sections: Object.fromEntries(sections.map((s) => [s, {
      pass: bySection(s).filter((r) => r.status === 'PASS').length,
      fail: bySection(s).filter((r) => r.status === 'FAIL').length,
      skip: bySection(s).filter((r) => r.status === 'SKIP').length,
    }])),
    failures: fails,
    rows,
  }
  writeFileSync(OUT_JSON, JSON.stringify(out, null, 1))
  console.log('  结果表已写入 ' + OUT_JSON)
  if (fails.length > 0) {
    console.log('\n== 失败明细 ==')
    for (const f of fails) console.log('  [' + f.section + '] ' + f.sample + ' :: ' + f.assertion + ' — ' + f.detail)
  }
  return fails.length
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
let metrics = null
if (ONLY === 'all' || ONLY === 'scan') {
  const r = runScan()
  metrics = r.metrics
  if (ONLY === 'scan') { process.exit(report() === 0 ? 0 : 1) }
} else if (existsSync(CACHE)) {
  metrics = JSON.parse(readFileSync(CACHE, 'utf8')).metrics
  console.log('== 复用扫描缓存 ' + CACHE + '（' + metrics.length + ' 个文件）==')
} else {
  console.error('没有扫描缓存，先跑 --only=scan')
  process.exit(2)
}

if (ONLY === 'all' || ONLY === 'samples') {
  const picks = pickSamples(metrics)
  console.log('\n== B. 边界样本（' + picks.length + ' 类）==')
  for (const p of picks) console.log('  ' + p.key.padEnd(18) + ' raw=' + String(p.metric.rawChars).padStart(8) + ' events=' + String(p.metric.events).padStart(5) + '  ' + p.why)

  console.log('\n== C. 深度断言 ==')
  const tasks = []
  for (const p of picks) tasks.push(deepCheck(p))
  for (const t of tasks) await t

  synthChecks()
}

process.exit(report() === 0 ? 0 : 1)
