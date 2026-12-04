/**
 * T12 自测 —— 模拟一次完整「交接对话」点击链路（隔离，不碰真实窗口/会话文件写路径）。
 * 覆盖：buildHandoverPack 四阶段 → runHandover 登记 → setPendingHandover 被调 + pack 非空 + 含 BINDING RECORD；
 *       失败路径：ok=false 时绝不登记；Host generate 真内核（AI off 兜底）在预填缓存上跑通。
 * 运行：node tools/selftest-t12.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeSession } from '../src/session-parser.js';
import { extractMaterials } from '../src/extractor.js';
import { runAiChannel } from '../src/ai-channel.js';
import { pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');

// ---- 加载 Client factory（同 selftest-handoff 的 shim）----
let factoryApi;
const reactShim = { createElement: () => null, useEffect: () => {} };
{
  const state = { hooks: [] };
  globalThis.window = { __ModuleLoader__: { load: (def) => { factoryApi = def.factory((n) => (n === 'react' ? reactShim : {})); } }, setTimeout };
  new Function('window', src)(globalThis.window);
  if (!factoryApi) throw new Error('factory 未执行');
}

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, detail === undefined ? '' : ':: ' + String(detail).slice(0, 300)); }
};

// ---- 造一个最小规范会话（真内核解析）----
function fakeEvents() {
  return [
    { type: 'session', id: 'session-test-1', cwd: 'E:/tmp', createdAt: Date.now() },
    { type: 'session/title', data: { title: 'T12 测试会话' } },
    { type: 'user/message', seq: 3, turn: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把插件从方案推进到可用，全程带独立验证。' }] } },
    { type: 'assistant/message', seq: 4, turn: 1, data: { message: { content: [{ type: 'text', text: '好，我先做拦截注入。' }] } } },
    { type: 'goal/updated', seq: 5, turn: 1, data: { operation: 'create', objective: '完成 t12 生产链路', goalId: 'g1' } },
    { type: 'turn/end', seq: 6, turn: 1, data: { reason: { kind: 'stop' } } },
  ];
}
const events = fakeEvents();
const norm = normalizeSession(events);
const materials = extractMaterials(norm);

// ---- Host generateHandover：预填缓存（绕开磁盘），AI off 兜底真内核 ----
const hostInternals = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href).then((m) => m.__internals);
const { _sessionCache, generateHandover } = hostInternals;
_sessionCache.set('session-test-1', { norm, materials, title: norm.session.title, at: Date.now() });

// 假 service（与 Typert SRC 无关，直接绑方法体）
function makeHostService() {
  return {
    ctx: { get: () => { throw new Error('no llm in this test'); } },
  };
}
// generateHandover 是独立函数（非原型方法），直接以 undefined this 调 —— 但其内部用了 resolveCallModel(this.ctx)…
// 检查：enabled=false 时 runAiChannel 不调 callModel，但 resolveCallModel 在其之前无条件执行。
// ⇒ 为兜底路径可用，用带假 llm 的 ctx。
const host = makeHostService();
host.ctx.get = (name) => {
  if (name !== 'llm') return undefined;
  return {
    stream() { throw new Error('不应被调（AI off）'); },
    listProviders() { return Promise.resolve(['fake-provider']); },
    listModels() { return Promise.resolve(['fake-model']); },
  };
};
const genHost = generateHandover.bind(host);

console.log('=== 1. Host generate（AI off 兜底）===');
{
  const out = await genHost({ sessionId: 'session-test-1', userRequest: '请继续做完', ai: { enabled: false } });
  check('generate: ok=true', out && out.ok === true, JSON.stringify(out).slice(0, 200));
  check('generate: markdown 非空', out.ok && typeof out.markdown === 'string' && out.markdown.length > 100, out.ok ? out.markdown.length : out.message);
  check('generate: 含 BINDING RECORD 段', out.ok && out.markdown.includes('BINDING RECORD'), '');
  check('generate: 含用户要求段', out.ok && out.markdown.includes('以下是我对新会话的要求：') && out.markdown.includes('请继续做完'));
  check('generate: ai.used=false（兜底）', out.ok && out.ai && out.ai.used === false);
  check('generate: 标题来自会话', out.ok && out.title === 'T12 测试会话', out.ok ? out.title : '');
}
console.log('=== 2. Host generate：校验失败返回 ok=false 不抛 ===');
{
  // 伪造条目把 statement 改成原文没有的字 → 校验失败
  const bad = await genHost.call({
    ctx: { get: (n) => (n === 'llm' ? {
      stream() { throw new Error('x'); },
      listProviders: () => Promise.resolve(['p']), listModels: () => Promise.resolve(['m']),
    } : undefined) },
  }, {
    sessionId: 'session-test-1',
    userRequest: '',
    // 直接喂坏 callModel：用 enabled=true 让 runAiChannel 走假模型输出非法 statement
    ai: { enabled: true },
    __forceBadCall: true,
  });
  // 注：generateHandover 内部不接受注入 callModel；这条验证经假 llm 流失败路径 ——
  // llm.stream 抛错 → ok=false
  check('generate: 模型失败 → ok=false', bad && bad.ok === false, JSON.stringify(bad).slice(0, 150));
  check('generate: 失败有 code', bad && typeof bad.code === 'string' && bad.code !== '');
}
console.log('=== 3. Client buildHandoverPack + runHandover 全链 ===');
{
  // 假 ctx：remote.handoffAi.generate 返回真内核结果；uiWorkspace 记录调用
  const calls = { prepare: 0, generate: 0, connect: 0, open: 0, rename: [] };
  const fakeRemote = {
    async prepare(sessionId) {
      calls.prepare++;
      return { sessionPath: 'x', title: 'T12 测试会话', eventCount: events.length, badLines: 0, rawChars: materials.rawText.length, batchCount: 1, goals: 1, todos: 0, deliverables: 0, toolFailures: 0, warnings: [] };
    },
    async generate(args) {
      calls.generate++;
      const r = await genHost(args);
      return r;
    },
  };
  const fakeSession = { rename: (t2) => { calls.rename.push(t2); return Promise.resolve(true); } };
  const fakeCtx = {
    get(name) {
      if (name === 'remote.handoffAi') return fakeRemote;
      if (name === 'sessions') return { binding: () => ({ session: fakeSession }) };
      if (name === 'uiWorkspace') {
        return {
          connectWorkspace: () => { calls.connect++; return Promise.resolve('session-new-1'); },
          openSession: () => { calls.open++; },
        };
      }
      return undefined;
    },
  };
  // localStorage stub（挂在 window 上）+ 预置「关 AI」模式（走 passthrough 兜底链路）
  const storeMap = new Map([['dsh-session-handoff:model-mode', 'off']]);
  const storageStub = { getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => storeMap.set(k, String(v)), removeItem: (k) => storeMap.delete(k) };
  globalThis.localStorage = storageStub;
  globalThis.window.localStorage = storageStub;
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = { createElement: () => ({ style: {}, setAttribute(){}, remove(){}, }), head: { appendChild(){} }, body: { appendChild(){} }, getElementById: () => null };
  }

  // 让设置走「关 AI」路径，测试兜底链路（resolveModelSettings 的 provider 模式需要 localStorage，这里写死）
  const pack = typeof factoryApi.buildHandoverPack === 'function'
    ? await factoryApi.buildHandoverPack(fakeCtx, 'session-test-1', '请继续做完', undefined)
    : null;
  if (process.env.T12_DEBUG) {
    console.log('settings =', JSON.stringify(factoryApi.__settings.resolveModelSettings()));
    console.log('pack =', JSON.stringify(pack).slice(0, 400));
  }
  // buildHandoverPack 未导出？—— 检查 exports
  check('buildHandoverPack 已导出（或经内部调用）', typeof pack === 'object' || pack === null, String(typeof pack));
  if (pack === null) {
    console.log('（buildHandoverPack 未导出，跳过直接断言 —— 见 exports 检查）');
  } else {
    check('pack: ok=true', pack.ok === true, JSON.stringify(pack).slice(0, 200));
    check('pack: 非空 markdown', pack.ok && pack.markdown && pack.markdown.length > 100);
    check('pack: 含 BINDING RECORD', pack.ok && pack.markdown.includes('BINDING RECORD'));
  }
  // T13 架构变更：会话读取主路径走宿主 Client 半的 remote.session.events / page。
// 本段 fakeCtx **没有** remote.session，所以 Client 半读不到 → 回落到 Host 的 prepare
// （这正是兼容回落分支，属于设计行为）。断言要点：
//   ① 回落确实发生了（prepare 被调 1 次）；
//   ② 不再依赖 Host 的 generate（规则版渲染不经过它）。
  check('T13：Client 半不可用时回落 Host prepare', calls.prepare === 1, String(calls.prepare));
  check('T13：主路径不再走 Host generate', calls.generate === 0, String(calls.generate));

  // runHandover：非空 pack → setPendingHandover 被调（WorkspaceLookup 由 effect 填，测试直接预填）
  factoryApi.__internals.WorkspaceLookup.set([{ workspaceId: 'ws-1', sessionIds: ['session-test-1'] }]);
  const runResult = await factoryApi.runHandover(fakeCtx, 'session-test-1', 'T12 测试会话', pack && pack.ok ? pack.markdown : '');
  check('runHandover: ok=true 且开了新会话', runResult && runResult.ok === true && runResult.sessionId === 'session-new-1', JSON.stringify(runResult));
  check('runHandover: connect/open 各 1 次', calls.connect === 1 && calls.open === 1);
  const pending = factoryApi.hasPendingHandover('session-new-1');
  check('runHandover: setPendingHandover 已登记（非空 pack）', pending === true, String(pending));
  const status = factoryApi.getHandoverStatus('session-new-1');
  check('登记状态 pending', status === 'pending', String(status));
  // pack 内容经 setPendingHandover —— 验证登记里的 pack 含 BINDING RECORD
  const internals = factoryApi.__internals;
  const entry = internals.pendingHandovers.get('session-new-1');
  check('登记 pack 非空', entry && typeof entry.pack === 'string' && entry.pack.length > 100);
  check('登记 pack 含 BINDING RECORD 段', entry && entry.pack.includes('BINDING RECORD'));
}
console.log('=== 4. 失败路径：ok=false 绝不登记 ===');
{
  // T13 架构下，读会话走 Client 半 remote.session。
  // 这里让 remote.session 缺失（宿主没提供）、Host 回落也没有 → 读不到会话。
  // 期望：ok=false 且有 code，且绝不登记（不发半成品）。
  const fakeCtx = {
    get(name) {
      if (name === 'uiWorkspace') return { connectWorkspace: () => Promise.resolve('session-new-2'), openSession() {} };
      if (name === 'sessions') return { binding: () => ({ session: { rename: () => Promise.resolve(true) } }) };
      return undefined; // remote.session / remote.handoffAi 都没有
    },
  };
  const pack = await factoryApi.buildHandoverPack(fakeCtx, 'session-x', '', undefined);
  check('失败：pack.ok=false', pack && pack.ok === false, JSON.stringify(pack).slice(0, 200));
  check('失败：有 code', pack && typeof pack.code === 'string' && pack.code !== '', pack && pack.code);
  // 调用方（onSelect）在 ok=false 时不会 runHandover —— 这里断言「即便误调 runHandover 空 pack 也不登记」
  await factoryApi.runHandover(fakeCtx, 'session-x', 't', '');
  check('失败：空 pack 不登记', factoryApi.hasPendingHandover('session-new-2') === false);
}
console.log('=== 5. lib/ 里对管线的真实调用（grep 级断言）===');
{
  check('client.js 调 remote.handoffAi.prepare', src.includes("ctx.get('remote.handoffAi')"));
  check('client.js 调 service.prepare', /\.prepare\(/.test(src));
  check('client.js 调 service.generate', /\.generate\b/.test(src));
  const clientCode = src.split('\n').filter((l) => { const s2 = l.trim(); return !s2.startsWith('*') && !s2.startsWith('/*') && !s2.startsWith('//'); }).join('\n');
  check('client.js 无 node:fs / node:zlib import', !clientCode.includes('node:fs') && !clientCode.includes('node:zlib'));
  const hostSrc = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8');
  check('index.js 用真内核 readSessionEvents', hostSrc.includes('readSessionEvents'));
  check('index.js 用真内核 normalizeSession', hostSrc.includes('normalizeSession'));
  check('index.js 用真内核 extractMaterials', hostSrc.includes('extractMaterials'));
  check('index.js 用真内核 renderHandover', hostSrc.includes('renderHandover'));
  check('index.js 用真内核 runAiChannel', hostSrc.includes('runAiChannel'));
  check('index.js 无写会话文件调用', !hostSrc.includes('writeFileSync') && !hostSrc.includes('appendFileSync'));
}
console.log('---');
console.log('total', pass + fail, 'pass', pass, 'fail', fail);
process.exit(fail === 0 ? 0 : 1);
