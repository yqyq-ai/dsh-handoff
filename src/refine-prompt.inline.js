/* ===========================================================================
 * ★ 构建产物，请勿手改 —— 真源是 src/refine-prompt.js
 * ===========================================================================
 *
 * 本文件由 tools/build-refine-inline.mjs 自动生成，内容 = 真源去掉末尾「导出」那一节，
 * 逐字保留其余部分。
 *
 * 为什么要它：docs/运行时能力实测.md 第 10 节结论 C1【实测】—— lib/client.js 的
 *   factory(require) 只认 11 个平台种子词 + 已注册 factory 的包 id；
 *   require("dsh-session-handoff/refine-prompt") 与浏览器动态 import() 一律失败。
 *   ⇒ 运行时只能用这份内联副本；src/refine-prompt.js 只作源码真源与单测对象。
 *
 * 【改逻辑的正确流程】
 *   1. 改 src/refine-prompt.js（真源）；
 *   2. node tools/build-refine-inline.mjs（重新生成本文件）；
 *   3. node tools/selftest-refine-inline.mjs（自测：无 import-export、无反引号、
 *      new Function 能取出四个函数、且与 ESM 版行为逐条等价）；
 *   4. 把本文件内容原样粘进 lib/client.js。**永远不要直接改本文件。**
 *
 * 【粘进 lib/client.js 的哪个位置】
 *   window.__ModuleLoader__.load({ id: "dsh-session-handoff", factory: (require) => { ... } })
 *   的 factory 闭包**内部**，建议放在 buildHandoverPack 定义之前的常量区附近
 *   （即 lib/client.js 现有 "四阶段进度" 注释块之前），与其它 const/function 同层。
 *   原因：本块全是 function 声明与 const，同层即可被 buildHandoverPack 及其调用方直接引用，
 *   不需要任何挂载动作；也不要放进 CSS 模板字符串区域。
 *
 * 【格式硬约束（已由生成脚本与自测双重保证）】
 *   · 不含任何 ESM 导入导出语句（不是模块，是闭包内的一段代码）；
 *   · 全文没有反引号字符 —— client.js 里有 CSS 模板串，反引号会提前闭合；
 *   · 字符串一律单引号；不使用嵌套注释定界符；
 *   · 不 require 任何东西（factory 的 require 解析不了本项目的子路径）。
 *
 * 【标识符冲突核查】【实测】grep lib/client.js 全文：
 *   REFINE_PROMPT_LINES / REFINE_ENTRY_KINDS / REFINE_ENTRY_STATUSES / RefineError /
 *   buildRefinePrompt / parseRefineOutput / verifyStatements / mergeBatches /
 *   refineEntryKey / refineStripWhitespace / refineCollapseWhitespace /
 *   refineExtractJson / refineToStringList / refineNormalizeAiEntry
 *   —— 以上 14 个名字在 lib/client.js 里**一个都不存在**（命中 0），可直接使用，无需改名。
 *   lib/client.js 里唯一含 refine 字样的地方是字符串与注释（progress.refine 等），不构成冲突。
 * =========================================================================== */
/**
 * dsh-session-handoff · AI 精炼纯函数层（提示词 / 输出解析 / 原文回查 / 跨批合并）
 *
 * ## 这一层是什么
 *
 * 只做四件**纯函数**的事，不碰 ctx、不碰网络、不碰 Cordis、不读文件、不写盘：
 *
 *   ① buildRefinePrompt()  生成送模型的提示词（正文逐字取自 docs/方案-AI精炼-v2.md 第四章）
 *   ② parseRefineOutput()  从模型回复里抠 JSON（容忍 markdown 围栏与前后废话）
 *   ③ verifyStatements()   逐条回查 statement 是否为原文逐字子串（**与 entry-rules.js 同口径**）
 *   ④ mergeBatches()       跨批只拼接 + 去重，**绝不二次总结**（与 ai-channel.js mergeEntries 同语义）
 *
 * ## 产出形态（★ 这一条不是我自己拍的）
 *
 * 本文件是 **ESM**，与 src/ 下其余模块（entry-rules.js / ai-channel.js / renderer.js）
 * 完全一致：它们都是 ESM，由 lib/index.js 直接 import（lib/index.js:38-41）。
 *
 * 但 lib/client.js 是 window.__ModuleLoader__.load({factory:(require)=>{...}})
 * 的浏览器侧 bundle（lib/client.js:30-36），**没有顶层 import**。
 * 于是本文件的写法刻意做成「**零 import、零 require、只有普通 function/const**」：
 *   - 走 ESM：照现在这样用（末尾 export 块）；
 *   - 走内联：把末尾的 export 块删掉，整份内容原样粘进 client.js 的 factory 内即可，
 *     不需要任何 import 语句。
 *
 * ⚠️ **形态待定**：任务书要求以 docs/运行时能力实测.md 第 10 条（runtime-probe 的实测结论）
 * 为准，而该文件目前**还不存在**（docs/ 下只有 调研纪要 / 新总纲 / 回归结果表-T9 /
 * 方案-AI精炼-v2 / 交接文档-新对话）。所以这里不替它拍板：两种消费方式都成立，
 * 函数体两种方式**逐字相同**，差别只在末尾那一个 export 块。
 *
 * ⚠️ 若内联进 client.js：本块**不得放进 CSS 模板字符串区域**（client.js 顶部的 CSS 是
 * JS 模板串，注释里出现反引号会提前闭合）。本文件正文刻意不使用任何反引号。
 *
 * ## 与既有模块的对齐依据（都写进注释，方便核对）
 *
 *   - statement 回查口径：src/entry-rules.js:610-656
 *       · 先 indexOf 精确命中 → ok（:612-614）
 *       · 不中再用 stripWhitespace 兜底 → 仅空白不同，记 warning 放行（:634-645）
 *       · 都不中 → E_STATEMENT_NOT_FOUND（:646-653）
 *     本文件的 verifyStatements() 逐条照抄这个口径，**不另立判据**。
 *   - 跨批合并语义：src/ai-channel.js:499-566（entryKey :508-512，mergeEntries :522-566，
 *     assignIds :568-576）—— 去重键 kind + 去空白 statement，先出现的留，
 *     后出现的只补更完整的字段，绝不改写 statement，绝不二次总结。
 *   - 喂给谁：src/entry-rules.js validateEntries(entries, source, options)（:463-505）
 *     与 src/renderer.js renderHandover(input)（:540-637；ai 字段见 :424-468）。
 *
 * ## ★ 给下游（session-impl / wire-integrator）的两条硬约定
 *
 * 这两条是**调用方必须做的事**，本模块故意不做（做了就是替上游猜）：
 *
 * ### 约定 ①：parseRefineOutput() 出来的 entry.source.ref 默认是空字符串
 *
 * 模型只被要求给 kind/statement/rationale/blocking，提示词里**没有**让它写 source
 * （见下方 REFINE_PROMPT_LINES，逐字来自方案第四章）。所以：
 *   - 模型没给 source      → 本模块留 { ref: '' }，**绝不编造**；
 *   - 模型给了非法 ref      → 原样搬过来，不修不猜。
 *
 * **调用方必须按批次补齐**：每条 statement 是**哪一批**的原文子串，
 * 就补成那一批的 seq-<数字>（例如该批区间内的 seq-1234）。
 * 不补的后果是确定的：src/entry-rules.js:585-608 会报
 *   E_INVALID_SOURCE_REF（ref 格式不对，必须是 seq-<数字> 或 turn-<数字>）
 * 或 E_SOURCE_UNRESOLVED（ref 解析不到任何事件），validateEntries 返回 ok=false，
 * 于是 renderHandover() 直接抛 HandoffValidationError、**交接包根本发不出去**。
 * 补错的后果同样确定：statement 在原文里找得到、但不在那个 ref 指向的事件里 →
 * E_SOURCE_MISMATCH（entry-rules.js:616-630，allowAttributionMismatch 打开时降为 warning）。
 *
 * ### 约定 ②：verifyStatements(entries, sourceText) 的 sourceText 必须是**未打码原文**
 *
 * src/ai-channel.js:135-167 的 redactText() 只用于**送给模型的那份副本**
 * （:138-139 注释写死："调用方必须用返回的 text 建批次、跑 AI；
 *   校验器（S4）用的永远是**未打码的原文**，否则 AI 回出来的条目会对不上原文"）。
 * 所以：
 *   - 送模型：用 redactText() 之后的文本 → 模型照着打码后的文本逐字抄；
 *   - 回查：必须用**同一批的未打码原文**。
 *
 * 若误用打码副本回查：模型抄的是 "api_key=REDACTED"，原文里是真实密钥 →
 * 精确命中失败、stripWhitespace 兜底也失败 → 整批 statement 被判 statement_not_found，
 * 交接包静默降级成规则版。反过来若误用打码文本送模型、却用打码文本回查，
 * 则校验形同虚设（校验的是打码串而不是原文）。
 */

// ===========================================================================
// 一、常量（与 entry-rules.js 保持一致，不许自创）
// ===========================================================================

/** 允许的 kind：逐字抄 src/entry-rules.js:67-76 的 ENTRY_KINDS。 */
const REFINE_ENTRY_KINDS = Object.freeze([
  'goal',            // 目标
  'decision',        // 决定
  'constraint',      // 约束
  'prohibition',     // 禁令
  'rejected_option', // 被否决的选项（死路）★ 必须带 rationale（entry-rules.js:82 / :570-582 强制）
  'open_issue',      // 未决问题
  'tool_schema',     // 工具约束
  'permission',      // 权限
])

/** 允许的 status：逐字抄 src/entry-rules.js:79 的 ENTRY_STATUSES。 */
const REFINE_ENTRY_STATUSES = Object.freeze(['adopted', 'rejected', 'open', 'superseded'])

/**
 * 精炼提示词正文 —— **逐字**取自 docs/方案-AI精炼-v2.md 第 124-141 行（第四章的代码块）。
 * 一个字都不许改：这份文案是评审过的契约，改字等于改契约。
 * 用字符串数组 join 而不是模板字符串：内联进 client.js 时不会被反引号坑到。
 */
const REFINE_PROMPT_LINES = Object.freeze([
  '你是上下文精炼器。下面是一段会话素材。',
  '',
  '【任务】',
  '1. 从素材中挑出真正属于以下类型的**原句**：',
  '   - goal（目标）、constraint（约束）、prohibition（禁令）',
  '   - decision（决定）、rejected_option（放弃的方案，必须带原因）',
  '2. 每条原句**逐字复制**，一个字都不许改（不许改写、不许缩写、不许概括）',
  '3. 为每条写 rationale（为什么）',
  '4. 补充：learnings（非显然发现）、pointers（关键文件或命令）、nextSteps（下一步建议）',
  '',
  '【输出】只输出 JSON，格式：',
  '{ "entries": [{ "kind":"constraint", "statement":"<原句逐字>", "rationale":"<为什么>", "blocking":false }],',
  '  "learnings": [], "pointers": [], "nextSteps": [] }',
  '',
  '【铁律】statement 必须能在素材里原样搜到。改成自己的话 = 这一条作废。',
])

// ===========================================================================
// 二、错误类型（一律带 code，调用方按 code 分流，不看 message 文案）
// ===========================================================================

/**
 * 精炼层的统一错误。code 是稳定标识：
 *   REFINE_BAD_INPUT      入参类型不对（编程错误）
 *   REFINE_EMPTY_OUTPUT   模型什么都没返回
 *   REFINE_BAD_JSON       抠出来的东西不是合法 JSON
 *   REFINE_NOT_OBJECT     根节点不是对象（是数组/标量）
 *   REFINE_BAD_ENTRIES    entries 缺失或不是数组
 *   REFINE_BAD_ENTRY      某一条条目不是对象
 *   REFINE_BAD_KIND       kind 不在允许集合内
 *   REFINE_BAD_STATEMENT  statement 为空/不是字符串
 *   REFINE_BAD_BLOCKING   blocking 没有显式给 true/false
 *   REFINE_BAD_STATUS     status 不在允许集合内
 *   REFINE_BAD_LIST       learnings/pointers/nextSteps 不是数组
 *   REFINE_BAD_SOURCE     verifyStatements 的 sourceText 不是字符串
 */
class RefineError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'RefineError'
    this.code = code
    if (detail && typeof detail === 'object') this.detail = detail
  }
}

// ===========================================================================
// 三、空白工具（逐字抄 entry-rules.js，保证两处判据完全一致）
// ===========================================================================

/** 折叠空白（展示用）。抄 src/entry-rules.js:198-200 collapseWhitespace。 */
function refineCollapseWhitespace(s) {
  return String(s).replace(/\s+/g, ' ').trim()
}

/**
 * 去掉全部空白（"仅空白不同"的兜底判定专用）。
 * 抄 src/entry-rules.js:210-212 stripWhitespace —— 注释见 :202-209：
 * AI 可能把一句原文拆成两行喂回来，needle 比原文多一个换行，折叠后仍不相等；
 * 去掉空白后相等 ⇒ 文字逐字一致、只是排版不同 ⇒ 放行但记 warning。
 */
function refineStripWhitespace(s) {
  return String(s).replace(/\s+/g, '')
}

// ===========================================================================
// 四、① 提示词
// ===========================================================================

/**
 * 生成某一批的提示词。
 *
 * @param {{
 *   batchText: string,          // 本批素材（已按 seq 打上 [类型#序号] 标记的纯文本）
 *   batchIndex?: number,        // 0 基批次下标（缺省 0）
 *   batchCount?: number,        // 总批数（缺省 1）
 *   sourceTitle?: string,       // 来源会话标题（只做提示，不参与校验）
 *   suspects?: Array<{seq?:number, level?:string, text?:string}>, // 规则初筛的疑似条目
 * }} input
 * @returns {{system:string, user:string, text:string, messages:Array, meta:object}}
 *   system  = 第四章那段正文（逐字）
 *   user    = 批次头 + 疑似条目提示 + 素材包裹
 *   messages= 可直接塞给 session.prompt 的 [{role,content:[{type:'text',text}]}]，
 *             形状对齐 src/ai-channel.js:392-401 buildBatchMessages
 */
function buildRefinePrompt(input) {
  const args = input ?? {}
  if (typeof args.batchText !== 'string') {
    throw new RefineError('REFINE_BAD_INPUT', 'batchText 必须是字符串（收到 ' + typeof args.batchText + '）')
  }
  const batchIndex = Number.isFinite(args.batchIndex) ? Math.floor(args.batchIndex) : 0
  const batchCount = Number.isFinite(args.batchCount) && args.batchCount > 0 ? Math.floor(args.batchCount) : 1
  const sourceTitle = typeof args.sourceTitle === 'string' ? args.sourceTitle.trim() : ''
  const suspects = Array.isArray(args.suspects) ? args.suspects : []

  const head = [
    '这是会话原文的第 ' + (batchIndex + 1) + ' / ' + batchCount + ' 批（共 ' + args.batchText.length + ' 字符）。',
    sourceTitle === '' ? '' : '来源会话：' + sourceTitle,
    '只挑本批里出现的原句；本批没出现的一律不要输出。',
    'statement 必须逐字复制下面「素材开始 / 素材结束」之间的文本，一个字都不许改。',
    '不要输出 markdown 代码围栏，只输出一个 JSON 对象。',
  ].filter((line) => line !== '')

  const hints = []
  if (suspects.length > 0) {
    // 只按 seq 提示，不塞大段原文（与 src/ai-channel.js:373-379 同一设计：规则初筛给 AI 兜底）
    hints.push('')
    hints.push('【规则初筛的疑似约束（可能误判，需你判断真假）】')
    for (const s of suspects.slice(0, 120)) {
      const seq = s && Number.isFinite(s.seq) ? s.seq : '?'
      const level = s && s.level === 'strong' ? '[强]' : '[弱]'
      const text = s && typeof s.text === 'string' ? s.text : ''
      hints.push('- seq-' + seq + ' ' + level + ' ' + text.slice(0, 200))
    }
  }

  const marker = '第 ' + (batchIndex + 1) + ' 批'
  const user = [
    head.join('\n') + (hints.length > 0 ? '\n' + hints.join('\n') : ''),
    '',
    '===== ' + marker + '素材开始 =====',
    args.batchText,
    '===== ' + marker + '素材结束 =====',
  ].join('\n')

  const system = REFINE_PROMPT_LINES.join('\n')

  return {
    system: system,
    user: user,
    text: system + '\n\n' + user,
    messages: [
      { role: 'system', content: [{ type: 'text', text: system }] },
      { role: 'user', content: [{ type: 'text', text: user }] },
    ],
    meta: { batchIndex: batchIndex, batchCount: batchCount, sourceTitle: sourceTitle, chars: args.batchText.length },
  }
}

// ===========================================================================
// 五、② 输出解析
// ===========================================================================

/** 去掉 markdown 围栏与前后废话，抠出 JSON 对象的文本片段。 */
function refineExtractJson(text) {
  let t = text.trim()
  const fence = String.fromCharCode(96, 96, 96)
  const firstFence = t.indexOf(fence)
  if (firstFence !== -1) {
    const firstNl = t.indexOf('\n', firstFence)
    const lastFence = t.lastIndexOf(fence)
    if (firstNl !== -1 && lastFence > firstNl) t = t.slice(firstNl + 1, lastFence).trim()
  }
  if (!t.startsWith('{')) {
    const start = t.indexOf('{')
    const end = t.lastIndexOf('}')
    if (start !== -1 && end > start) t = t.slice(start, end + 1)
  }
  return t
}

/** 只收字符串数组；对象取 .text 字段（对齐 renderer.js:164-180 asStringList 的宽容度）。 */
function refineToStringList(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new RefineError('REFINE_BAD_LIST', label + ' 必须是数组，收到 ' + typeof value)
  }
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) out.push(item.trim())
    } else if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim().length > 0) {
      out.push(item.text.trim())
    }
  }
  return out
}

/** 归一化一条条目。只搬不改：不补内容、不改 statement 的文字（对齐 entry-rules.js:126-182 normalizeEntry）。 */
function refineNormalizeAiEntry(raw, index) {
  const label = '第 ' + (index + 1) + ' 条'
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RefineError('REFINE_BAD_ENTRY', label + '不是对象', { entryIndex: index })
  }

  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
  if (REFINE_ENTRY_KINDS.indexOf(kind) === -1) {
    throw new RefineError(
      'REFINE_BAD_KIND',
      label + '的 kind「' + kind + '」不在允许集合内（' + REFINE_ENTRY_KINDS.join('/') + '）',
      { entryIndex: index }
    )
  }

  // trim 与 entry-rules.js:172 一致（那边也是 trim 后当 statement 用）
  const statement = typeof raw.statement === 'string' ? raw.statement.trim() : ''
  if (statement === '') {
    throw new RefineError('REFINE_BAD_STATEMENT', label + '的 statement 为空或不是字符串', { entryIndex: index })
  }

  // blocking 必须显式给出（entry-rules.js:557-564 强制 E_INVALID_BLOCKING，这里提前炸，别等到校验阶段）
  if (raw.blocking !== true && raw.blocking !== false) {
    throw new RefineError(
      'REFINE_BAD_BLOCKING',
      label + '的 blocking 必须显式写 true 或 false，实际是 ' +
        JSON.stringify(raw.blocking === undefined ? '<缺失>' : raw.blocking),
      { entryIndex: index }
    )
  }

  let status = 'adopted'
  if (typeof raw.status === 'string' && raw.status.trim() !== '') {
    status = raw.status.trim()
    if (REFINE_ENTRY_STATUSES.indexOf(status) === -1) {
      throw new RefineError(
        'REFINE_BAD_STATUS',
        label + '的 status「' + status + '」不在允许集合内（' + REFINE_ENTRY_STATUSES.join('/') + '）',
        { entryIndex: index }
      )
    }
  }

  // source：**绝不编造**。模型没给就留空 ref，由调用方按批次的 seq 区间补
  // （entry-rules.js:585-608 要求 ref 形如 seq-<数字> / turn-<数字>）。
  const sourceRaw = raw.source
  let source = { ref: '' }
  if (typeof sourceRaw === 'string') {
    source = { ref: sourceRaw.trim() }
  } else if (sourceRaw && typeof sourceRaw === 'object' && !Array.isArray(sourceRaw)) {
    source = { ref: typeof sourceRaw.ref === 'string' ? sourceRaw.ref.trim() : '' }
    if (typeof sourceRaw.established_at === 'string' && sourceRaw.established_at.length > 0) {
      source.established_at = sourceRaw.established_at
    }
  }

  let supersedes = []
  if (Array.isArray(raw.supersedes)) {
    supersedes = raw.supersedes.filter((x) => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
  } else if (typeof raw.supersedes === 'string' && raw.supersedes.trim().length > 0) {
    supersedes = [raw.supersedes.trim()]
  }

  // id 一律重新分配（对齐 ai-channel.js:568-576 assignIds：AI 给的 id 不可信、且必须可复现）
  const entry = {
    id: 'E' + (index + 1),
    kind: kind,
    statement: statement,
    status: status,
    source: source,
    supersedes: supersedes,
    blocking: raw.blocking,
  }
  const rationale = typeof raw.rationale === 'string' ? raw.rationale.trim() : ''
  if (rationale !== '') entry.rationale = rationale
  return entry
}

/**
 * 从模型回复里抽出精炼结果。
 *
 * 容忍：markdown 代码围栏（带 json 标注的与不带的都行）、JSON 前后的解释文字。
 * 不容忍（抛 RefineError，带 code）：根不是对象、entries 不是数组、
 * kind/statement/blocking/status 不合法、learnings 等不是数组。
 *
 * @param {string} text 模型回复原文
 * @returns {{entries:Array, learnings:Array, pointers:Array, nextSteps:Array}}
 */
function parseRefineOutput(text) {
  if (typeof text !== 'string') {
    throw new RefineError('REFINE_BAD_INPUT', 'parseRefineOutput 需要字符串，收到 ' + typeof text)
  }
  const trimmed = text.trim()
  if (trimmed === '') throw new RefineError('REFINE_EMPTY_OUTPUT', '模型输出为空')

  const candidate = refineExtractJson(trimmed)
  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch (error) {
    throw new RefineError('REFINE_BAD_JSON', '模型输出不是合法 JSON：' + error.message, {
      sample: trimmed.slice(0, 400),
    })
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RefineError('REFINE_NOT_OBJECT', '模型输出的根节点必须是 JSON 对象（不是数组/标量）', {
      sample: trimmed.slice(0, 400),
    })
  }
  if (!Array.isArray(parsed.entries)) {
    throw new RefineError('REFINE_BAD_ENTRIES', 'entries 缺失或不是数组', {
      got: parsed.entries === undefined ? '<缺失>' : typeof parsed.entries,
    })
  }

  const entries = parsed.entries.map((raw, index) => refineNormalizeAiEntry(raw, index))

  return {
    entries: entries,
    learnings: refineToStringList(parsed.learnings, 'learnings'),
    pointers: refineToStringList(parsed.pointers, 'pointers'),
    nextSteps: refineToStringList(parsed.nextSteps, 'nextSteps'),
  }
}

// ===========================================================================
// 六、③ 原文回查（口径与 entry-rules.js:610-656 完全一致）
// ===========================================================================

/** 去重键：kind + 去空白 statement。抄 src/ai-channel.js:508-512 entryKey。 */
function refineEntryKey(entry) {
  const kind = entry && entry.kind !== undefined ? entry.kind : ''
  const statement = entry && entry.statement !== undefined ? entry.statement : ''
  return String(kind) + '#' + refineStripWhitespace(statement)
}

/**
 * 逐条检查 statement 是否为 sourceText 的**逐字子串**。
 *
 * 判据（照抄 entry-rules.js:610-656，不许另立）：
 *   1. sourceText.indexOf(statement) !== -1        → 通过（exact=true）
 *   2. 否则 stripWhitespace 后 includes            → 通过但标 whitespaceOnly（entry-rules.js:634-645 记 warning）
 *   3. 都不中                                       → 不通过（对应 E_STATEMENT_NOT_FOUND，:646-653）
 *   另外：空 statement、与前面重复的条目 → 丢进 dropped（附 reason）。
 *
 * @param {Array<{kind?:string, statement?:string}>} entries
 * @param {string} sourceText 本批原文（必须是送模型时那一批的**未打码**原文）
 * @returns {{valid:Array, invalid:Array, dropped:Array}}
 *   valid   [{entry, index, exact, whitespaceOnly, at}]  at=首次命中偏移，-1 表示空白兜底命中
 *   invalid [{entry, index, statement, reason:'statement_not_found'}]
 *   dropped 本次实际剔除的全部条目（invalid ∪ 空 statement ∪ 重复），每项带 reason
 */
function verifyStatements(entries, sourceText) {
  if (typeof sourceText !== 'string') {
    throw new RefineError('REFINE_BAD_SOURCE', 'verifyStatements 的 sourceText 必须是字符串，收到 ' + typeof sourceText)
  }
  const list = Array.isArray(entries) ? entries : []
  const valid = []
  const invalid = []
  const dropped = []
  const seen = new Set()

  for (let index = 0; index < list.length; index++) {
    const entry = list[index]
    const statement = entry && typeof entry.statement === 'string' ? entry.statement : ''

    if (statement.trim() === '') {
      dropped.push({ entry: entry, index: index, statement: statement, reason: 'empty_statement' })
      continue
    }

    const key = refineEntryKey(entry)
    if (seen.has(key)) {
      dropped.push({ entry: entry, index: index, statement: statement, reason: 'duplicate' })
      continue
    }

    const at = sourceText.indexOf(statement)
    if (at !== -1) {
      seen.add(key)
      valid.push({ entry: entry, index: index, exact: true, whitespaceOnly: false, at: at })
      continue
    }

    // 仅空白不同的兜底：不放行改字，只放过排版差异
    const strippedNeedle = refineStripWhitespace(statement)
    if (strippedNeedle !== '' && refineStripWhitespace(sourceText).indexOf(strippedNeedle) !== -1) {
      seen.add(key)
      valid.push({ entry: entry, index: index, exact: false, whitespaceOnly: true, at: -1 })
      continue
    }

    invalid.push({ entry: entry, index: index, statement: statement, reason: 'statement_not_found' })
    dropped.push({ entry: entry, index: index, statement: statement, reason: 'statement_not_found' })
  }

  return { valid: valid, invalid: invalid, dropped: dropped }
}

// ===========================================================================
// 七、④ 跨批合并（语义照抄 ai-channel.js:499-566，只拼接+去重，绝不二次总结）
// ===========================================================================

/**
 * 合并多批的精炼结果。
 *
 * 规则（逐条对齐 ai-channel.js:514-521 的注释）：
 *   - 按 kind + 去空白 statement 去重，**先出现的留**；
 *   - 同一条在后续批次又出现时，只把更完整的字段补进来
 *     （rationale / supersedes / established_at / blocking，见 :551-560）；
 *   - 若后来那条 statement 比已留的更长且包含它，换成更长的（:552-554）；
 *   - **不排序、不改写 statement、不做任何二次总结**；
 *   - learnings / pointers / nextSteps 只做「拼接 + 去重」，一句都不改。
 *
 * @param {Array<{batchIndex?:number, entries?:Array, learnings?:Array, pointers?:Array, nextSteps?:Array}>} perBatchResults
 * @returns {{entries:Array, learnings:Array, pointers:Array, nextSteps:Array, duplicates:Array}}
 *   entries 的 id 会重排成 E1…En（对齐 ai-channel.js:568-576 assignIds），可直接喂
 *   entry-rules.js validateEntries() 与 renderer.js renderHandover() 的 ai 字段。
 */
function mergeBatches(perBatchResults) {
  const batches = Array.isArray(perBatchResults) ? perBatchResults : []
  const kept = new Map()
  const order = []
  const duplicates = []

  for (let bi = 0; bi < batches.length; bi++) {
    const batch = batches[bi]
    const batchIndex = batch && Number.isFinite(batch.batchIndex) ? batch.batchIndex : bi
    const entries = batch && Array.isArray(batch.entries) ? batch.entries : []
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const key = refineEntryKey(entry)
      const existing = kept.get(key)
      if (existing === undefined) {
        const copy = {
          id: entry.id,
          kind: entry.kind,
          statement: entry.statement,
          status: entry.status,
          source: Object.assign({}, entry.source),
          supersedes: Array.isArray(entry.supersedes) ? entry.supersedes.slice() : [],
          blocking: entry.blocking,
          _batch: batchIndex,
        }
        if (entry.rationale !== undefined) copy.rationale = entry.rationale
        kept.set(key, copy)
        order.push(key)
        continue
      }
      duplicates.push({ batchIndex: batchIndex, droppedKey: key, keptFrom: existing._batch })
      if (existing.rationale === undefined && entry.rationale !== undefined) existing.rationale = entry.rationale
      const es = String(entry.statement)
      const xs = String(existing.statement)
      if (es.indexOf(xs) === -1 && xs.indexOf(es) !== -1) existing.statement = entry.statement
      const refs = Array.isArray(entry.supersedes) ? entry.supersedes : []
      for (const ref of refs) if (existing.supersedes.indexOf(ref) === -1) existing.supersedes.push(ref)
      if (existing.source && existing.source.established_at === undefined &&
          entry.source && entry.source.established_at !== undefined) {
        existing.source.established_at = entry.source.established_at
      }
      if (existing.blocking !== true && entry.blocking === true) existing.blocking = true
    }
  }

  const entries = order.map((key, index) => {
    const copy = Object.assign({}, kept.get(key))
    copy.id = 'E' + (index + 1)   // 对齐 ai-channel.js:568-576 assignIds
    return copy
  })

  const mergeList = (field) => {
    const seen = new Set()
    const out = []
    for (const batch of batches) {
      const list = batch && Array.isArray(batch[field]) ? batch[field] : []
      for (const item of list) {
        if (typeof item !== 'string' || item.trim().length === 0) continue
        const key = refineStripWhitespace(item)
        if (seen.has(key)) continue
        seen.add(key)
        out.push(item)
      }
    }
    return out
  }

  return {
    entries: entries,
    learnings: mergeList('learnings'),
    pointers: mergeList('pointers'),
    nextSteps: mergeList('nextSteps'),
    duplicates: duplicates,
  }
}
