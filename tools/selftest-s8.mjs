/**
 * dsh-session-handoff S8 自测 —— 进度状态机 / 菜单 id 改名 / 设置键（隔离模拟）。
 * node tools/selftest-s8.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');

const memStore = new Map();
const fakeStorage = {
  getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
  setItem: (k, v) => memStore.set(k, String(v)),
  removeItem: (k) => memStore.delete(k),
};
let api;
const reactShim = { createElement: () => null, useEffect: () => {}, useMemo: (fn) => fn() };
globalThis.window = {
  __ModuleLoader__: { load: (def) => { api = def.factory((n) => (n === 'react' ? reactShim : {})); } },
  setTimeout,
  localStorage: fakeStorage,
};
new Function(src)();
if (!api) throw new Error('factory 未执行');

let pass = 0, fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name); } };

// ---- 1. 必修项：MENU_ID 改名 ----
check('菜单 id：dsh-session-handoff.handover', src.includes("const MENU_ID = 'dsh-session-handoff.handover';"));
check('菜单 id：不再注册旧 id', !src.includes("id: 'dsh-session-handover.handover'") && !/MENU_ID = 'dsh-session-handover/.test(src));

// ---- 2. 进度状态机 ----
{
  const P = api.__progress;
  check('进度：初始 null', P.getHandoverProgress('s1') === null);
  check('进度：set 返回 true', P.setHandoverProgress('s1', { stage: 'read', detail: '2573 条事件' }) === true);
  check('进度：读回', P.getHandoverProgress('s1').stage === 'read' && P.getHandoverProgress('s1').detail === '2573 条事件');
  // 订阅推送
  let pushed = null;
  const unsub = api.subscribeHandoverProgress('s1', (e) => { pushed = e; });
  P.setHandoverProgress('s1', { stage: 'refine', detail: '第 2/4 批 · 已用 38,420 tokens' });
  check('进度：订阅推送 refine', pushed !== null && pushed.stage === 'refine' && pushed.detail.includes('2/4'));
  unsub();
  P.setHandoverProgress('s1', { stage: 'verify' });
  check('进度：退订后不推', pushed.stage === 'refine');
  // 取消：AbortSignal 被调 + 终态 cancelled
  let aborted = false;
  const signal = { abort: () => { aborted = true; } };
  P.setHandoverProgress('s2', { stage: 'refine', detail: 'x', cancel: signal });
  check('取消：返回 true 且 signal.abort 被调', api.cancelHandoverProgress('s2') === true && aborted === true);
  check('取消：终态 cancelled', P.getHandoverProgress('s2').stage === 'cancelled');
  // 无 signal 也能取消（纯状态）
  P.setHandoverProgress('s3', { stage: 'verify' });
  check('取消：无 signal 纯置态', api.cancelHandoverProgress('s3') === true && P.getHandoverProgress('s3').stage === 'cancelled');
  check('取消：无登记返回 false', api.cancelHandoverProgress('nope') === false);
  // clear
  check('清除：clear 后为 null', P.clearHandoverProgress('s2') === true && P.getHandoverProgress('s2') === null);
  // 参数校验
  check('进度：非法参数拒绝', P.setHandoverProgress('', {}) === false && P.setHandoverProgress('s1', null) === false);
}

// ---- 3. 设置键（模型）----
{
  const S = api.__settings;
  check('模型：默认 session/无 provider/无 model', JSON.stringify(S.resolveModelSettings()) === JSON.stringify({ mode: 'session', provider: '', model: '' }));
  check('模型：写 provider 模式', S.writeModelSettings({ mode: 'provider', provider: ' glm-x ' }) === true);
  check('模型：读回 provider 已去空白', S.resolveModelSettings().mode === 'provider' && S.resolveModelSettings().provider === 'glm-x');
  check('模型：切回 session 清 provider', S.writeModelSettings({ mode: 'session' }) === true && S.resolveModelSettings().provider === '');
  // v0.3.4：打码开关已删（它从来没接进管线）。这里验证它确实不再被写进存储。
  check('打码已移除：writeModelSettings({mask}) 不再写 mask 键', S.writeModelSettings({ mask: true }) === true && ![...memStore.keys()].includes('dsh-session-handoff:mask-enabled'), [...memStore.keys()].join(','));
  check('键名：全部 dsh-session-handoff: 前缀', [...memStore.keys()].every((k) => k.startsWith('dsh-session-handoff:') || k === ''));
}

// ---- 4. 组件注册（源码级断言：进度条在 dock、order 1、不往正文流插行）----
check('进度条：注册在 DOCK_SLOT', src.includes("id: 'dsh-session-handoff-progress', order: 1, locale: NS") && src.includes('HandoffProgress,'));
check('正文流：无任何向 chat 流插行的尝试', !/chat\.append|flow\.insert|conversation\.chat\.dock/.test(src));

// ---- 5. 设置页含第三方黄字提示；打码相关文案应已不存在 ----
check('文案：常驻隐私提示键', src.includes('settings.modelPrivacyNote'));
check('文案：打码开关文案与键已彻底移除', !src.includes('settings.maskDesc') && !src.includes('MASK_ENABLED_KEY') && !src.includes('settings.maskTitle'));
check('样式：黄字 warn 类存在', src.includes('.dsh-ho-settings-warn'));

console.log('---');
console.log('total', pass + fail, 'pass', pass, 'fail', fail);
process.exit(fail === 0 ? 0 : 1);
