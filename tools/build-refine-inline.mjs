/**
 * 生成 src/refine-prompt.inline.js —— 可原样粘进 lib/client.js 的内联副本。
 *
 * 跑法：node tools/build-refine-inline.mjs
 *
 * 为什么需要这个脚本（而不是手抄）：
 *   t1 实测（docs/运行时能力实测.md 第 10 节，结论 C1）证明 lib/client.js 的
 *   factory(require) 只认 11 个平台种子词 + 已注册 factory 的包 id，
 *   require('dsh-session-handoff/refine-prompt') 与动态 import() 全部失败。
 *   ⇒ 运行时必须用内联副本；但内联副本**不能手抄**，否则真源一改就漂移。
 *
 * 做法：读 src/refine-prompt.js，砍掉末尾「八、导出」整段（含 export 块与其说明注释），
 *       其余内容**逐字保留**，前面加一段构建产物声明头。
 *
 * 幂等：输出只由 (真源内容 + 本脚本常量) 决定，不含时间戳，重复执行结果字节一致。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..')
const SRC = join(ROOT, 'src', 'refine-prompt.js')
const OUT = join(ROOT, 'src', 'refine-prompt.inline.js')

/** 真源里「八、导出」这一节的起始横幅；从这里往后全部砍掉。 */
const CUT_MARKER = [
  '// ===========================================================================',
  '// 八、导出',
].join('\n')

/** 构建产物声明头。注意：本段里刻意不出现反引号，也不出现 import/export 关键字带空格的形式。 */
const HEADER = [
  '/* ===========================================================================',
  ' * ★ 构建产物，请勿手改 —— 真源是 src/refine-prompt.js',
  ' * ===========================================================================',
  ' *',
  ' * 本文件由 tools/build-refine-inline.mjs 自动生成，内容 = 真源去掉末尾「导出」那一节，',
  ' * 逐字保留其余部分。',
  ' *',
  ' * 为什么要它：docs/运行时能力实测.md 第 10 节结论 C1【实测】—— lib/client.js 的',
  ' *   factory(require) 只认 11 个平台种子词 + 已注册 factory 的包 id；',
  ' *   require("dsh-session-handoff/refine-prompt") 与浏览器动态 import() 一律失败。',
  ' *   ⇒ 运行时只能用这份内联副本；src/refine-prompt.js 只作源码真源与单测对象。',
  ' *',
  ' * 【改逻辑的正确流程】',
  ' *   1. 改 src/refine-prompt.js（真源）；',
  ' *   2. node tools/build-refine-inline.mjs（重新生成本文件）；',
  ' *   3. node tools/selftest-refine-inline.mjs（自测：无 import-export、无反引号、',
  ' *      new Function 能取出四个函数、且与 ESM 版行为逐条等价）；',
  ' *   4. 把本文件内容原样粘进 lib/client.js。**永远不要直接改本文件。**',
  ' *',
  ' * 【粘进 lib/client.js 的哪个位置】',
  ' *   window.__ModuleLoader__.load({ id: "dsh-session-handoff", factory: (require) => { ... } })',
  ' *   的 factory 闭包**内部**，建议放在 buildHandoverPack 定义之前的常量区附近',
  ' *   （即 lib/client.js 现有 "四阶段进度" 注释块之前），与其它 const/function 同层。',
  ' *   原因：本块全是 function 声明与 const，同层即可被 buildHandoverPack 及其调用方直接引用，',
  ' *   不需要任何挂载动作；也不要放进 CSS 模板字符串区域。',
  ' *',
  ' * 【格式硬约束（已由生成脚本与自测双重保证）】',
  ' *   · 不含任何 ESM 导入导出语句（不是模块，是闭包内的一段代码）；',
  ' *   · 全文没有反引号字符 —— client.js 里有 CSS 模板串，反引号会提前闭合；',
  ' *   · 字符串一律单引号；不使用嵌套注释定界符；',
  ' *   · 不 require 任何东西（factory 的 require 解析不了本项目的子路径）。',
  ' *',
  ' * 【标识符冲突核查】【实测】grep lib/client.js 全文：',
  ' *   REFINE_PROMPT_LINES / REFINE_ENTRY_KINDS / REFINE_ENTRY_STATUSES / RefineError /',
  ' *   buildRefinePrompt / parseRefineOutput / verifyStatements / mergeBatches /',
  ' *   refineEntryKey / refineStripWhitespace / refineCollapseWhitespace /',
  ' *   refineExtractJson / refineToStringList / refineNormalizeAiEntry',
  ' *   —— 以上 14 个名字在 lib/client.js 里**一个都不存在**（命中 0），可直接使用，无需改名。',
  ' *   lib/client.js 里唯一含 refine 字样的地方是字符串与注释（progress.refine 等），不构成冲突。',
  ' * =========================================================================== */',
  '',
].join('\n')

let source = readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n')

const cut = source.indexOf(CUT_MARKER)
if (cut < 0) {
  console.error('生成失败：真源里找不到「八、导出」这一节的横幅，拒绝猜测切割点。')
  process.exit(1)
}
source = source.slice(0, cut).replace(/\s+$/, '') + '\n'

const out = HEADER + source

// 生成期自检：不满足就直接失败，绝不写出一份会炸 client.js 的产物
const problems = []
if (out.indexOf(String.fromCharCode(96)) !== -1) problems.push('产物里出现反引号')
const codeOnly = out.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
if (/(^|[^A-Za-z0-9_$])import([^A-Za-z0-9_$]|$)/.test(codeOnly)) problems.push('代码区出现 import')
if (/(^|[^A-Za-z0-9_$])export([^A-Za-z0-9_$]|$)/.test(codeOnly)) problems.push('代码区出现 export')
if (/\brequire\s*\(/.test(codeOnly)) problems.push('代码区出现 require 调用')
if (problems.length > 0) {
  console.error('生成失败（生成期自检未过）：' + problems.join('；'))
  process.exit(1)
}

writeFileSync(OUT, out, 'utf8')

console.log('已生成 ' + OUT)
console.log('  真源 ' + readFileSync(SRC, 'utf8').length + ' 字符 → 产物 ' + out.length + ' 字符')
console.log('  代码区 import/export/require 检查：通过；反引号检查：通过')
