/**
 * T13 独立自测 —— Client 半 remote.session.events 主路径（隔离，不碰真实窗口）。
 * 运行：node tools/selftest-t13.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

let captured = null
const reactShim = {
  createElement: () => null,
  useState: () => [null, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
  useRef: (v) => ({ current: v }),
  useMemo: (f) => f(),
}
globalThis.window = {
  __ModuleLoader__: { load: (def) => { captured = def } },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  setTimeout, clearTimeout,
  CSS: { escape: (s) => s },
}
globalThis.document = { getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, remove() {} }), head: { appendChild() {} }, body: { appendChild() {} } }
new Function('window', 'React', 'console', 'AbortController', src)(globalThis.window, reactShim, console, AbortController)
if (!captured) throw new Error('client factory 未注册')
const api = captured.factory((n) => (n === 'react' ? reactShim : {}))

let pass = 0, fail = 0
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, detail === undefined ? '' : ':: ' + String(detail).slice(0, 300)) }
}

function fakeEvents() {
  return [
    { type: 'session', seq: 0, time: 1700000000000, data: {}, version: 4, id: 'session-t13' },
    { type: 'session/title', seq: 1, time: 1700000000001, data: { title: 'T13 测试会话' } },
    { type: 'user/message', seq: 2, time: 1700000000002, data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '不许带入旧 AGENTS' }] } },
    { type: 'user/message', seq: 3, time: 1700000000003, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留原文。继续完成 T13。' }] } },
    { type: 'goal/change', seq: 4, time: 1700000000004, data: { operation: 'create', goal: { id: 'g1', objective: '把会话读取改成 Client 可达路径' } } },
    { type: 'todo/write', seq: 5, time: 1700000000005, data: { todos: [{ content: '验证 remote.session.events', status: 'completed' }, { content: '补自测', status: 'pending' }] } },
    { type: 'deliverables/presented', seq: 6, time: 1700000000006, data: { files: [{ path: 'dsh-session-handoff/lib/client.js', description: 'Client 半' }] } },
    { type: 'tool/result', seq: 7, time: 1700000000007, data: { message: { content: [{ type: 'text', text: 'EACCES' }], isError: true, toolCallId: 'c1' } } },
    { type: 'assistant/message', seq: 8, time: 1700000000008, data: { message: { content: [{ type: 'text', text: '已切到 remote.session.events。' }] } } },
    { type: 'turn/end', seq: 9, time: 1700000000009, data: { reason: { kind: 'stop' } } },
  ]
}

let eventCalls = 0
let hostCalls = 0
const events = fakeEvents()
const fakeCtx = {
  remote: {
    session: {
      async list() { return { ok: true, value: { items: [{ sessionId: 'session-t13', blank: false }] } } },
      async events(request) {
        eventCalls++
        if (request.address.kind !== 'session' || request.address.sessionId !== 'session-t13') return { ok: false, error: { code: 'bad-address', message: '地址不符' } }
        return { ok: true, value: { records: events.map((e) => ({ type: 'event', event: e })), hasMore: false, cursor: 9 } }
      },
    },
  },
  get(name) {
    if (name === 'remote.handoffAi') { hostCalls++; return undefined }
    return undefined
  },
}

const pack = await api.buildHandoverPack(fakeCtx, 'session-t13', '请继续做完', undefined)
check('主路径：buildHandoverPack ok=true', pack && pack.ok === true, JSON.stringify(pack).slice(0, 300))
check('主路径：events 被调用 1 次', eventCalls === 1, String(eventCalls))
check('主路径：未调用 remote.handoffAi 生成（仅探测可用性）', hostCalls <= 1 && !!(pack && pack.stats && pack.stats.source === 'remote.session'), String(hostCalls))
check('主路径：统计事件数 = 10', pack && pack.stats && pack.stats.eventCount === 10, JSON.stringify(pack && pack.stats))
check('主路径：markdown 非空', pack && pack.markdown && pack.markdown.length > 200, pack && pack.markdown && pack.markdown.length)
check('主路径：含 BINDING RECORD', !!(pack && pack.markdown && pack.markdown.includes('BINDING RECORD')))
check('主路径：标题来自 session/title', !!(pack && pack.markdown && pack.markdown.includes('T13 测试会话')))
check('主路径：user 原话逐字保留', !!(pack && pack.markdown && pack.markdown.includes('必须保留原文')))
check('主路径：agent-instructions 被丢弃', !!(pack && pack.markdown && !pack.markdown.includes('不许带入旧 AGENTS')))
check('主路径：goal 被抽到 TASK', !!(pack && pack.markdown && pack.markdown.includes('把会话读取改成 Client 可达路径')))
check('主路径：用户要求段存在', !!(pack && pack.markdown && pack.markdown.includes('请继续做完')))
check('主路径：固定小节顺序', !!(pack && pack.markdown && (function () {
  const order = ['## TASK', '## BINDING RECORD', '## STATE OF PLAY', '## LEARNINGS & LANDMINES', '## POINTERS', '## NEXT STEPS', '## OPEN QUESTIONS']
  let last = -1
  for (const h of order) { const i = pack.markdown.indexOf(h); if (i < 0 || i <= last) return false; last = i }
  return true
})()))
check('源码：无 node:fs / node:zlib 依赖', !/require\(['"]node:(fs|zlib)/.test(src) && !/from ['"]node:(fs|zlib)/.test(src))
check('源码：注释中无反引号', !src.split('\n').some((l) => /^\s*(\/\/|\*|\/\*)/.test(l) && l.includes(String.fromCharCode(96))))

console.log('---')
console.log('total', pass + fail, 'pass', pass, 'fail', fail)
process.exit(fail === 0 ? 0 : 1)
