/**
 * dsh-tool-restrict-none —— 给挂载它的 agent scope 关掉【全部全局工具】的极简行。
 *
 * ## 为什么需要它
 *
 * 方案 P10 想让「交接精炼」临时会话没有任何工具能力。实测（2026-11-08，本机 CDP）
 * 证明了「preset 不挂 tool-* 就等于没工具」**不成立**：
 *   · dsh-tools 的 view(scope) 会【无条件继承】host global 层的工具（lib/index.js:477-508）；
 *   · 宿主 global 层注册着 desktop_control / dsh_browser_* / mcp_connector_* /
 *     agent_teams_* / screen_view / working_directory 等 78 个工具；
 *   · complete:true 只压 systemPrompt 的 sections，不删 assembly.tools。
 *   ⇒ 实测精炼会话的 request/header.tools 有 78 个工具（含能操作鼠标键盘、能执行 JS 的）。
 *
 * ## 怎么关
 *
 * 用官方的 tools.restrict()（dsh-tools/lib/index.js:453-468）：
 *   · restrict 要求 scoped context（agent.ctx），本行的 ctx 正是 agent scope（同 dsh-persona 范式）；
 *   · 校验逻辑见 ToolLayer.admits()（lib/index.js:392-395）：
 *       filter.allow !== undefined && !filter.allow.has(name)  ⇒ 返回 false ⇒ 该工具不可见；
 *   · 传 allow: [] ⇒ new Set([])，对任何 name 都有 !has(name) ⇒ 所有全局工具一律不可见；
 *   · unknown 校验（lib/index.js:464-466）只检查传入的名字，空数组必然通过，不会抛错。
 *
 * 官方先例：dsh-subagent 就是这么做的（lib/index.js:396
 *   `if (composition.toolFilter !== void 0) childCtx.tools.restrict(composition.toolFilter)`）。
 *
 * ## 边界
 *
 * · 只作用于【挂载它的那个 agent scope】，不影响其它会话（restrict 会随 layer 生效范围收敛）。
 * · 本行自己注册的工具不受影响（view 里 own 层的注册绕过 restrictions）。
 * · 用 ctx.effect(...) 包裹：scope 卸载时自动撤销限制，不留残留。
 *
 * @module dsh-tool-restrict-none
 */

/** Cordis 插件名。 */
export const name = 'tool-restrict-none';

/** 依赖的工具注册表服务。 */
export const inject = ['tools'];

/**
 * 关掉本 agent scope 能看到的全部全局工具。
 * @param {object} ctx 挂载上下文（agent scope）。
 */
export function apply(ctx) {
  ctx.effect(function () {
    return ctx.tools.restrict({ allow: [] });
  }, 'tool-restrict-none.restrict()');
}
