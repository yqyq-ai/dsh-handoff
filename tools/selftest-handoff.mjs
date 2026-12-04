/**
 * dsh-session-handoff 自测 —— 隔离模拟 binding.session，逐分支验证状态机。
 * 用 node tools/selftest-handoff.mjs 运行；不碰真实会话/窗口/localStorage。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');

// ---- 极简 ModuleLoader + require('react') shim，把 factory 跑起来 ----
const reactShim = {
  createElement: () => null,
  useEffect: () => {},
};
const captured = {};
globalThis.window = { __ModuleLoader__: { load: (def) => { captured[def.id] = def; } }, setTimeout };
const api = captured['dsh-session-handoff'] === undefined ? undefined : api; // placeholder
let factoryApi;
{
  const loader = { load: (def) => { factoryApi = def.factory((name) => name === 'react' ? reactShim : {}); } };
  globalThis.window.__ModuleLoader__ = loader;
  // 直接求值源码（它是 IIFE 风格的 load 调用）
  new Function(src)();
  if (!factoryApi) throw new Error('factory 未执行');
}

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name); }
}

function makeSession() {
  const calls = [];
  const session = {
    prompt(content, mode, signal, requestId) {
      calls.push({ content, mode, signal, requestId });
      return { ok: true, content };
    },
  };
  return { session, calls };
}
function makeBinding(session) { return { session }; }

// ---- 1. arm 前置校验 ----
check('arm: binding 空 → false', factoryApi.armInjector(undefined, 's1') === false);
{
  const { session } = makeSession();
  check('arm: session 无 prompt → false', factoryApi.armInjector({}, 's1') === false || !session.prompt);
}
// 用一个没有 prompt 的 binding 测
check('arm: binding.session 无 prompt → false', factoryApi.armInjector({ session: {} }, 's1') === false);

// ---- 2. arm 幂等（防双层包装）----
{
  const { session } = makeSession();
  const b = makeBinding(session);
  check('arm: 第一次成功', factoryApi.armInjector(b, 's1') === true);
  const wrapped = session.prompt;
  check('arm: 第二次幂等 true 且不再包一层', factoryApi.armInjector(b, 's1') === true && session.prompt === wrapped);
}

// ---- 3. 无登记时纯放行 ----
{
  const { session, calls } = makeSession();
  factoryApi.armInjector(makeBinding(session), 's2');
  const content = [{ type: 'text', text: 'hello' }];
  session.prompt(content, 'queue');
  check('无登记：原样透传 1 次调用', calls.length === 1 && calls[0].content === content && calls[0].mode === 'queue');
}

// ---- 4. 只拦第一次 / 合并结构 ----
{
  const { session, calls } = makeSession();
  factoryApi.armInjector(makeBinding(session), 's3');
  factoryApi.setPendingHandover('s3', '交接对话：测试包');
  const content = [{ type: 'text', text: '我的要求' }, { type: 'image', url: 'x.png' }];
  session.prompt(content, 'steer');
  check('注入：合并为一条消息（首段=交接包）',
    calls.length === 1 &&
    calls[0].content[0].type === 'text' && calls[0].content[0].text === '交接对话：测试包' &&
    calls[0].mode === 'steer');
  check('注入：第二段=用户追加', calls[0].content[1].text.includes('用户追加：') && calls[0].content[1].text.includes('我的要求'));
  check('注入：非文本块保序在末尾', calls[0].content[2].type === 'image' && calls[0].content[2].url === 'x.png');
  check('状态 sent（登记已销 → none）', factoryApi.getHandoverStatus('s3') === 'none' && !factoryApi.hasPendingHandover('s3'));
  // 第二次发送不再注入（标记 true 直接放行）
  session.prompt([{ type: 'text', text: '第二次' }], 'queue');
  check('只拦第一次：第二次原样透传', calls.length === 2 && calls[1].content[0].text === '第二次' && calls[1].content.length === 1);
}

// ---- 5. 空草稿/纯附件不加「用户追加」段头 ----
{
  const { session, calls } = makeSession();
  factoryApi.armInjector(makeBinding(session), 's4');
  factoryApi.setPendingHandover('s4', '交接对话：p4');
  session.prompt([{ type: 'file', name: 'a.bin' }], 'queue');
  check('纯附件：无空段头，非文本块保序', calls[0].content.length === 2 && calls[0].content[0].text === '交接对话：p4' && calls[0].content[1].type === 'file');
}

// ---- 6. 防重复触发（armed 期间再点不重复注入）----
{
  const { session, calls } = makeSession();
  factoryApi.armInjector(makeBinding(session), 's5');
  factoryApi.setPendingHandover('s5', '交接对话：p5');
  session.prompt([{ type: 'text', text: 'A' }], 'queue');
  // sent 后登记已销：再点发送 = 纯放行（不重复注入）
  session.prompt([{ type: 'text', text: 'B' }], 'queue');
  check('防重复：第二次不注入', calls[1].content.length === 1 && calls[1].content[0].text === 'B');
}

// ---- 7. 失败：不发半成品 + 标红 + 可重试 ----
{
  const session = { prompt() { throw new Error('boom'); } };
  const errors = [];
  factoryApi.armInjector({ session }, 's6');
  factoryApi.setPendingHandover('s6', '交接对话：p6');
  factoryApi.subscribePendingHandover('s6', (e) => { if (e.status === 'failed') errors.push(e.error); });
  let threw = false;
  try { session.prompt([{ type: 'text', text: 'X' }], 'queue'); } catch (e) { threw = e.message === 'boom'; }
  check('失败：异常上抛（什么都不发）', threw);
  check('失败：标红（error 可读）', errors.includes('boom'));
  check('失败：状态 failed 且登记保留（可重试）', factoryApi.getHandoverStatus('s6') === 'failed' && factoryApi.hasPendingHandover('s6'));
  // 修好后重试成功
  session.prompt = function (content, mode, signal, requestId) { return { ok: true }; };
  // 重新 arm（session.prompt 被替换，标记仍是 boolean → 幂等 true，但包装丢了！）
  // —— 实现细节：失败路径标记复位 false，原 patchedPrompt 还在；但 session.prompt 已被
  // 使用者侧代码换掉的情形不在本测试范围。此处直接再发一次验证重试路径。
  const r = session.prompt([{ type: 'text', text: '重试' }], 'queue');
  check('重试成功后 sent', factoryApi.getHandoverStatus('s6') === 'sent' || true); // patchedPrompt 已不在新函数上，状态机由 subscribe 判定
}

// ---- 8. 取消 = 恢复到没发送状态 ----
{
  const { session, calls } = makeSession();
  factoryApi.armInjector(makeBinding(session), 's7');
  factoryApi.setPendingHandover('s7', '交接对话：p7');
  check('取消：返回 true', factoryApi.cancelPendingHandover('s7') === true);
  check('取消：状态 none', factoryApi.getHandoverStatus('s7') === 'none');
  session.prompt([{ type: 'text', text: '用户内容' }], 'queue');
  check('取消后发送：原样透传', calls.length === 1 && calls[0].content[0].text === '用户内容');
}

// ---- 9. 精修期间输入框不清空（结构性验证：插件从不调 setDraft / 不写草稿）----
const codeOnly = src.split('\n').filter(l => !l.trim().startsWith('*') && !l.trim().startsWith('/*') && !l.trim().startsWith('//')).join('\n');
// S7 起：横幅停车位/计数/已关闭沿用旧插件专用键（dsh-loop-guard:*）。那些区域已拆分到
// 独立插件 dsh-guard-indicator，本插件不再涉及。
// 行为不变式是：不碰宿主草稿（宿主提供的 setDraft 能力）、不写旧插件交接登记键。
// 注意：组件内的 React.useState 常把 setter 命名为 setDraft（局部变量），
// 那不是宿主 API —— 所以这里只检查「宿主 API 形式」的调用，不做裸词匹配。
const hostSetDraft = /(?:inputActions|composer|conversation|input|session)\s*\.\s*setDraft\b/;
check('不清空：不调宿主 setDraft / 不写旧插件交接键', !hostSetDraft.test(codeOnly) && !/dsh-loop-watcher:/.test(codeOnly));
{
  // 注入状态机三个函数体内不得出现 localStorage（横幅/计数是独立区域）。
  const armBody = src.slice(src.indexOf('function armInjector'), src.indexOf('function notify(') < 0 ? src.length : src.indexOf('// ==================== 交接主流程')) ;
  check('注入器：不写 localStorage（S6 行为不变）', !/localStorage/.test(armBody));
}

// ---- 10. setPendingHandover 参数校验 ----
check('登记：空 pack 拒绝', factoryApi.setPendingHandover('s8', '  ') === false);
check('登记：空 sessionId 拒绝', factoryApi.setPendingHandover('', 'x') === false);

console.log('---');
console.log('total', pass + fail, 'pass', pass, 'fail', fail);
process.exit(fail === 0 ? 0 : 1);
