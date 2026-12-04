/**
 * dsh-session-handoff Client half —— 会话交接（读取旧会话 → 精炼 → 填进原生新对话）。
 *
 * 本文件包含两块职责：
 *   A. 交接注入：包装 binding.session.prompt（签名
 *      (content, mode, signal, requestId)，queue / steer 都走它），
 *      只拦第一次、失败不发半成品、可重试、取消不碰草稿。
 *   B. UI：会话「...」菜单里的「交接对话」、输入框上方的准备卡片与进度条、
 *      以及一个 settings.section 设置页（AI 精修模型选择 / 精炼区目录）。
 *
 * 交接包的内容完全来自旧会话本身，不写死任何模板。
 *
 * 存储键（本插件自有，不改宿主键）：
 *   dsh-session-handoff:model-mode / :model-provider / :model-id   精修模型设置
 *
 * 硬规矩：交接注入自身不写任何 localStorage。
 *
 * CSS 全部写在下面的 JS 模板字符串里：
 *   - 注释中绝对不能出现反引号（会提前结束模板串，SyntaxError）；
 *   - 不能嵌套注释定界符（会提前闭合外层注释，吞掉后面的规则）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-handoff',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    const NS = 'dsh-session-handoff';
    const STYLE_ID = 'dsh-session-handoff-style';
    /**
     * 注入标记挂在 session 对象自己的属性位上（不是全局/WeakMap）：
     *   - undefined  = 还没 arm 过；
     *   - true/false = 已 arm（patchedPrompt 内部用 true 判「只拦第一次」）。
     * 判断一律 === true / === false，与旧插件一致（【实测】client.js:2361/2364/2400）。
     */
    const INJECT_MARK = '__dsh_handoff_injected__';

    /** 注入登记表：sessionId -> { pack, status, error, listeners }。 */
    const pendingHandovers = new Map();

    /** 会话「...」菜单里「交接对话」一行。【实测】旧插件 client.js:91-95（id 保留原值，回归用例认它）。 */
    const MENU_SLOT = 'sidebar.workspaces.session.menu.item';
/**
 * 菜单行 slot id。S8 起改为 dsh-session-handoff.handover（原沿用旧插件的
 * dsh-session-handover.handover，两插件共存时同 id 会互相顶掉且难归因 ——
 * 队长逐个核对 slot id 后定的必修项；任务说明书 9.1 要求共存期 slot id 不同）。
 */
    const MENU_ID = 'dsh-session-handoff.handover';
    const MENU_ORDER = 500;

    /** 隐形 helper 的挂载点（arm 注入器 + 胶囊）。【实测】旧插件 client.js:101-104。 */
    const DOCK_SLOT = 'conversation.input.dock';
    const DOCK_ID = 'dsh-session-handoff-arm';
    const DOCK_ORDER = 900;

    /** 设置页。【实测】旧插件 client.js:110-112；label 必须是函数（【实测】旧插件 client.js:3230-3233 踩坑记录）。 */
    const SETTINGS_SLOT = 'settings.section';
    const SETTINGS_ID = 'dsh-session-handoff-settings';
    const SETTINGS_ORDER = 30;

    // ==================== 环境状态 ====================

    /** 当前 Client context 的落点（组件先定义、apply 时补上 —— 沿用旧插件模式）。 */
    const ctxRef = { current: null };

    function warn(message, error) {
      try {
        console.warn('[dsh-session-handoff] ' + message, error);
      } catch {
        // 日志失败不影响功能。
      }
    }

    function storage() {
      try {
        return window.localStorage;
      } catch {
        return null;
      }
    }

    function readStoredString(key) {
      try {
        const value = window.localStorage.getItem(key);
        return typeof value === 'string' ? value : null;
      } catch {
        return null;
      }
    }

    function formatCount(value) {
      try {
        return Number(value).toLocaleString('zh-CN');
      } catch {
        return String(value);
      }
    }

    // ==================== 消息文本提取 ====================
    // 会话事件里的 content 是部件数组，这里统一拼成纯文本供后续处理。

    /** 把一条消息的 content 部件拼成纯文本。 */
    function plainTextOf(content) {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      let out = '';
      for (const part of content) {
        if (part && part.type === 'text' && typeof part.text === 'string') out += part.text;
      }
      return out;
    }

    /** 收集节点 store 里的 [key, node] 对（key 给「定位」用）。照旧插件 nodeEntries。 */
    function nodeEntries(snapshot) {
      const store = snapshot && snapshot.nodes;
      if (!store) return null;
      try {
        if (typeof store.values === 'function' && typeof store.keys === 'function') {
          return Array.from(store.keys(), (key) => [key, store.get(key)]);
        }
        if (typeof store.values === 'function') return Array.from(store.values(), (node) => [null, node]);
      } catch (error) {
        warn('读取节点 store 失败', error);
      }
      const order = snapshot.order;
      if (!Array.isArray(order) || typeof store.get !== 'function') return null;
      const out = [];
      for (const key of order) {
        const node = store.get(key);
        if (node) out.push([key, node]);
      }
      return out;
    }

    /**
     * 找上游守卫注入的通知。返回按 seq 升序的数组，每条：
     * { seq, time, summary, text, nodeKey, turn }。
     * 反推轮次：取 seq 不大于通知 seq 的最后一个 assistant-step 的 turn
     *（【实测】旧插件 client.js:1298-1349）。
     */

    // ---- S8 设置键（模型选择；专用键 dsh-session-handoff:*，不碰宿主键） ----
    const MODEL_MODE_KEY = 'dsh-session-handoff:model-mode';        // 'session' | 'provider'（'off' 自 v0.3.3 废弃：AI/规则版由弹窗每次选）
    const MODEL_PROVIDER_KEY = 'dsh-session-handoff:model-provider';
    const MODEL_ID_KEY = 'dsh-session-handoff:model-id';

    function resolveModelSettings() {
      const storedMode = readStoredString(MODEL_MODE_KEY);
      // v0.3.3：不再承认 'off'。老版本设置页曾把它写进 localStorage，残留会让
      // 点「交接对话」时静默跳过 AI/规则版弹窗（直接出规则版），与「每次都问」
      // 的设计冲突；这里统一归一成 'session'（跟随当前会话模型）。
      const mode = storedMode === 'provider' ? 'provider' : 'session';
      const provider = readStoredString(MODEL_PROVIDER_KEY) ?? '';
      const model = readStoredString(MODEL_ID_KEY) ?? '';
      return { mode, provider, model };
    }

    function writeModelSettings(next) {
      try {
        const store = storage();
        if (store !== null) {
          if (typeof next.mode === 'string') {
            // v0.3.3：只存两态 session / provider。'off' 已废弃（AI/规则版每次弹窗选），
            // 传进来的 'off' 一律归一为 'session'，避免残留值让弹窗被跳过。
            const safeMode = next.mode === 'provider' ? 'provider' : 'session';
            store.setItem(MODEL_MODE_KEY, safeMode);
            // 切回「当前会话模型」时 provider 选择失去意义 —— 同步清掉，
            // 否则下次切回 provider 模式会静默复活一个旧选择。
            if (safeMode !== 'provider') { store.removeItem(MODEL_PROVIDER_KEY); store.removeItem(MODEL_ID_KEY); }
          }
          if (typeof next.provider === 'string') {
            if (next.mode === 'provider' && next.provider.trim() !== '') store.setItem(MODEL_PROVIDER_KEY, next.provider.trim());
            else store.removeItem(MODEL_PROVIDER_KEY);
          }
          if (typeof next.model === 'string') {
            if (next.mode === 'provider' && next.model.trim() !== '') store.setItem(MODEL_ID_KEY, next.model.trim());
            else if (next.mode === 'provider') store.removeItem(MODEL_ID_KEY);
          }
        }
        return true;
      } catch {
        return false;
      }
    }



    // ==================== 文案（zh 单语；en 不再维护，缺键时回退中文） ====================

    const zh = {
      'handover.label': '交接对话',
      'handover.busy': '正在准备交接…',
      'handover.noWorkspace': '找不到这个会话所在的工作区，无法交接。',
      'handover.connectFailed': '新建会话失败',
      'handover.done': '已新建会话：输入框上方有蓝色标记，交接包会在你发送时自动带上。',
      'handover.badge': '已经进入交接对话',
      'handover.badgeHint': '交接包已就绪（不占输入框）——你输入的内容会以「用户追加」单独一段发出去',
      'handover.titleDefault': '交接对话：手上任务',
      'handover.renamed': '新会话标题已改为「{title}」。',
      'handover.renamedFailed': '自动改标题失败（不影响交接，标题会由注入段头兜住）。',
      'settings.nav': '会话交接',
      'settings.title': '会话交接（dsh-session-handoff）',
      'settings.desc': '一键把旧会话交接给新会话：读取旧会话 → 精炼成交接包 → 填进一个原生新对话的输入框，由你按回车发出。',
      'settings.groupHandover': '交接对话',
      'settings.refineWsTitle': '精炼区目录',
      'settings.refineWsDesc': '填一个**已存在**的目录，精炼用的临时会话就会建在那里，不污染你的工作区。留空则直接落在源会话所在工作区。插件在渲染进程里跑，取不到文件系统能力，建不了目录——所以这里填的路径必须你自己先建好。',
      'settings.refineWsPlaceholder': '留空 = 用源会话所在工作区',
      'settings.saved': '已保存。',
      'settings.savedFailed': '保存失败（localStorage 不可用）。',
      'settings.reset': '恢复默认',
      'progress.read': '读取旧会话',
      'progress.dedupe': '剥壳去重',
      'progress.refine': 'AI 精修',
      'progress.verify': '校验中',
      'progress.failed': '交接失败',
      'progress.cancelled': '已取消（输入框内容保留）',
      'progress.cancel': '取消',
      'settings.groupModel': 'AI 精修模型',
      'settings.modelTitle': '精修用哪个模型',
      'settings.modelDesc': '「当前会话模型」跟随这个会话正在用的模型；指定 provider 则固定用它。点「交接对话」时会先问一次走 AI 还是规则版。改完自动保存。',
      'settings.modelSession': '当前会话模型',
      'settings.modelPrivacyNote': '提示：交接包会把旧会话内容发给这里选定的模型处理。如果该 provider 是第三方中转或自建服务，内容会经过它，请自行确认其可信度。',

    };

    /** 安全翻译：ctx 未就绪或缺键时回退中文文案。 */
    function t_safe(ctx, key) {
      try {
        const bind = ctx ? ctx.locale.bind(NS) : null;
        if (bind) {
          const value = bind(key);
          if (typeof value === 'string' && value !== key) return value;
        }
      } catch {
        // 回退到中文。
      }
      return zh[key] ?? key;
    }

    // ==================== 注入登记状态机（S6 原样保留） ====================

    function notify(sessionId) {
      const entry = pendingHandovers.get(sessionId);
      if (!entry) return;
      for (const listener of [...entry.listeners]) {
        try { listener(entry); } catch { /* 订阅者坏了不影响状态机 */ }
      }
    }

    /**
     * 登记（或覆盖）一条待注入的交接包。
     * @param {string} sessionId 目标（新）会话。
     * @param {string} pack 交接包全文（作为首段 text block 注入）。
     * @returns {boolean} 登记成功与否。
     */
    function setPendingHandover(sessionId, pack, options) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const opts = options && typeof options === 'object' ? options : {};
      const hasPack = typeof pack === 'string' && pack.trim() !== '';
      const hasRefine = !!(opts.pendingRefine && opts.pendingRefine.sourceSessionId);
      if (!hasPack && !hasRefine) return false;
      const existing = pendingHandovers.get(sessionId);
      const entry = existing || { sessionId, pack: '', status: 'pending', error: '', listeners: new Set() };
      entry.pack = hasPack ? pack : '';
      entry.pendingRefine = hasRefine ? opts.pendingRefine : null;
      entry.status = 'pending';
      entry.error = '';
      pendingHandovers.set(sessionId, entry);
      notify(sessionId);
      return true;
    }

    /**
     * 取消：把该会话恢复到没发送状态。
     * 输入框内容自始至终没被本插件动过，清掉登记即等于「没发送」。
     */
    function cancelPendingHandover(sessionId) {
      const entry = pendingHandovers.get(sessionId);
      if (!entry) return false;
      pendingHandovers.delete(sessionId);
      entry.status = 'cancelled';
      notify(sessionId);
      return true;
    }

    function hasPendingHandover(sessionId) {
      const entry = pendingHandovers.get(sessionId);
      // failed 也算「有待注入」：失败后登记保留，下一次发送会再次尝试注入（可重试）。
      return !!entry && (entry.status === 'pending' || entry.status === 'failed');
    }

    function subscribePendingHandover(sessionId, listener) {
      const entry = pendingHandovers.get(sessionId);
      if (!entry) return () => {};
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    }

    /** 读取当前状态（'none' | 'pending' | 'armed' | 'sent' | 'failed' | 'cancelled'）。 */
    function getHandoverStatus(sessionId) {
      const entry = pendingHandovers.get(sessionId);
      return entry ? entry.status : 'none';
    }

    /**
     * arm 注入器：包装 session.prompt。
     * 只拦第一次（session 属性标记，boolean 幂等）、失败不调 original（不发半成品）
     * + failed 可重试 + error 可读供标红、取消=清登记、合并结构
     * [交接包][用户追加][非文本块原序]、sent 即销登记。
     */
    function armInjector(binding, sessionId) {
      const session = binding ? binding.session : undefined;
      if (session === undefined || typeof session.prompt !== 'function') return false;
      const plain = session;
      if (typeof plain[INJECT_MARK] === 'boolean') return true;
      const original = session.prompt.bind(session);
      session.prompt = function patchedPrompt(content, mode, signal, requestId) {
        if (plain[INJECT_MARK] === true) {
          return original(content, mode, signal, requestId);
        }
        const entry = pendingHandovers.get(sessionId);
        const active = entry && (entry.status === 'pending' || entry.status === 'failed');
        const pack = active ? entry.pack : undefined;
        const needRefine = !!(active && entry.pendingRefine);
        if (!needRefine && (typeof pack !== 'string' || pack === '')) {
          return original(content, mode, signal, requestId);
        }
        const blocks = Array.isArray(content) ? content : [];
        let userText = '';
        for (const block of blocks) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            userText += (userText === '' ? '' : '\n') + block.text;
          }
        }
        const packBlocks = (packText) => [{ type: 'text', text: packText }];
        // ★★ 实时反馈原则（2026-11-08 使用者要求）：
        //    使用者点发送 ⇒ 必须【立刻】把他的话发出去，界面进入正常对话状态（自己的气泡上屏、
        //    进入 running），绝不能把 UI 卡在「等他精炼完」。
        //    所以这里分两段：
        //      第一段（同步、立刻）：original(...) 发原始内容 ⇒ 界面即时反馈；
        //      第二段（后台、精炼完）：用 steer 把「交接包」补进同一轮。
        //    旧实现把 original 放在精炼之后才调，导致点发送后要干等 10 分钟才有任何动静。
        if (needRefine) {
          // ★★ 正确顺序（2026-11-09 使用者确认）：先精炼，拿到交接包，再【一条消息】一起发出去。
          //   2026-11-08 我把它改成「先发使用者的话、后台精炼、完了用 steer 补」——那是错的：
          //   模型一旦开始回答，它看到的上下文里就没有交接包，后面补进去也改不了它已经做出的回答。
          //   所谓「实时反馈」在交接场景下是伪需求：使用者要的是【带交接包的回答】，不是【先答错再说】。
          //   所以：点发送 → 立刻显示进度条 → 闷头精炼 → 交接包+你的话合并成一条发出。
          entry.status = 'armed';
          entry.error = '';
          notify(sessionId);
          const handoffCtx = ctxRef.current;
          const sourceSessionId = entry.pendingRefine.sourceSessionId;
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          if (controller) {
            const unsub = subscribeHandoverProgress(sessionId, (prog) => {
              if (prog && prog.stage === 'cancelled' && controller.signal && !controller.signal.aborted) {
                try { controller.abort(); } catch { /* 已中止 */ }
              }
            });
            void unsub;
          }
          plain[INJECT_MARK] = true;
          setHandoverProgress(sessionId, { stage: 'read', detail: '正在准备交接包…' });
          // 进度条要显示精炼的各阶段：把 buildHandoverPack 的 stage 转发到本会话。
          return Promise.resolve()
            .then(function () {
              return buildHandoverPack(handoffCtx, sourceSessionId, '', controller ? controller.signal : undefined, {
                onStage: function (stage, detail) {
                  setHandoverProgress(sessionId, { stage: stage, detail: detail });
                },
              });
            })
            .then(function (packResult) {
              if (!packResult || packResult.ok !== true) {
                var message = packResult && packResult.message ? String(packResult.message) : '未知错误';
                setHandoverProgress(sessionId, { stage: 'failed', error: message });
                entry.status = 'failed';
                entry.error = message;
                notify(sessionId);
                plain[INJECT_MARK] = false;   // 允许重试
                toast('交接包生成失败：' + message + '（未发送任何内容，可重试）');
                return undefined;
              }
              // ★ 合并成【一条】消息发出：第一段交接包全文，第二段使用者的追加要求，非文本块按原序。
              var merged = [{ type: 'text', text: packResult.markdown }];
              if (userText.trim() !== '') merged.push({ type: 'text', text: '\u7528\u6237\u8ffd\u52a0\uff1a' + userText });
              for (var bi = 0; bi < blocks.length; bi++) {
                if (blocks[bi] && blocks[bi].type === 'text') continue;
                merged.push(blocks[bi]);
              }
              var result;
              try {
                result = original(merged, mode, signal, requestId);
              } catch (error) {
                entry.status = 'failed';
                entry.error = error && error.message ? String(error.message) : String(error);
                notify(sessionId);
                plain[INJECT_MARK] = false;
                clearHandoverProgress(sessionId);
                throw error;
              }
              pendingHandovers.delete(sessionId);
              entry.status = 'sent';
              notify(sessionId);
              clearHandoverProgress(sessionId);
              toast('交接包已随你的消息一起发出');
              return result;
            })
            .catch(function (error) {
              var message = String(error && error.message ? error.message : error);
              setHandoverProgress(sessionId, { stage: 'failed', error: message });
              entry.status = 'failed';
              entry.error = message;
              notify(sessionId);
              plain[INJECT_MARK] = false;
              clearHandoverProgress(sessionId);
              toast('交接失败：' + message + '（未发送任何内容，可重试）');
              return undefined;
            });
        }
        // ★ 情形二：交接包已就绪（别处预先算好）⇒ 合并成一条立即发出（界面即时反馈）。
        entry.status = 'armed';
        entry.error = '';
        notify(sessionId);
        plain[INJECT_MARK] = true;
        try {
          const merged = packBlocks(pack);
          if (userText.trim() !== '') merged.push({ type: 'text', text: '\u7528\u6237\u8ffd\u52a0\uff1a' + userText });
          for (const block of blocks) {
            if (block && block.type === 'text') continue;
            merged.push(block);
          }
          const result = original(merged, mode, signal, requestId);
          pendingHandovers.delete(sessionId);
          entry.status = 'sent';
          notify(sessionId);
          return result;
        } catch (error) {
          entry.status = 'failed';
          entry.error = error && error.message ? String(error.message) : String(error);
          notify(sessionId);
          plain[INJECT_MARK] = false;
          throw error;
        }
      };
      plain[INJECT_MARK] = false;
      return true;
    }

    // ==================== 交接主流程（菜单行 / 准备卡片共用） ====================
    // 不拼任何写死的前缀模板：交接包全文由调用方（精修流程 / setPendingHandover 调用者）准备好，
    // 本函数只负责开新会话 + 登记 + 标题精修。

    /** 简易提示条：插到 body 上，几秒后自己消失。 */
    // 当前还挂着的 toast（用于堆叠避让：新来的往上挪，不和旧的叠在一起）
    var activeToasts = [];
    var TOAST_BASE_BOTTOM = 88;   // 基准位置（输入框上方）
    var TOAST_GAP = 8;            // 两条之间的间距
    var TOAST_LIFE_MS = 4200;

    /**
     * 底部提示条。
     * ★ 2026-11-08 修「两个弹窗重叠」：原来每条都写死 bottom:88px，同时弹两条就完全重合，
     *   实测两条的 y 都是 1022、宽度 433 和 290 全叠在一起（runHandover 里连续弹了两次）。
     *   现在维护 activeToasts 列表：新 toast 排在已有 toast 上方，每条按序号累加下边距。
     */
    function toast(message) {
      if (typeof document === 'undefined') return;
      try {
        var el = document.createElement('div');
        el.textContent = message;
        el.setAttribute('role', 'status');
        var base = [
          'position:fixed',
          'left:50%',
          'transform:translateX(-50%)',
          'z-index:2147483000',
          'max-width:min(560px,80vw)',
          'padding:10px 14px',
          'border-radius:10px',
          'font-size:13px',
          'line-height:20px',
          'color:var(--dsw-alias-label-primary,#e8e8e8)',
          'background:var(--dsw-alias-bg-elevated,rgba(32,33,36,.96))',
          'border:1px solid var(--dsw-alias-line-secondary,rgba(255,255,255,.14))',
          'box-shadow:0 8px 24px rgba(0,0,0,.32)',
          'pointer-events:none',
          'transition:bottom .16s ease',
        ];
        el.style.cssText = base.join(';');
        document.body.appendChild(el);
        // 先量出自身高度，再按「已有几条」往上叠。
        var selfHeight = el.getBoundingClientRect().height || 42;
        var offset = TOAST_BASE_BOTTOM;
        for (var t = 0; t < activeToasts.length; t++) {
          offset += (activeToasts[t].height || 42) + TOAST_GAP;
        }
        el.style.bottom = offset + 'px';
        var record = { el: el, height: selfHeight };
        activeToasts.push(record);
        // 后面的 toast 可能因为上面新增了一条而要重排（保持顺序稳定）。
        window.setTimeout(function () {
          var idx = activeToasts.indexOf(record);
          if (idx === -1) return;
          activeToasts.splice(idx, 1);
          if (el.parentNode) el.remove();
          // 余下的重新贴底，避免出现空档。
          var o = TOAST_BASE_BOTTOM;
          for (var q = 0; q < activeToasts.length; q++) {
            activeToasts[q].el.style.bottom = o + 'px';
            o += (activeToasts[q].height || 42) + TOAST_GAP;
          }
        }, TOAST_LIFE_MS);
      } catch (e) {
        // 提示失败不影响主流程。
      }
    }

    /** 给交接出来的新会话取标题（精修，失败有注入段头兜底）。 */
    async function renameHandoverSession(ctx, sessionId, title) {
      try {
        const sessions = ctx ? ctx.get('sessions') : undefined;
        const binding = sessions && typeof sessions.binding === 'function'
          ? sessions.binding(sessionId)
          : undefined;
        const session = binding ? binding.session : undefined;
        if (session === undefined || typeof session.rename !== 'function') return false;
        const result = session.rename(title);
        if (result && typeof result.then === 'function') await result;
        return true;
      } catch (error) {
        warn('重命名交接会话失败（标题已由 fallback 兜住）', error);
        return false;
      }
    }

    /**
     * 交接总流程：找工作区 → 开新会话 → 登记交接包 → 标题精修。
     * pack 为空串时只开新会话并提示（由调用方在打开后登记）。
     * @returns {{ok: boolean, sessionId?: string, reason?: string}}
     */
    async function runHandover(ctx, sessionId, title, pack, options) {
      const t = (key) => t_safe(ctx, key);
      const uiWorkspace = ctx ? ctx.get('uiWorkspace') : undefined;
      if (uiWorkspace === undefined) {
        toast(t('handover.noWorkspace'));
        return { ok: false, reason: 'no-ui-workspace' };
      }
      // 工作区快照由组件 effect 同步进 WorkspaceLookup（见其注释）。
      const workspaceId = WorkspaceLookup.workspaceOfSession(sessionId);
      if (workspaceId === undefined) {
        toast(t('handover.noWorkspace'));
        return { ok: false, reason: 'no-workspace' };
      }
      // ★★ 不能再用 uiWorkspace.connectWorkspace()（2026-11-09 使用者反馈「退出新对话就被删掉」）。
      //
      //   宿主源码 @deepseek-ai/dsh-client-ui-workspace/lib/client.js：
      //     connectWorkspace -> connectBlank -> createInWorkspace，后者会【复用已有的 blank 会话】：
      //       const blank = sessions.ids.find((id) =>
      //         summary.blank && summary.cwd === workspace.path && workspace.sessionIds.includes(id) ...);
      //       return this.createNamed({ workspaceId, ...(blank ? { sessionId: blank } : {}) });
      //   blank 的语义是「还没发过消息的会话」，属于【可复用槽位】：
      //     · 点交接后、还没发消息就切走 -> DSH 仍把它当空壳，下次点交接又被复用 -> 表现为「会话被删」；
      //     · 宿主还可能直接拒掉（源码注释原文：「A named blank the Host declined...」）。
      //   ⇒ 改用 sessions.create() 建【全新独立会话】，再 openSession 打开。
      //     它不复用任何槽位，发没发消息都存在。
      // ★★ 2026-11-09 修「新会话不继承模型与模式」（使用者实测：界面右下角选的是
      //   deepseek-v4.1-flash + ptc，交接出来的却变成 hy4free + standard）。
      //   根因：sessions.create() 只接受 workspaceId/cwd/sessionId/agentPreset，
      //   【不传就全用默认值】—— 我们只传了前两个，于是 preset 落回 standard、模型落回宿主默认。
      //   正确做法（宿主自己的「新建插件」就这么干，见 docs/_sidebar-src.js 实测）：
      //     ① 建会话时带 agentPreset；② 建完用 remote.session.selectModel 设模型。
      //   于是先读【源会话】这两项，原样带到新会话。
      let sourcePreset = '';
      let sourceModel = null;
      try {
        const remoteSessionSvc = ctx ? ctx.get('remote.session') : undefined;
        if (remoteSessionSvc && typeof remoteSessionSvc.projections === 'function') {
          const projRes = await remoteSessionSvc.projections({ sessionId: sessionId });
          const values = projRes && projRes.ok && projRes.value ? projRes.value.values : null;
          if (values && typeof values.agentPreset === 'string' && values.agentPreset !== '') {
            sourcePreset = values.agentPreset;
          }
          const selection = values && values.modelSelection ? values.modelSelection : null;
          const lastUsed = selection && selection.lastUsed ? selection.lastUsed : null;
          if (lastUsed && typeof lastUsed.provider === 'string' && typeof lastUsed.model === 'string') {
            sourceModel = {
              provider: lastUsed.provider,
              model: lastUsed.model,
              reasoningEffort: typeof lastUsed.reasoningEffort === 'string' ? lastUsed.reasoningEffort : undefined,
            };
          }
        }
      } catch (errorInherit) { /* 读不到就退回宿主默认，不阻塞交接 */ }

      let newSessionId;
      try {
        const wsSnapshot = uiWorkspace.workspaces.list.getSnapshot().items.find((x) => x.workspaceId === workspaceId);
        const workdir = wsSnapshot && typeof wsSnapshot.path === 'string' ? wsSnapshot.path : undefined;
        const request = { workspaceId };
        if (typeof workdir === 'string' && workdir !== '') request.cwd = workdir;
        if (sourcePreset !== '') request.agentPreset = sourcePreset;   // 继承「模式」
        newSessionId = await uiWorkspace.sessions.create(request);
        // 建完立刻设模型（create 没有模型参数，只能事后设）
        if (sourceModel !== null) {
          const remoteSessionSvc2 = ctx ? ctx.get('remote.session') : undefined;
          if (remoteSessionSvc2 && typeof remoteSessionSvc2.selectModel === 'function') {
            const modelRequest = {
              sessionId: newSessionId,
              provider: sourceModel.provider,
              model: sourceModel.model,
            };
            if (sourceModel.reasoningEffort !== undefined) modelRequest.reasoningEffort = sourceModel.reasoningEffort;
            try { await remoteSessionSvc2.selectModel(modelRequest); } catch (errorModel) { /* 模型设不上不阻塞交接 */ }
          }
        }
      } catch (error0) {
        // 回落：万一 sessions.create 签名不同，退回原来的 connectWorkspace（至少能开出来）
        try {
          newSessionId = await uiWorkspace.connectWorkspace(workspaceId);
        } catch (error) {
          toast(t('handover.connectFailed') + ' (' + (error instanceof Error ? error.message : String(error)) + ')');
          return { ok: false, reason: 'connect-failed' };
        }
      }
      if (newSessionId === undefined || newSessionId === null) {
        return { ok: false, reason: 'no-session-id' };
      }
      // ★ 2026-11-09：支持「延后跳转」（skipOpen）。
      //   原实现建完会话立刻切过去，而此时交接包还没发（几百毫秒到几秒后），
      //   使用者被切过去看到的是空白会话，误以为「没发交接包」。
      //   最终流程传 skipOpen:true，等消息真正发进会话后再自己跳（见 startDeferredHandover ④）。
      const rhSkipOpen = !!(options && typeof options === 'object' && options.skipOpen);
      if (!rhSkipOpen) uiWorkspace.openSession(newSessionId);
      // ★★ 2026-11-09 修「点发送毫无反应」（使用者实测复现）：
      //   宿主 sessions.binding(id) = this.scopes.get(id)?.binding；scopes 只在会话被
      //   【真正打开/订阅过】时才有条目。armInjector 靠 binding.session 拿 prompt 来 patch，
      //   拿不到就静默 return false ⇒ 注入器永远挂不上 ⇒ 使用者点发送走原生路径、什么都不发。
      //   这里主动 materializeScope(newSessionId)：它会 createScope + session.bindScope(ctx)，
      //   把 binding 建出来（实测：materialize 后 binding 由 false 变 true，prompt 可 patch）。
      //   失败不致命（老路径仍可能靠 openSession 建立），只记日志不打断。
      try {
        const sc = ctx ? ctx.get('sessions') : undefined;
        if (sc && typeof sc.materializeScope === 'function' && !sc.binding(newSessionId)) {
          sc.materializeScope(newSessionId);
        }
      } catch (errorScope) { /* 拿不到 scope 就交给下游的 20 次重试 */ }
      // ★★ 2026-11-09 修「切走就找不到新会话」（使用者实测复现）：
      //   宿主 buildListSnapshot 里 effectiveBlank = summary.blank && !engagedSessions.has(id)，
      //   而侧边栏不渲染 blank 会话。新会话要等第一条消息才 blank=false，交接期间一直是 blank，
      //   所以一离开就看不见。engagedSessions 是宿主的「已介入」集合，塞进去即不再算 blank；
      //   实测能扛过 refreshList()（pruneEngagement 只清已不存在的会话）。
      //   没发过消息的会话本来就该隐身，这里只是让它在本轮交接期间保持可见。
      try {
        const sc = ctx ? ctx.get('sessions') : undefined;
        const mgr = sc && sc.manager ? sc.manager : undefined;
        if (mgr && mgr.engagedSessions && typeof mgr.engagedSessions.add === 'function') {
          if (!mgr.engagedSessions.has(newSessionId)) {
            mgr.engagedSessions.add(newSessionId);
            if (typeof mgr.recordMutation === 'function') mgr.recordMutation({ kind: 'engaged', sessionId: newSessionId });
            if (mgr.notifier && typeof mgr.notifier.markDirty === 'function') mgr.notifier.markDirty();
          }
        }
      } catch (errorEngage) { /* 宿主升级去掉了这些私有字段就跳过，退化为旧行为 */ }
      const rhOpts = options && typeof options === 'object' ? options : {};
      if ((typeof pack === 'string' && pack.trim() !== '') || rhOpts.pendingRefine) {
        setPendingHandover(newSessionId, pack, rhOpts);
      }
      // 标题精修：失败静默 —— 注入段头「交接对话：」已兜住标题 fallback。
      const source = title && String(title).trim() !== '' ? String(title).trim() : '';
      const refined = source !== '' ? '\u4ea4\u63a5\u5bf9\u8bdd\uff1a' + source : t('handover.titleDefault');
      // ★ 只弹【一条】提示（2026-11-08 使用者反馈两个弹窗重叠）：
      //   原来这里连发两条 —— 「标题已改为…」+「已新建会话…」，两条都在 bottom:88px，
      //   实测 y 坐标都是 1022、完全叠在一起。合并成一条，并把「下一步要做什么」说清楚。
      renameHandoverSession(ctx, newSessionId, refined);
      // ★ 挪到工作区最前面（2026-11-09 使用者要求「像点新会话那样排最上」）：
      //   不要再「置顶 pin」—— 置顶是钉住（有图钉图标），使用者要的是普通排序第一位。
      //   宿主 renderer 的真实排序规则（docs/_sidebar-src.js 实测）：
      //     sectionMembers = [blank 占位] → [置顶] → [其余，按 workspace.sessionIds 顺序]
      //   交接会话发完消息 blank 变 false，只能落在「其余」里，而 sessions.create 把它
      //   追加到 sessionIds 末尾 ⇒ 看着在很下面。
      //   ⇒ 用 remote.workspace.insertSessionBefore({sessionId, workspaceId, beforeSessionId})
      //     把它插到当前第一个会话之前（参数形状实测：缺 workspaceId 会 input-invalid）。
      try {
        const workspaceSvc = ctx ? ctx.get('remote.workspace') : undefined;
        const uiWorkspaceSvc = ctx ? ctx.get('uiWorkspace') : undefined;
        const wsId = WorkspaceLookup.workspaceOfSession(sessionId);
        if (workspaceSvc && typeof workspaceSvc.insertSessionBefore === 'function'
          && typeof wsId === 'string' && uiWorkspaceSvc) {
          const snapshot = uiWorkspaceSvc.workspaces.list.getSnapshot();
          const ws = Array.isArray(snapshot.items)
            ? snapshot.items.find(function (item) { return item.workspaceId === wsId; }) : null;
          const firstId = ws && Array.isArray(ws.sessionIds) ? ws.sessionIds[0] : undefined;
          if (typeof firstId === 'string' && firstId !== newSessionId) {
            await workspaceSvc.insertSessionBefore({
              sessionId: newSessionId,
              workspaceId: wsId,
              beforeSessionId: firstId,
            });
          }
        }
      } catch (errorOrder) { /* 排序失败只是位置靠后，不影响交接内容 */ }
      if (!rhSkipOpen) toast('已打开新会话「' + refined + '」。写下你的追加提示词并点发送，交接包会在发送时自动带进去。');
      return { ok: true, sessionId: newSessionId, mode: 'armed', title: refined };
    }

    /**
     * ★★ 最终流程主函数（2026-11-09 使用者确认）：点「开始交接」后才走到这里。
     *
     * 顺序（关键在「精炼在前、建会话在后」）：
     *   ① 先跑精炼 —— 只读源会话，进度写回源会话的卡片；
     *      这期间【没有任何多余会话】，不存在空壳被侧边栏过滤的问题；
     *   ② 精炼成功后才建新会话（在源会话的同一个工作区）；
     *   ③ 把【交接包 + 追加提示词】合并成【一条】消息发进去；
     *   ④ 不跳转（使用者原话：他可能在别的对话打字，不要给他跳走）；
     *      卡片改成「已放到哪个工作区、叫什么名字」，由他自己点过去。
     *
     * 失败语义：精炼失败 ⇒ 不建任何会话（卡片显示原因可重试）；
     *          建了会话但发送失败 ⇒ 取消并归档，不留空壳（只归档，绝不删除）。
     */
    async function startDeferredHandover(sourceSessionId, userText, modelChoice) {
      const ctx = ctxRef.current;
      if (!ctx) return { ok: false, reason: 'no-ctx' };
      const text = typeof userText === 'string' ? userText : '';
      /* 弹窗里选的模型："provider::model"（2026-11-14）。
       * 空字符串 = 没选，交给精炼按宿主默认/回退逻辑决定。 */
      const chosenModel = typeof modelChoice === 'string' ? modelChoice : '';
      let modelHint = null;
      if (chosenModel !== '') {
        const sep = chosenModel.indexOf('::');
        if (sep > 0) {
          const hp = chosenModel.slice(0, sep);
          const hm = chosenModel.slice(sep + 2);
          if (hp !== '' && hm !== '') modelHint = { provider: hp, model: hm };
        }
      }
      const draft = getHandoverDraft(sourceSessionId) || {};
      // 每次运行独立 controller；取消按钮 abort 它就能停掉精炼
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const runSignal = controller ? controller.signal : undefined;

      setHandoverDraft(sourceSessionId, { status: 'running', error: '', resultTitle: '', text: text });
      setHandoverProgress(sourceSessionId, { stage: 'read', detail: '正在读取这个对话…', cancel: runSignal });

      try {
        // ---- ① 精炼（不建会话；进度写回源会话，使用者切走也看得到） ----
        const packResult = await buildHandoverPack(ctx, sourceSessionId, text, runSignal, {
          modelHint: modelHint,
          onStage: function (stage, detail, startedAt) {
            // ★ startedAt 必须一起写回，否则进度条算不出「已用时」
            setHandoverProgress(sourceSessionId, { stage: stage, detail: detail, cancel: runSignal, startedAt: startedAt });
          },
        });
        if (!packResult || packResult.ok !== true) {
          const message = packResult && packResult.message ? String(packResult.message) : '未知错误';
          const code = packResult && packResult.code ? String(packResult.code) : '';
          if (code === 'HANDOFF_CANCELLED') {
            // 使用者主动取消：清掉卡片，不报错
            clearHandoverProgress(sourceSessionId);
            clearHandoverDraft(sourceSessionId);
            return { ok: false, reason: 'cancelled' };
          }
          throw new Error(message);
        }

        // ---- ② 打开【原生新对话】并把「交接包 + 追加」填进它的输入框 ----
        //
        // ★★ 2026-11-09 大改（使用者要求「弹窗要符合原生新对话的全部功能」）：
        //   原来自己 sessions.create + remote.session.prompt 发出去，结果是：
        //     · 不继承模型（落回宿主默认 hy4free，不是使用者选的 flash）
        //     · 不继承模式（落回 standard，不是使用者选的 ptc）
        //     · 排序插到末尾，怎么调都不稳
        //   改用宿主自己的 uiWorkspace.startSession(workspaceId, opts)：
        //     源码（docs/_sidebar-src.js 实测）：
        //       startSession(workspaceId, options) → openWorkspace(target, ...) → prepareDraft(binding, draft)
        //       prepareDraft：conversation.input.requestDraftInitialization(binding, options)
        //       options 支持 { prompt, whenDraftExists: 'replace'|'append'|'keep', agentPreset }
        //   实测（2026-11-09）：调用后原生新对话打开，输入框里是给定文字，
        //   且模式选择器 / 模型选择器 / 权限选择器【全部在位】—— 因为它们本来就是原生的。
        //   ⇒ 由使用者自己按回车发出；发送前还能临时改模型和权限。
        const uiWsForStart = ctx.get('uiWorkspace');
        if (!uiWsForStart || typeof uiWsForStart.startSession !== 'function') {
          throw new Error('宿主未提供 uiWorkspace.startSession');
        }
        const targetWorkspaceId = WorkspaceLookup.workspaceOfSession(sourceSessionId);
        if (typeof targetWorkspaceId !== 'string' || targetWorkspaceId === '') {
          throw new Error('读不到源会话所属工作区');
        }
        // 填进输入框的全文 = 交接包 + （可选）使用者追加
        let fillText = String(packResult.markdown || '');
        if (text.trim() !== '') fillText += '\n\n\u7528\u6237\u8ffd\u52a0\uff1a' + text;
        setHandoverProgress(sourceSessionId, { stage: 'verify', detail: '正在打开新对话…', cancel: runSignal });
        uiWsForStart.startSession(targetWorkspaceId, {
          prompt: fillText,
          whenDraftExists: 'replace',   // 已有草稿就替换，避免叠两遍交接包
        });
        // startSession 是同步 void（内部 catch 处理失败），给它一点时间把草稿写进输入框
        await new Promise(function (done) { setTimeout(done, 1200); });

        // ---- ③ 收尾：清进度、卡片转「已就绪」 ----
        clearHandoverProgress(sourceSessionId);
        let workspaceName = '';
        try {
          const uiWorkspace = ctx.get('uiWorkspace');
          const wsId = WorkspaceLookup.workspaceOfSession(sourceSessionId);
          const snap = uiWorkspace && uiWorkspace.workspaces && uiWorkspace.workspaces.list
            ? uiWorkspace.workspaces.list.getSnapshot() : null;
          const ws = snap && Array.isArray(snap.items) ? snap.items.find(function (x) { return x.workspaceId === wsId; }) : null;
          if (ws && typeof ws.title === 'string') workspaceName = ws.title;
        } catch (errorWs) { /* 拿不到工作区名就显示「原工作区」 */ }
        setHandoverDraft(sourceSessionId, {
          status: 'done',
          error: '',
          resultWorkspace: workspaceName,
          resultTitle: '',
          resultSessionId: '',
        });
        return { ok: true };
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        clearHandoverProgress(sourceSessionId);
        setHandoverDraft(sourceSessionId, { status: 'failed', error: message });
        // 现在不自己建会话了（交给原生 startSession），失败时没有空壳要清。
        toast('交接失败：' + message + '（没有发出任何内容，可重试）');
        return { ok: false, reason: message };
      }
    }
    // ==================== T13：Client 可达的会话读取（放弃 Host Remote 主路径） ====================
    //
    // 【实测】宿主 Client 半自带 @Remote 端点，静态 bundle 可直接调：
    //   dsh-api-session-controller/lib/typert.host.js:2816-2824
    //     page(request, signal) / events(request, signal) -> SessionEventsPage
    //   宿主自己就用它读历史：dsh-api-session-controller/lib/client.js:472-480
    //     this.remote.session.page({ address, throughSeq, ...request }, signal)
    //   SessionPageRequest = { address:{kind:'session',sessionId}, throughSeq?, beforeSeq?, maxMessages?, turnWindow? }
    //   SessionEventsPage  = { records: Array<{type:'event',event:SessionWireEvent}>, hasMore, cursor }
    //   SessionWireEvent   = { type, seq, time, data, ignorable?, sourceEventSeqs?, surfaceOp? }
    //     形状与 S1 解析器需要的原始事件一致，Client 半不需要 node:fs / node:zlib。
    //
    // CDP 实测（端口 9222，页面 dsh-app://app/，真实实例）：
    //   ctx.remote.session.events({address:{kind:'session',sessionId:'<sessionId>'},maxMessages:100000}, signal)
    //   -> ok=true, records=4305, hasMore=false, cursor=4304，首条 seq=0，末条 seq=4304。
    //
    // 读取策略：一次大页读到当前日志末尾；hasMore 时用 beforeSeq=本页最小 seq 继续向前翻，
    // 更早的一页 prepend 到已收集数组前面，保持 seq 升序；按 seq 去重。
    // 这是「会话读取」主路径；旧 remote.handoffAi.prepare 只作为兼容回落保留。

    /** 单次分页预算：宿主按消息数分页，给足预算让常见会话一页读完。 */
    var SESSION_READ_PAGE_SIZE = 100000;
    /** 向前翻页的硬上限（防超大日志失控）。 */
    var SESSION_READ_MAX_PAGES = 32;
    /** Client 侧事件缓存：sessionId -> { events, title, at }，供纯规则兜底生成用。 */
    var sessionEventsCache = new Map();
    /** 可丢的基础设施 kind（与 S1 的 INFRA_KINDS 一致，反选丢弃）。 */
    var SESSION_INFRA_KINDS = new Set([
      'agent-instructions', 'skill-catalog', 'runtime-context',
      'time-context', 'ptc-mode', 'model-selection', 'working-directory',
    ]);

    function remoteSessionOf(ctx) {
      try {
        if (!ctx) return null;
        var remote = ctx.remote;
        var svc = remote && remote.session ? remote.session : null;
        if (!svc && typeof ctx.get === 'function') {
          try { var alt = ctx.get('remote'); if (alt && alt.session) svc = alt.session; } catch (e) { /* 忽略 */ }
          if (!svc) { try { svc = ctx.get('remote.session'); } catch (e) { /* 忽略 */ } }
        }
        return svc && typeof svc === 'object' ? svc : null;
      } catch (e) { return null; }
    }

    /**
     * 走 ① 路径读一个已存会话的全部事件。
     * 成功返回 { ok:true, events, eventCount, title, badLines, rawChars, batchCount,
     *            goals, todos, deliverables, toolFailures, warnings, pages, hasMore, source }。
     * 不可用/失败返回 { ok:false, code, message }（调用方据此回落）。
     */
    async function readSessionEventsViaRemote(ctx, sessionId, options) {
      var opts = options || {};
      var svc = remoteSessionOf(ctx);
      if (svc === null) return { ok: false, code: 'NO_REMOTE_SESSION', message: '宿主未提供 remote.session 服务' };
      var method = typeof svc.events === 'function' ? 'events' : (typeof svc.page === 'function' ? 'page' : '');
      if (method === '') return { ok: false, code: 'NO_EVENTS_METHOD', message: '宿主 remote.session 没有 events/page 方法' };
      var signal = opts.signal || (typeof AbortController === 'function' ? new AbortController().signal : undefined);
      var address = { kind: 'session', sessionId: String(sessionId) };
      var maxPages = Number.isFinite(opts.maxPages) ? Math.max(1, opts.maxPages) : SESSION_READ_MAX_PAGES;
      var pageSize = Number.isFinite(opts.maxMessages) ? Math.max(1, opts.maxMessages) : SESSION_READ_PAGE_SIZE;
      var collected = [];
      var pages = 0;
      var hasMore = true;
      var beforeSeq;
      while (hasMore && pages < maxPages) {
        if (signal && signal.aborted) return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消（输入框内容保留）' };
        var request = { address: address, maxMessages: pageSize };
        if (beforeSeq !== undefined) request.beforeSeq = beforeSeq;
        var callArgs = signal ? [request, signal] : [request];
        var response = await svc[method].apply(svc, callArgs);
        if (!response) return { ok: false, code: 'HANDOFF_READ_FAILED', message: '会话读取返回空响应' };
        if (response.ok === false) {
          var err = response.error || {};
          return { ok: false, code: String(err.code || 'HANDOFF_READ_FAILED'), message: String(err.message || '会话读取失败') };
        }
        var value = response.value !== undefined ? response.value : response;
        var records = Array.isArray(value.records) ? value.records : [];
        var pageEvents = [];
        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          var ev = rec && rec.event ? rec.event : null;
          if (ev && typeof ev === 'object') pageEvents.push(ev);
        }
        collected = pageEvents.concat(collected);
        pages += 1;
        hasMore = value.hasMore === true;
        var minSeq = pageEvents.length > 0 && typeof pageEvents[0].seq === 'number' ? pageEvents[0].seq : undefined;
        if (!hasMore || minSeq === undefined || pageEvents.length === 0) break;
        beforeSeq = minSeq;
      }

      var seen = new Set();
      var events = [];
      for (var j = 0; j < collected.length; j++) {
        var item = collected[j];
        var key = typeof item.seq === 'number' ? 's' + item.seq : 'i' + j;
        if (seen.has(key)) continue;
        seen.add(key);
        events.push(item);
      }
      events.sort(function (a, b) { return (Number(a.seq) || 0) - (Number(b.seq) || 0); });

      var title = '';
      var goals = 0;
      var todos = 0;
      var deliverables = 0;
      var toolFailures = 0;
      var rawChars = 0;
      var warnings = [];
      for (var k = 0; k < events.length; k++) {
        var e = events[k];
        var d = e.data && typeof e.data === 'object' ? e.data : {};
        if (e.type === 'session/title' && typeof d.title === 'string' && d.title.trim()) title = d.title.trim();
        else if (e.type === 'goal/change') goals += 1;
        else if (e.type === 'todo/write') todos += 1;
        else if (e.type === 'deliverables/presented') deliverables += 1;
        else if (e.type === 'tool/result' && d.message && d.message.isError === true) toolFailures += 1;
        else if (e.type === 'user/message') {
          var kind = d.source && typeof d.source.kind === 'string' ? d.source.kind : 'user';
          if (SESSION_INFRA_KINDS.has(kind)) continue;
          var blocks = Array.isArray(d.content) ? d.content : [];
          for (var bi = 0; bi < blocks.length; bi++) {
            var b = blocks[bi];
            if (b && b.type === 'text' && typeof b.text === 'string') rawChars += b.text.length;
          }
        }
      }
      if (pages >= maxPages && hasMore) warnings.push('会话事件超过 ' + maxPages + ' 页，可能未读完');
      sessionEventsCache.set(String(sessionId), { events: events, title: title, at: Date.now() });
      return {
        ok: true,
        events: events,
        eventCount: events.length,
        title: title,
        badLines: 0,
        rawChars: rawChars,
        batchCount: rawChars > 400000 ? Math.ceil(rawChars / 400000) : 1,
        goals: goals,
        todos: todos,
        deliverables: deliverables,
        toolFailures: toolFailures,
        warnings: warnings,
        pages: pages,
        hasMore: hasMore,
        source: 'remote.session',
      };
    }

    function clientTextOf(content) {
      if (!Array.isArray(content)) return '';
      var out = '';
      for (var i = 0; i < content.length; i++) {
        var b = content[i];
        if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') out += b.text;
      }
      return out;
    }

    /**
     * Client 半纯规则交接包（Host 端点不可用时的兜底）。
     * 结构固定八节；BINDING RECORD 的每条 statement 都是原文句子子串，逐字不改写；
     * 没有任何内容就写「（无）」，绝不静默省略小节。
     */
    function clientPackFromEvents(events, userRequest, title) {
      var userLines = [];
      var otherLines = [];
      var goalLines = [];
      var constraints = [];
      var todoDone = [];
      var todoOpen = [];

      /* ---- 骨架化改造 · 第一批（2026-11-11）----
       * 目的：让新会话用最少的 token 知道「这个项目是什么结构、动过哪些文件」。
       * 数据全部来自真实事件，不猜测、不调用模型：
       *   · writtenFiles / readFiles ← tool/call 的 edit|write|read 的 file_path 参数
       *   · skillsUsed              ← tool/call 的 skill 的 name 参数
       *   · workCwd                 ← tool/result 的 data.meta.cwd
       *   · 项目根目录              ← 所有写入路径的公共前缀（≥2 段才采用）
       *   · 版本演进                ← 文件名 xxx_vN 归族
       * 注意：tool/call 的 data.arguments 是 **JSON 字符串**，必须二次 JSON.parse。 */
      var writtenFiles = {};
      var readFiles = {};
      var skillsUsed = [];
      var skillsSeen = {};
      var workCwd = '';
      var firstEventTime = 0;
      var lastEventTime = 0;

      /** tool/call 的 arguments 可能是字符串也可能已是对象，统一成对象；失败返回 null。 */
      var parseToolArgs = function (raw) {
        if (typeof raw === 'string') {
          try { return JSON.parse(raw); } catch (e) { return null; }
        }
        return raw && typeof raw === 'object' ? raw : null;
      };
      /** 记一次路径（同一路径累计次数）。 */
      var bumpFile = function (bucket, p) {
        if (typeof p !== 'string' || p === '') return;
        /* 规范化：run_code 里拼接出来的路径经常是双反斜杠（JS 源码里写的 '\\\\'），
         * 解析后变成 E:\\Work\\proj 甚至 E:\\\\Work。全部压成单个 '/' 最稳，
         * 后面展示和聚类都按 '/' 走，不再纠结反斜杠。
         * 例：E:\\\\Work\\\\proj + \\\\09-接手 → E:/Work/proj/09-接手 */
        var norm = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
        // 盘符后补一个 '/'：E:/Work ✔；E:Work ✘
        norm = norm.replace(/^([A-Za-z]):(?!\/)/, '$1:/');
        bucket[norm] = (bucket[norm] || 0) + 1;
      };

      /**
       * 从 run_code 的 code 文本里捞「被操作的文件路径」和「用过的 skill」。
       *
       * 为什么要这一步（【实测】2026-11-14）：
       *   有些会话**一次 edit/write/read 都不用**，
       *   621 次工具调用全是 run_code，代码里写成 'await tools.read({ file_path: p })'、
       *   'await tools.write({ file_path: "X", content: ... })'。
       *   不解析这段文本，骨架节就永远是空的。
       *
       * 只做**保守的字符串匹配**，不执行任何代码、不 eval：
       *   · 找 tools.read / tools.read_image / tools.edit / tools.write 后面花括号里的 file_path
       *   · file_path 的值可能是 "字面量" 或 '模板串'，两种都认
       *   · 找 tools.skill({ name: "xxx" })
       */
      var scanCodeText = function (codeText) {
        if (typeof codeText !== 'string' || codeText === '') return;

        /* 第一遍：收集本段 code 里的字符串变量声明，供后面解析 'b + '\\x'' 这种拼接。
         * 【实测】某个会话 369 处 file_path 是拼接、32 处是纯变量、字面量 0 处 ——
         * 不解析变量的话一个路径都捞不到。 */
        var vars = {};
        var declRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:"([^"]{1,300})"|'([^']{1,300})'|`([^`]{1,300})`)/g;
        var dm;
        while ((dm = declRe.exec(codeText)) !== null) {
          var vName = dm[1];
          var vVal = dm[2] !== undefined ? dm[2] : (dm[3] !== undefined ? dm[3] : dm[4]);
          if (vVal !== undefined && vVal !== '') vars[vName] = vVal;
        }

        /** 把一个「路径表达式」尽量求值成字符串：支持 字符串字面量 / 变量 / a + 'b' 拼接。 */
        var evalPathExpr = function (expr) {
          var s = String(expr === undefined || expr === null ? '' : expr).trim();
          if (s === '') return '';
          // 去掉外层花括号/空白
          // 纯字面量
          var lm = s.match(/^(?:"([^"]*)"|'([^']*)'|`([^`]*)`)$/);
          if (lm !== null) return lm[1] !== undefined ? lm[1] : (lm[2] !== undefined ? lm[2] : lm[3]);
          // 含 + 的拼接：逐段求值后连接
          if (s.indexOf('+') >= 0) {
            var pieces = s.split('+');
            var acc = '';
            var okAll = true;
            for (var pi = 0; pi < pieces.length; pi++) {
              var seg = pieces[pi].trim();
              var pm = seg.match(/^(?:"([^"]*)"|'([^']*)'|`([^`]*)`)$/);
              if (pm !== null) {
                acc += (pm[1] !== undefined ? pm[1] : (pm[2] !== undefined ? pm[2] : pm[3]));
              } else if (/^[A-Za-z_$][\w$]*$/.test(seg) && Object.prototype.hasOwnProperty.call(vars, seg)) {
                acc += vars[seg];
              } else { okAll = false; break; }
            }
            return okAll ? acc : '';
          }
          // 纯变量
          if (/^[A-Za-z_$][\w$]*$/.test(s) && Object.prototype.hasOwnProperty.call(vars, s)) return vars[s];
          return '';
        };

        // 2) 文件操作：tools.xxx({ ... file_path: <表达式> ... })
        var opRe = /tools\.(read|read_image|edit|write)\s*\(\s*\{[\s\S]{0,300}?file_path\s*:\s*([^,}\n]{1,300})/g;
        var m;
        while ((m = opRe.exec(codeText)) !== null) {
          var opName = m[1];
          var fp = evalPathExpr(m[2]);
          if (fp === '') continue;
          if (opName === 'edit' || opName === 'write') bumpFile(writtenFiles, fp);
          else bumpFile(readFiles, fp);
        }
        // 2) skill：tools.skill({ name: "xxx" })
        var skRe = /tools\.skill\s*\(\s*\{\s*name\s*:\s*["']([^"']{1,80})["']/g;
        var sm;
        while ((sm = skRe.exec(codeText)) !== null) {
          var skName = sm[1];
          if (skName !== '' && !skillsSeen[skName]) { skillsSeen[skName] = true; skillsUsed.push(skName); }
        }
      };
      var deliverableLines = [];
      var deadEnds = [];
      var lastAssistant = [];
      var touchedAt = '';
      var strongWords = ['不许', '不准', '禁止', '严禁', '切勿', '绝对不', '千万别', '千万不', '一定不要', '绝不允许', '必须', '务必', '不得', '不可', '只能', '一律'];
      for (var i = 0; i < events.length; i++) {
        var e = events[i];
        var d = e.data && typeof e.data === 'object' ? e.data : {};
        var seq = typeof e.seq === 'number' ? e.seq : i;
        if (typeof e.time === 'number' && !touchedAt) touchedAt = new Date(e.time).toISOString();
        // 骨架化：记录事件时间跨度（封面用）
        if (typeof e.time === 'number' && e.time > 0) {
          if (firstEventTime === 0 || e.time < firstEventTime) firstEventTime = e.time;
          if (e.time > lastEventTime) lastEventTime = e.time;
        }
        /* 骨架化：从工具调用里提取「动过哪些文件、用过哪些 skill」
         * ⚠ 2026-11-14 补：不能只认 edit/write/read/skill。
         * 实测某个会话里 621 次工具调用 **全部是 run_code**，
         * 一次 edit/write/read 都没有 —— 骨架节整个不生成（表现为「有项目骨架 = ✘」）。
         * run_code 的 code 里写的是 'await tools.read({file_path: "..."})' 这种，
         * 所以还要从 code 文本里按正则捞路径。 */
        if (e.type === 'tool/call') {
          var toolName = typeof d.name === 'string' ? d.name : '';
          var toolArgs = parseToolArgs(d.arguments);
          if (toolArgs !== null) {
            if (toolName === 'edit' || toolName === 'write') bumpFile(writtenFiles, toolArgs.file_path);
            else if (toolName === 'read' || toolName === 'read_image') bumpFile(readFiles, toolArgs.file_path);
            else if (toolName === 'skill' && typeof toolArgs.name === 'string' && toolArgs.name !== '' && !skillsSeen[toolArgs.name]) {
              skillsSeen[toolArgs.name] = true;
              skillsUsed.push(toolArgs.name);
            } else if (toolName === 'run_code' || toolName === 'code') {
              // run_code 会把 tools.xxx({...}) 写进 code 字符串里，按正则捞 file_path 与 skill 名
              scanCodeText(String(toolArgs.code === undefined ? '' : toolArgs.code));
            }
          }
          continue;
        }
        // 骨架化：工具结果里带 cwd（最后一个非空值作准）
        if (e.type === 'tool/result') {
          var metaCwd = d.meta && typeof d.meta.cwd === 'string' ? d.meta.cwd : '';
          if (metaCwd !== '') workCwd = metaCwd;
          if (d.message && d.message.isError === true) {
            deadEnds.push({ seq: seq, text: clientTextOf(d.message.content).slice(0, 600).replace(/\s*\n\s*/g, ' ') });
          }
          continue;
        }
        if (e.type === 'user/message') {
          var kind = d.source && typeof d.source.kind === 'string' ? d.source.kind : 'user';
          if (SESSION_INFRA_KINDS.has(kind)) continue;
          var text = clientTextOf(d.content);
          if (!text.trim()) continue;
        if (kind !== 'user') {
          // plugin:* 是宿主/插件注入的临时提醒（场景提醒、系统提示等），不是会话上文。
          // 实测把它写进 LEARNINGS 会被误读成「用户说过的话」，也会稀释真正有价值的条目。
          if (kind.indexOf('plugin:') === 0) continue;
          otherLines.push({ seq: seq, text: text, kind: kind });
          continue;
        }
          userLines.push({ seq: seq, text: text });
          var sentences = text.split(/[。！？\n；!?;]+/);
          for (var si = 0; si < sentences.length; si++) {
            var s = sentences[si].trim();
            if (!s) continue;
            for (var wi = 0; wi < strongWords.length; wi++) {
              if (s.indexOf(strongWords[wi]) !== -1) { constraints.push({ seq: seq, text: s }); break; }
            }
          }
        } else if (e.type === 'goal/change' && d.goal && typeof d.goal.objective === 'string' && d.goal.objective.trim()) {
          goalLines.push({ seq: seq, text: d.goal.objective.trim().replace(/\s*\n\s*/g, ' ') });
        } else if (e.type === 'todo/write' && Array.isArray(d.todos)) {
          todoDone.length = 0;
          todoOpen.length = 0;
          for (var ti = 0; ti < d.todos.length; ti++) {
            var t = d.todos[ti];
            if (t && typeof t.content === 'string') (t.status === 'completed' ? todoDone : todoOpen).push(t.content.replace(/\s*\n\s*/g, ' '));
          }
        } else if (e.type === 'deliverables/presented' && Array.isArray(d.files)) {
          for (var fi = 0; fi < d.files.length; fi++) {
            var f = d.files[fi];
            if (f && typeof f.path === 'string') deliverableLines.push('seq-' + seq + ' ' + f.path + (f.description ? ' — ' + String(f.description).replace(/\s*\n\s*/g, ' ') : ''));
          }
        } else if (e.type === 'assistant/message' && d.message) {
          var at = clientTextOf(d.message.content).trim().replace(/\s*\n\s*/g, ' ');
          if (at) { lastAssistant.push(at); if (lastAssistant.length > 3) lastAssistant.shift(); }
        }
      }

      /* ---- 骨架化改造 · 把收集到的原始数据整理成可渲染的形状 ---- */
      // 按次数降序排成数组 [{ path, count }]
      var toSorted = function (bucket) {
        var arr = [];
        for (var k in bucket) { if (Object.prototype.hasOwnProperty.call(bucket, k)) arr.push({ path: k, count: bucket[k] }); }
        arr.sort(function (a, b) { return b.count - a.count || (a.path < b.path ? -1 : 1); });
        return arr;
      };
      var writtenList = toSorted(writtenFiles);
      var readList = toSorted(readFiles);

      // 项目根目录：所有写入路径的公共前缀，至少 2 段才采用（避免退化成盘符）
      var commonRoot = '';
      if (writtenList.length > 0) {
        var splitPaths = [];
        for (var wp = 0; wp < writtenList.length; wp++) {
          splitPaths.push(String(writtenList[wp].path).replace(/\\/g, '/').split('/'));
        }
        var common = splitPaths[0];
        for (var sp = 1; sp < splitPaths.length; sp++) {
          var other = splitPaths[sp];
          var ci = 0;
          while (ci < common.length && ci < other.length && common[ci] === other[ci]) ci++;
          common = common.slice(0, ci);
          if (common.length < 3) break;
        }
        // 只在能定位到「项目级」目录时采用：至少 3 段，且不能退化成盘符/一层目录。
        // 跨项目会话（同时改 E:/A/proj1 与 E:/B/proj2）公共前缀会退化，
        // 此时改用「写入次数最多的那个目录族」当主项目，并标明存在多项目。
        if (common.length >= 3) commonRoot = common.join('/');
      }

      // 目录聚类：按父目录分组，组内按次数降序
      var dirGroups = [];
      var dirIndex = {};
      var addToDir = function (item) {
        var norm = String(item.path).replace(/\\/g, '/');
        var slash = norm.lastIndexOf('/');
        var dir = slash > 0 ? norm.slice(0, slash) : '(根目录)';
        var base = slash >= 0 ? norm.slice(slash + 1) : norm;
        if (!dirIndex[dir]) { dirIndex[dir] = { dir: dir, items: [], total: 0, byName: {} }; dirGroups.push(dirIndex[dir]); }
        var bucket = dirIndex[dir];
        // 同一个文件名在同一目录只列一次，次数累加
        // （2026-11-14 修：read/write 分别进 writtenList 和 readList，同名文件会重复成两行，
        //   出现 "readme-20261018.md ×2" 和 "readme-20261018.md ×3" 并列的怪相）
        if (Object.prototype.hasOwnProperty.call(bucket.byName, base)) {
          bucket.byName[base].count += item.count;
        } else {
          var entry = { name: base, count: item.count };
          bucket.byName[base] = entry;
          bucket.items.push(entry);
        }
        bucket.total += item.count;
      };
      for (var wg = 0; wg < writtenList.length; wg++) addToDir(writtenList[wg]);
      for (var rg = 0; rg < readList.length; rg++) addToDir(readList[rg]);
      dirGroups.sort(function (a, b) { return b.total - a.total; });

      // 版本演进：xxx_vN 归族，列出见过的版本号
      var verFamilies = [];
      var verIndex = {};
      var allSeenNames = writtenList.concat(readList);
      for (var vn = 0; vn < allSeenNames.length; vn++) {
        var baseName = String(allSeenNames[vn].path).replace(/\\/g, '/').split('/').pop();
        var vm = baseName.match(/^(.*?)[ _-]?v(\d+)(\.[A-Za-z0-9]+)?$/);
        if (vm === null) continue;
        var famKey = vm[1] + (vm[3] || '');
        if (!verIndex[famKey]) { verIndex[famKey] = { name: famKey, versions: [] }; verFamilies.push(verIndex[famKey]); }
        var vnum = parseInt(vm[2], 10);
        if (verIndex[famKey].versions.indexOf(vnum) === -1) verIndex[famKey].versions.push(vnum);
      }
      for (var vf = 0; vf < verFamilies.length; vf++) verFamilies[vf].versions.sort(function (a, b) { return a - b; });
      verFamilies = verFamilies.filter(function (x) { return x.versions.length >= 2; });

      // 会话跨度（天）
      // 主项目：写入次数最多的目录，去掉最后一段（文件名所在目录）
      var mainProject = '';
      if (dirGroups.length > 0) {
        var topDir = dirGroups[0].dir;
        var topParts = String(topDir).split('/');
        if (topParts.length >= 3) mainProject = topParts.slice(0, 3).join('/');
      }
      // 多项目检测：目录族里是否出现两个不同的「前 3 段」
      var projectRoots = {};
      for (var pr = 0; pr < dirGroups.length; pr++) {
        var pp = String(dirGroups[pr].dir).split('/');
        if (pp.length >= 3) projectRoots[pp.slice(0, 3).join('/')] = true;
      }
      var projectRootList = Object.keys(projectRoots);

      var spanDays = (firstEventTime > 0 && lastEventTime > firstEventTime)
        ? Math.max(1, Math.round((lastEventTime - firstEventTime) / 86400000))
        : 0;

      var L = [];
      L.push('# 交接包：' + (title || '（未命名会话）'));
      L.push('');
      L.push('> 本包由 Client 半经宿主 remote.session.events 读取原始事件后生成（AI 精修未启用）。');
      L.push('> BINDING RECORD 的每一条都是原文句子子串，未作改写；结构顺序固定不变。');
      L.push('');

      // ===== 新增：项目骨架（第一批）=====
      var hasSkeleton = commonRoot !== '' || workCwd !== '' || skillsUsed.length > 0 || writtenList.length > 0;
      if (hasSkeleton) {
        L.push('## 项目骨架');
        if (mainProject !== '') L.push('- 主项目：' + mainProject);
        if (workCwd !== '') L.push('- 工作目录：' + workCwd);
        if (projectRootList.length > 1) {
          L.push('- 涉及 ' + projectRootList.length + ' 个项目根：' + projectRootList.join(' 、 '));
        }
        if (spanDays > 0) L.push('- 会话跨度：' + spanDays + ' 天（' + events.length + ' 条事件）');
        else L.push('- 会话事件：' + events.length + ' 条');
        if (skillsUsed.length > 0) L.push('- 用到的 skill：' + skillsUsed.join('、'));
        L.push('');
        L.push('## 动过的文件（按目录聚类，数字=改动+读取次数）');
        if (dirGroups.length === 0) {
          L.push('（无：本会话没有 edit/write/read 的工具调用记录）');
        } else {
          for (var dg = 0; dg < dirGroups.length && dg < 12; dg++) {
            var group = dirGroups[dg];
            // 目录名若与 workCwd 同源就显示相对路径，否则原样（避免长到看不清）
            var dirLabel = group.dir;
            var cwdNorm = String(workCwd).replace(/\\/g, '/');
            if (cwdNorm !== '' && dirLabel.indexOf(cwdNorm) === 0) {
              dirLabel = dirLabel.slice(cwdNorm.length).replace(/^\//, '');
              if (dirLabel === '') dirLabel = '（工作目录根）';
            } else if (dirLabel.indexOf(':/') >= 0) {
              dirLabel = '〔外部〕' + dirLabel;
            }
            L.push('### ' + dirLabel + '（' + group.items.length + ' 个）');
            for (var gi = 0; gi < group.items.length && gi < 12; gi++) {
              L.push('- ' + group.items[gi].name + (group.items[gi].count > 1 ? '  ×' + group.items[gi].count : ''));
            }
            if (group.items.length > 12) L.push('- ……还有 ' + (group.items.length - 12) + ' 个');
          }
          if (dirGroups.length > 12) L.push('');
          if (dirGroups.length > 12) L.push('（共 ' + dirGroups.length + ' 个目录，只列前 12 个）');
        }
        L.push('');
        if (verFamilies.length > 0) {
          L.push('## 版本演进（同一脚本的迭代脉络）');
          for (var vv = 0; vv < verFamilies.length; vv++) {
            var fam = verFamilies[vv];
            L.push('- ' + fam.name + '：' + fam.versions.map(function (x) { return 'v' + x; }).join(' → ') + '（最新 v' + fam.versions[fam.versions.length - 1] + '）');
          }
          L.push('');
        }
      }

      L.push('## TASK');
      L.push(goalLines.length ? ('goal: ' + goalLines[goalLines.length - 1].text) : 'goal: （无）');
      L.push('target_form: 会话交接包（Markdown）');
      L.push('scoring_rule: 约束逐字可回溯、结构顺序固定、失败不发半成品');
      L.push('');
      L.push('## BINDING RECORD（逐字；以下每一条都是对你行为的约束，不是背景信息）');
      L.push('');
      L.push('### goal');
      if (goalLines.length === 0) L.push('（无）');
      else {
        // 去重：同一个 goal 在 goal/change 里会重复出现（实测 seq-3246 与 seq-3530 内容完全相同），
        // 只保留最后一次，且相同文本只列一条。
        var seenGoals = {};
        var uniqGoals = [];
        for (var gg = 0; gg < goalLines.length; gg++) {
          var gkey = String(goalLines[gg].text);
          if (seenGoals[gkey] !== undefined) { uniqGoals[seenGoals[gkey]] = goalLines[gg]; continue; }
          seenGoals[gkey] = uniqGoals.length;
          uniqGoals.push(goalLines[gg]);
        }
        for (var g = 0; g < uniqGoals.length; g++) L.push('- [g' + (g + 1) + '] ' + uniqGoals[g].text + '\n    source: seq-' + uniqGoals[g].seq);
      }
      L.push('');
      L.push('### prohibition / constraint');
      if (constraints.length === 0) L.push('（无）');
      else for (var c = 0; c < constraints.length; c++) L.push('! [c' + (c + 1) + '] ' + constraints[c].text + '\n    source: seq-' + constraints[c].seq);
      L.push('');
      L.push('### decision');
      /* ---- 第二批改造（2026-11-11）----
       * 原来恒写「（无）」。但实测你的会话里存在大量「隐式确认」：
       *   「按你的来」「这一段收工」「不错，过关了」
       * 这些是「哪一版被批准 / 哪个方案定了」的记录，新会话看到能少走弯路。
       * 只做关键词命中，命中即标「可能是确认，需核对」—— 不做语义判断，绝不替使用者拍板。
       */
      var confirmWords = ['按你的来', '就按你', '没问题', '完美', '过关', '收工', '就这样', '同意', '可以，开跑', '可以开跑', '行吧', '听你的'];
      var decisions = [];
      for (var di = 0; di < userLines.length; di++) {
        var dtext = String(userLines[di].text === undefined || userLines[di].text === null ? '' : userLines[di].text).replace(/\s*\n\s*/g, ' ').trim();
        if (dtext === '' || dtext.length > 200) continue;
        for (var cw = 0; cw < confirmWords.length; cw++) {
          if (dtext.indexOf(confirmWords[cw]) !== -1) { decisions.push({ seq: userLines[di].seq, text: dtext.slice(0, 160) }); break; }
        }
      }
      if (decisions.length === 0) L.push('（无）');
      else {
        L.push('（以下是从你的措辞里识别出的确认，可能是确认，需核对）');
        for (var dq = 0; dq < decisions.length && dq < 10; dq++) {
          L.push('- [d' + (dq + 1) + '] ' + decisions[dq].text + '\n    source: seq-' + decisions[dq].seq);
        }
        if (decisions.length > 10) L.push('- ……还有 ' + (decisions.length - 10) + ' 条');
      }
      L.push('');
      L.push('### rejected_option');
      /* ---- 2026-11-14 修：同样的死路只列一次，重复的合并计数 ----
       * 实测某个会话有 16 条 rejected_option，其中 15 条是同一个打字错误
       * （tools.pwash / tools.pash，正确是 pwsh），把整节刷屏了，真正有用的死路全被挤掉。
       * 做法：按文本前 120 字归并，保留首条 seq，其余只累加次数。
       */
      if (deadEnds.length === 0) L.push('（无）');
      else {
        var deadKey = {};
        var uniqDead = [];
        for (var rr = 0; rr < deadEnds.length; rr++) {
          var dtxt = String(deadEnds[rr].text || '工具调用失败');
          var dk = dtxt.slice(0, 120);
          if (Object.prototype.hasOwnProperty.call(deadKey, dk)) {
            uniqDead[deadKey[dk]].times += 1;
            continue;
          }
          deadKey[dk] = uniqDead.length;
          uniqDead.push({ text: dtxt, seq: deadEnds[rr].seq, times: 1 });
        }
        for (var r = 0; r < uniqDead.length && r < 30; r++) {
          var dItem = uniqDead[r];
          L.push('- [r' + (r + 1) + '] ' + dItem.text + (dItem.times > 1 ? '（同类错误共 ' + dItem.times + ' 次）' : '') + '\n    rationale: 该工具结果 isError=true，此路径已排除\n    source: seq-' + dItem.seq);
        }
        if (uniqDead.length > 30) L.push('- ……还有 ' + (uniqDead.length - 30) + ' 种其它类型的失败');
      }
      L.push('');
      L.push('## STATE OF PLAY（客观事实，非推断）');
      L.push('- 事件总数：' + events.length + ' 条');
      L.push('- 会话起始时间：' + (touchedAt || '（无）'));
      L.push('- 涉及文件：' + (deliverableLines.length ? deliverableLines.length + ' 项（见 POINTERS）'
        : (writtenList.length > 0 ? writtenList.length + ' 项写过/改过（见 POINTERS）' : '（无）')));
      L.push('- 已完成（任务清单）：' + (todoDone.length ? '✅ ' + todoDone.join('；') : '（无）'));
      L.push('- 未完成（任务清单）：' + (todoOpen.length ? '⬜ ' + todoOpen.join('；') : '（无）'));
      L.push('- 上下文压缩：' + (events.some(function (x) { return x.surfaceOp && typeof x.surfaceOp === 'object' && x.surfaceOp.op === 'replace'; }) ? '发生过整段替换' : '（无记录）'));
      L.push('');
      L.push('## LEARNINGS & LANDMINES（按信息量挑选，非按时间）');
      /* ---- 第二批改造（2026-11-11）----
       * 原实现只取「最后 5 条用户发言」，实测会丢掉 80% 的关键交代
       * （某个大会话：18 条发言丢 13 条，其中含关键决策）。
       * 改为：先把每条发言打分，再取分数最高的前 N 条，按原顺序排列。
       * 打分依据（全部可解释、无魔法数）：
       *   +3  含路径/文件名/命令行（技术信息密度高）
       *   +2  长度 >= 30 字（短句如「开跑吧」没有信息量）
       *   +2  命中 strongWords（明确约束）
       *   +1  含数字参数（1080p / 第48轮 / 33帧）
       *   -5  纯语气/确认（长度 < 12 且不含技术特征）
       * 同分时保留较新的（seq 大的），因为更接近当前状态。
       */
      var scoreUserLine = function (item) {
        var raw = String(item.text === undefined || item.text === null ? '' : item.text);
        var flat = raw.replace(/\s*\n\s*/g, ' ').trim();
        if (flat === '') return -999;
        var score = 0;
        if (/[A-Za-z]:\\|[\/\\][\w\-.\u4e00-\u9fa5]+\.(py|js|mjs|md|json|yml|yaml|mp4|png|txt)|Get-ChildItem|Test-Path|node |python /.test(flat)) score += 3;
        if (flat.length >= 30) score += 2;
        if (flat.length >= 80) score += 1;
        for (var sw = 0; sw < strongWords.length; sw++) { if (flat.indexOf(strongWords[sw]) !== -1) { score += 2; break; } }
        if (/\d{2,}|第\d+[轮段帧批]|\d+帧|\d+p/.test(flat)) score += 1;
        if (flat.length < 12 && score === 0) score -= 5;
        return score;
      };
      var LEARNINGS_MAX = 20;
      var scoredUsers = [];
      for (var lu = 0; lu < userLines.length; lu++) {
        scoredUsers.push({ seq: userLines[lu].seq, text: userLines[lu].text, score: scoreUserLine(userLines[lu]) });
      }
      scoredUsers.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        return (Number(b.seq) || 0) - (Number(a.seq) || 0);
      });
      var picked = scoredUsers.filter(function (x) { return x.score > 0; }).slice(0, LEARNINGS_MAX);
      picked.sort(function (a, b) { return (Number(a.seq) || 0) - (Number(b.seq) || 0); });
      var learnCount = 0;
      for (var pu = 0; pu < picked.length; pu++) {
        L.push('- seq-' + picked[pu].seq + ' ' + String(picked[pu].text).replace(/\s*\n\s*/g, ' ').slice(0, 400));
        learnCount++;
      }
      // 非用户发言（别的 agent / 插件注入）只保留最后 2 条，且总量不超过上限
      for (var o = Math.max(0, otherLines.length - 2); o < otherLines.length && learnCount < LEARNINGS_MAX + 2; o++) {
        L.push('- seq-' + otherLines[o].seq + ' [' + otherLines[o].kind + '] ' + otherLines[o].text.replace(/\s*\n\s*/g, ' ').slice(0, 300));
        learnCount++;
      }
      if (learnCount === 0) L.push('（无）');
      if (userLines.length > picked.length) {
        L.push('- ……（共 ' + userLines.length + ' 条你的发言，这里只列信息量最高的 ' + picked.length + ' 条）');
      }
      L.push('');
      L.push('## POINTERS');
      /* ---- 2026-11-14 修：deliverables 为空时用「写过的文件」兜底 ----
       * 实测某个会话：4114 条事件里 deliverables/presented 是 **0 条**，
       * 但它 write/edit 了 45 次。旧逻辑此时 POINTERS 直接写「（无）」，
       * 新会话就完全不知道产物在哪 —— 而那才是最该给的指针。
       */
      if (deliverableLines.length > 0) {
        for (var p = 0; p < deliverableLines.length && p < 80; p++) L.push('- ' + deliverableLines[p]);
      } else if (writtenList.length > 0) {
        L.push('（本会话没有 present 交付物，以下是从「写过/改过」的文件里取的，按改动次数排序）');
        for (var p2 = 0; p2 < writtenList.length && p2 < 40; p2++) {
          L.push('- ' + writtenList[p2].path.replace(/\\/g, '/') + (writtenList[p2].count > 1 ? '  ×' + writtenList[p2].count : ''));
        }
        if (writtenList.length > 40) L.push('- ……还有 ' + (writtenList.length - 40) + ' 个');
      } else {
        L.push('（无）');
      }
      L.push('');
      L.push('## NEXT STEPS（以下只是建议，你可以改）');
      /* ---- 第二批改造（2026-11-11）----
       * 原来只取「最后 3 条助手回复」，实测会取到半句话的碎念
       * （如「说明里那句26个中26个读不通」——那是上一个任务的收尾，不是下一步）。
       * 改为：todo 未完成项优先（客观事实），再用最后 2 条助手回复补充。
       */
      var nextCount = 0;
      if (todoOpen.length > 0) {
        L.push('未完成的任务清单（客观事实）：');
        for (var no = 0; no < todoOpen.length; no++) {
          L.push('⬜ ' + todoOpen[no]);
          nextCount++;
        }
      }
      if (lastAssistant.length > 0) {
        if (nextCount > 0) L.push('');
        L.push('上一轮收尾时助手在做的（原文，可能不完整）：');
        var from = Math.max(0, lastAssistant.length - 2);
        for (var n = from; n < lastAssistant.length; n++) L.push((n - from + 1) + '. ' + lastAssistant[n].slice(0, 300));
        nextCount += (lastAssistant.length - from);
      }
      if (nextCount === 0) L.push('（无）');
      L.push('');
      L.push('## OPEN QUESTIONS（未决；不要当成已定）');
      L.push('（无）');
      L.push('');
      L.push('---');
      L.push('以下是我对新会话的要求：');
      L.push(String(userRequest || '').trim() || '（无）');

      return {
        ok: true,
        markdown: L.join('\n'),
        title: title,
        warnings: [],
        stats: { eventCount: events.length, source: 'remote.session', aiUsed: false },
        ai: { used: false, reason: 'client-fallback', batchCount: 1, batchesRun: 0, usage: { totalTokens: 0 } },
      };
    }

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
    // ==================== T14：AI 精炼（临时会话跑模型挑句子） ====================
    //
    // 依据：docs/方案-AI精炼-v2.md 第 1.3 节 13 步 + 第 2 节评审处置（P3/P4/P6/P7/P8/P9/P13），
    // 以及 docs/运行时能力实测.md（唯一权威；方案文档里与实测冲突的签名一律以实测为准）。
    //
    // 本函数只负责「在专属工作区的临时会话里把素材跑一遍模型、拿回可校验的条目」，
    // 不渲染交接包、**不改 buildHandoverPack**（接线是 wire-integrator 的活）。
    //
    // 实测约束（docs/运行时能力实测.md 的节号）：
    //   · 零-C2   所有 remote.* 统一返回 { ok:true, value } / { ok:false, error:{ code, details } }
    //   · 零-C3   selectModel 的 reasoningEffort 是可选：源会话没有该字段就必须整个省略
    //   · 一      create 返回的 sessionId「may differ」⇒ 一律用返回值；agentPreset 实测真生效
    //   · 三      prompt 的 mode 只有 queue|steer，返回只有 { accepted:true }，不代表模型跑成功
    //   · 四      events 的 records 元素是 { type:'event', event:{ type, seq, time, data } }
    //   · 五      prompt 接受后 running 仍可能短暂为 false ⇒ 不许只轮询 running===false 就收工
    //   · 十三 G5 modelCatalog 里没有 contextWindow ⇒ 只能读 contextPressure / request/context
    //   · 十三 G1 「归档后不留在主列表」没有正向判据 ⇒ 只正确调用 archiveSession 并记录返回集合，
    //             **绝不拿 session.list() 当判据**
    //   · 十三 G2 remote.session.wait 未实测 ⇒ 本实现不依赖它，走「先见 turn/start 再判 turn/end」
    //             的双判据轮询（P3），wait 只作为注释里的备选记着。

    /** 精炼用的极简 preset id（默认由插件自带的 cordis.patch.yml 注册）。 */
    var REFINE_PRESET_ID = 'handoff-refine';
    /**
     * 精炼区路径的存储键。
     *
     * 语义：**空 = 不指定专属区**（直接用源会话所在工作区）；
     * 有值 = 用这个目录建精炼会话（目录必须已存在 —— Client 半拿不到 node:fs，自建不了目录）。
     *
     * 为什么做成设置项而不是写死：写死任何一个绝对路径，在别人机器上必然不存在，
     * 会白跑一次失败的 workspace.create 再回落。交给用户填自己真实的目录即可。
     */
    var REFINE_WS_KEY = 'dsh-session-handoff:refine-workspace';

    /** 读精炼区路径（未设置时返回空串）。 */
    function resolveRefineWorkspacePath() {
      var raw = readStoredString(REFINE_WS_KEY);
      return typeof raw === 'string' ? raw.trim() : '';
    }

    /** 写精炼区路径（空串 = 清除，回到「用源会话工作区」）。 */
    function setRefineWorkspacePath(value) {
      var next = typeof value === 'string' ? value.trim() : '';
      try {
        var store = storage();
        if (store !== null) {
          if (next === '') store.removeItem(REFINE_WS_KEY);
          else store.setItem(REFINE_WS_KEY, next);
        }
      } catch (e) { /* 写不进去也不致命：本次加载内用返回值 */ }
      return next;
    }
    /** 等完成时的轮询间隔（P3）。 */
    var REFINE_POLL_MS = 300;
    /** 软门限（P3 / 5.4）：5 分钟黄字提醒，10 分钟红字告警，**都不中断**。 */
    var REFINE_WARN_MS = 300000;
    var REFINE_ALERT_MS = 600000;
    /** 分批预算：按 contextWindow 的比例切（P4）。没有 contextWindow 时用保守默认值。 */
    var REFINE_CONTEXT_FILL_RATIO = 0.4;
    var REFINE_MIN_BATCH_CHARS = 20000;
    var REFINE_DEFAULT_CONTEXT_WINDOW = 200000;
    /** 每次轮询读多少条事件；页被截断时自动放大。 */
    var REFINE_EVENTS_PAGE = 400;
    var REFINE_EVENTS_PAGE_MAX = 4000;
    /** 取消后等静止的轮询次数（P8）：40 * 300ms = 12 秒。 */
    var REFINE_CANCEL_SETTLE_TRIES = 40;
    /** P6：精炼会话黑名单 —— 它们自己永远不能再当数据源，避免循环污染。 */
    var REFINE_SOURCE_BLACKLIST = new Set();
    /** P7：以源 sessionId 为 key 的在飞表，防连点串会话。 */
    var refineInflight = new Map();

    /** 统一失败形状（不抛，调用方按 code 分流，不看 message 文案）。 */
    function refineFail(code, message, details) {
      var out = { ok: false, code: code, message: message };
      if (details !== undefined) out.details = details;
      return out;
    }

    /** 把内部异常（含 refine 层的 RefineError）转成统一失败形状。 */
    function refineFailFromError(error, fallbackCode) {
      var code = error && typeof error.code === 'string' && error.code !== '' ? error.code : fallbackCode;
      var message = error && error.message ? String(error.message) : String(error);
      var details = error && error.detail && typeof error.detail === 'object' ? error.detail : undefined;
      return refineFail(code, message, details);
    }

    /** 生成一个新的 id（requestId 与 sessionId 每次都要新生成，P7）。 */
    function refineNewId() {
      try {
        if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      } catch (error) { /* 回落时间戳 */ }
      return 'r' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000000000).toString(36);
    }

    function refineIsAborted(signal) {
      return !!(signal && signal.aborted === true);
    }

    /** 可被 signal 打断的 sleep（AbortSignal 一响立刻返回，不抛）。 */
    function refineSleep(ms, signal) {
      return new Promise(function (resolve) {
        var timer = setTimeout(function () { cleanup(); resolve(); }, ms);
        function cleanup() {
          clearTimeout(timer);
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        }
        function onAbort() { cleanup(); resolve(); }
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort);
      });
    }

    /** 取一个 remote 命名空间服务（优先 ctx.get('remote.X')，回退 ctx.get('remote').X）。 */
    function refineRemoteService(ctx, name) {
      try {
        if (!ctx || typeof ctx.get !== 'function') return null;
        var svc = null;
        try { svc = ctx.get('remote.' + name); } catch (error) { svc = null; }
        if (!svc) {
          try {
            var ns = ctx.get('remote');
            if (ns && typeof ns === 'object' && ns[name]) svc = ns[name];
          } catch (error2) { svc = null; }
        }
        return svc && typeof svc === 'object' ? svc : null;
      } catch (error3) {
        return null;
      }
    }

    /** 把 { ok,value } / 裸值 / 空响应统一成 { ok:true, value } 或 { ok:false, code, message, details }。 */
    function refineCallOf(response) {
      if (response === undefined || response === null) return refineFail('REFINE_EMPTY_RESPONSE', '宿主返回空响应');
      if (typeof response === 'object' && response.ok === false) {
        var err = response.error && typeof response.error === 'object' ? response.error : {};
        var out = refineFail(String(err.code || 'REFINE_REMOTE_FAILED'), String(err.message || '宿主调用失败'));
        if (err.details !== undefined) out.details = err.details;
        return out;
      }
      return { ok: true, value: response.value !== undefined ? response.value : response };
    }

    /** 归一化素材：必须是能追到 seq 的段落数组（纯文本无法补 source.ref，直接拒绝）。 */
    function refineNormalizeMaterials(materials) {
      var list = null;
      var title = '';
      if (Array.isArray(materials)) {
        list = materials;
      } else if (materials && typeof materials === 'object') {
        list = Array.isArray(materials.segments) ? materials.segments : null;
        if (typeof materials.title === 'string') title = materials.title.trim();
      }
      if (list === null) {
        return refineFail('REFINE_BAD_MATERIALS', 'materials 必须是段落数组或 { segments: [...] }（每条必须带 seq，否则补不出 source.ref）');
      }
      var segments = [];
      for (var i = 0; i < list.length; i++) {
        var raw = list[i];
        if (!raw || typeof raw !== 'object') return refineFail('REFINE_BAD_MATERIALS', '第 ' + (i + 1) + ' 段不是对象');
        var seq = Number(raw.seq);
        if (!Number.isSafeInteger(seq) || seq < 0) {
          return refineFail('REFINE_BAD_MATERIALS', '第 ' + (i + 1) + ' 段的 seq 必须是 >=0 的整数');
        }
        var text = typeof raw.text === 'string' ? raw.text : '';
        if (text.trim() === '') continue;
        var seg = { seq: seq, text: text };
        if (typeof raw.type === 'string' && raw.type !== '') seg.type = raw.type;
        else if (typeof raw.kind === 'string' && raw.kind !== '') seg.type = raw.kind;
        segments.push(seg);
      }
      if (segments.length === 0) return refineFail('REFINE_NO_MATERIALS', '素材里没有任何非空段落');
      segments.sort(function (a, b) { return a.seq - b.seq; });
      var chars = 0;
      for (var j = 0; j < segments.length; j++) chars += segments[j].text.length;
      return { ok: true, segments: segments, title: title, chars: chars };
    }

    /** 把一段素材渲染成批文本，并记下每段正文在批文本里的偏移（回查定位用）。 */
    function refineBuildBatchText(segments) {
      var parts = [];
      var spans = [];
      var offset = 0;
      for (var i = 0; i < segments.length; i++) {
        var seg = segments[i];
        var head = '[seq-' + seg.seq + (seg.type ? ' ' + seg.type : '') + '] ';
        var start = offset + head.length;
        var end = start + seg.text.length;
        parts.push(head + seg.text);
        offset = end;
        spans.push({ seq: seg.seq, start: start, end: end });
        parts.push('\n');
        offset += 1;
      }
      return { text: parts.join(''), spans: spans };
    }

    /** 按字符预算切批（P4）。单个超大段落独占一批，绝不切段（切段会破坏原文逐字性）。 */
    function refineSplitBatches(segments, perBatchChars) {
      var budget = Number.isFinite(perBatchChars) && perBatchChars > 0 ? perBatchChars : REFINE_MIN_BATCH_CHARS;
      var batches = [];
      var current = [];
      var size = 0;
      for (var i = 0; i < segments.length; i++) {
        var seg = segments[i];
        var cost = seg.text.length + 24;
        if (current.length > 0 && size + cost > budget) {
          batches.push(current);
          current = [];
          size = 0;
        }
        current.push(seg);
        size += cost;
      }
      if (current.length > 0) batches.push(current);
      if (batches.length === 0) batches.push([]);
      return batches;
    }

    /** 给通过回查的条目补 source.ref（T4 约定 ①：default 空串，必须由调用方按批次补 seq-<数字>）。 */
    function refineAttachSourceRefs(valid, spans, batchText) {
      var items = [];
      for (var i = 0; i < valid.length; i++) {
        var item = valid[i];
        var entry = item.entry;
        var seq = -1;
        if (item.exact === true && item.at >= 0) {
          for (var s = 0; s < spans.length; s++) {
            if (item.at >= spans[s].start && item.at < spans[s].end) { seq = spans[s].seq; break; }
          }
        }
        if (seq === -1) {
          var needle = refineStripWhitespace(entry.statement);
          for (var s2 = 0; s2 < spans.length; s2++) {
            if (needle === '') break;
            var hay = refineStripWhitespace(batchText.slice(spans[s2].start, spans[s2].end));
            if (hay.indexOf(needle) !== -1) { seq = spans[s2].seq; break; }
          }
        }
        if (seq === -1) {
          // 宁可整包失败，也绝不编造一个 ref（编出来的 ref 会让下游 E_SOURCE_MISMATCH）。
          return refineFail('REFINE_SOURCE_UNRESOLVED', '这条语句定位不到来源 seq：' + String(entry.statement).slice(0, 120), {
            statement: entry.statement,
          });
        }
        var copy = {};
        for (var key in entry) { if (Object.prototype.hasOwnProperty.call(entry, key)) copy[key] = entry[key]; }
        copy.source = { ref: 'seq-' + seq };
        if (entry.source && entry.source.established_at !== undefined) copy.source.established_at = entry.source.established_at;
        items.push(copy);
      }
      return { ok: true, items: items };
    }

    /** 读源会话工作目录（工作区回落用）。 */
    async function refineReadWorkingDirectory(ctx, sessionId) {
      var svc = refineRemoteService(ctx, 'session');
      if (svc === null || typeof svc.projections !== 'function') return '';
      var response = null;
      try { response = await svc.projections({ sessionId: sessionId }); } catch (error) { response = null; }
      var got = refineCallOf(response);
      if (got.ok === false) return '';
      var value = got.value && got.value.values ? got.value.values : {};
      return typeof value.workingDirectory === 'string' ? value.workingDirectory : '';
    }

    /** 试着按路径解析一个工作区，成功返回 workspaceId，失败返回 null（不抛）。 */
    async function refineTryWorkspacePath(workspaceService, path) {
      var response = null;
      try { response = await workspaceService.create({ path: path }); } catch (error) { response = null; }
      var got = refineCallOf(response);
      if (got.ok === false) return null;
      var value = got.value || {};
      var workspace = value.workspace && typeof value.workspace === 'object' ? value.workspace : null;
      if (workspace && typeof workspace.workspaceId === 'string' && workspace.workspaceId !== '') return workspace.workspaceId;
      return null;
    }

    /**
     * ⑥ 前置校验 preset 是否真的注册了（T2 提示 b）：
     * remote.agentPresets.list()（0 参数）能读到 roster；读不到就跳过、交给 create 的
     * agent-preset/not-found 兜底（那条也会带 available 列表）。
     * 返回 { ok:true, checked:boolean, available:string[] } 或 { ok:false, ... }。
     */
    async function refineCheckPreset(ctx, presetId) {
      var svc = refineRemoteService(ctx, 'agentPresets');
      if (svc === null || typeof svc.list !== 'function') return { ok: true, checked: false, available: [] };
      var response = null;
      try { response = await svc.list(); } catch (error) { return { ok: true, checked: false, available: [] }; }
      var got = refineCallOf(response);
      if (got.ok === false) return { ok: true, checked: false, available: [] };
      var value = got.value;
      var items = Array.isArray(value) ? value : (value && Array.isArray(value.items) ? value.items : null);
      if (items === null) return { ok: true, checked: false, available: [] };
      var available = [];
      var found = false;
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var id = '';
        if (typeof item === 'string') id = item;
        else if (item && typeof item === 'object') id = typeof item.id === 'string' ? item.id : (typeof item.presetId === 'string' ? item.presetId : '');
        if (id === '') continue;
        available.push(id);
        if (id === presetId) found = true;
      }
      if (!found) {
        return refineFail('REFINE_PRESET_MISSING',
          '宿主里没有 ' + presetId + ' 预设（可用：' + (available.join('/') || '（空）') + '）。请检查 cordis.patch.yml 里的 preset 注册并重启。',
          { available: available });
      }
      return { ok: true, checked: true, available: available };
    }

    /**
     * ⑥ 决定精炼会话挂在哪里：
     *   ① 精炼区目录（存在就复用；本函数绝不 workspace.delete —— P14/全局禁删）；
     *   ② 精炼区目录不存在时，回落源会话所在工作区；
     *   ③ 连工作区都解析不出来时，只带 cwd 让宿主自己找（cwd 与 workspaceId 互斥，实测传两个会被拒）。
     */
    async function refineEnsureWorkspace(ctx, sourceSessionId, overridePath) {
      var ws = refineRemoteService(ctx, 'workspace');
      if (ws === null || typeof ws.create !== 'function') {
        return refineFail('REFINE_NO_WORKSPACE_SERVICE', '宿主未提供 remote.workspace 服务');
      }
      var refinePath = typeof overridePath === 'string' && overridePath !== '' ? overridePath : resolveRefineWorkspacePath();
      // 没指定精炼区（默认）→ 直接走第②级，别拿空路径去撞 workspace/invalid-path。
      var first = refinePath === '' ? null : await refineTryWorkspacePath(ws, refinePath);
      if (first !== null) return { ok: true, workspaceId: first, source: 'refine-area', path: refinePath };
      // 第①级失败。t9 验收实测根因：workspace.create 对不存在的目录返回 workspace/invalid-path，
      // 它不会自动建目录；而 Client 半拿不到 node:fs（t1 实测 require 只认 11 个平台种子词），
      // 代码无法自建目录。这里记标记，供最终错误文案给出可读修复指引。
      var refineAreaUnavailable = true;
      var wd = await refineReadWorkingDirectory(ctx, sourceSessionId);
      if (wd !== '') {
        var second = await refineTryWorkspacePath(ws, wd);
        if (second !== null) return { ok: true, workspaceId: second, source: 'source-workspace', path: wd };
        return { ok: true, cwd: wd, source: 'source-cwd', path: wd };
      }
      // 三级全落空：错误文案必须告诉使用者怎么做，而不是只说拿不到工作区（t9 验收最严重问题）。
      var tips = [];
      if (refineAreaUnavailable) {
        tips.push('请先手动创建精炼区目录：' + refinePath);
        tips.push('本插件运行在渲染进程、取不到文件系统能力，无法自动建目录');
      }
      tips.push('或换一个已有工作区的会话再试');
      return refineFail('REFINE_NO_WORKSPACE',
        '拿不到精炼区工作区，也读不到源会话的工作目录。' + tips.join('；'),
        { refinePath: refinePath, sourceSessionId: String(sourceSessionId) });
    }

    /**
     * ⑦ / P9 模型来源：modelHint（显式指定）> 源会话 modelSelection.lastUsed（次选 next）
     * > 全局 agent-default-model（宿主真实配置，不是猜）。全都读不到就报错，绝不猜。
     * reasoningEffort 只在源对象真的有这个字段时原样带上（零-C3）。
     */
    async function refineResolveModel(ctx, sourceSessionId, hint) {
      if (hint && typeof hint === 'object' &&
          typeof hint.provider === 'string' && hint.provider !== '' &&
          typeof hint.model === 'string' && hint.model !== '') {
        var fromHint = { ok: true, provider: hint.provider, model: hint.model, source: 'modelHint' };
        if (typeof hint.reasoningEffort === 'string' && hint.reasoningEffort !== '') fromHint.reasoningEffort = hint.reasoningEffort;
        return fromHint;
      }
      var svc = refineRemoteService(ctx, 'session');
      if (svc === null) return refineFail('REFINE_NO_REMOTE_SESSION', '宿主未提供 remote.session 服务');
      var response = null;
      try { response = await svc.projections({ sessionId: sourceSessionId }); } catch (error) { response = null; }
      var got = refineCallOf(response);
      if (got.ok) {
        var values = got.value && got.value.values ? got.value.values : {};
        var selection = values.modelSelection && typeof values.modelSelection === 'object' ? values.modelSelection : {};
        var picked = null;
        var pickedSource = '';
        if (selection.lastUsed && typeof selection.lastUsed === 'object') { picked = selection.lastUsed; pickedSource = 'lastUsed'; }
        else if (selection.next && typeof selection.next === 'object') { picked = selection.next; pickedSource = 'next'; }
        if (picked && typeof picked.provider === 'string' && picked.provider !== '' &&
            typeof picked.model === 'string' && picked.model !== '') {
          var found = { ok: true, provider: picked.provider, model: picked.model, source: pickedSource };
          if (typeof picked.reasoningEffort === 'string' && picked.reasoningEffort !== '') found.reasoningEffort = picked.reasoningEffort;
          return found;
        }
      }
      var settings = refineRemoteService(ctx, 'settings');
      if (settings !== null && typeof settings.describe === 'function') {
        var described = null;
        try { described = await settings.describe(); } catch (error2) { described = null; }
        var describedGot = refineCallOf(described);
        if (describedGot.ok) {
          var doc = describedGot.value || {};
          var namespaces = Array.isArray(doc.namespaces) ? doc.namespaces : [];
          for (var i = 0; i < namespaces.length; i++) {
            var entry = namespaces[i];
            if (!entry || entry.ns !== 'agent-default-model') continue;
            var val = entry.value && typeof entry.value === 'object' ? entry.value : null;
            if (!val || typeof val.provider !== 'string' || val.provider === '' ||
                typeof val.model !== 'string' || val.model === '') continue;
            var fallback = { ok: true, provider: val.provider, model: val.model, source: 'agent-default-model' };
            if (typeof val.reasoningEffort === 'string' && val.reasoningEffort !== '') fallback.reasoningEffort = val.reasoningEffort;
            return fallback;
          }
        }
      }
      return refineFail('REFINE_NO_MODEL', '读不到源会话的 modelSelection.lastUsed，也读不到全局默认模型 —— 不猜，直接失败（P9）');
    }

    /**
     * 找一个宿主**当前确实可用**的模型来跑精炼（2026-11-14 新增）。
     *
     * 背景：宿主 selectModel 内部走 requireModel → modelAvailable（dsh-api-session-controller）：
     *   · provider 必须在 llm.listProviders() 里
     *   · 且该 provider 的 listModels() 必须含这个 model
     * 源会话记着的 lastUsed 可能指向已卸载的 provider（实测某路由已不在 26 个 provider 中），
     * 这时精炼会话无论如何都选不上模型。本函数从「当前可用的 provider」里挑一个能用的。
     *
     * 挑选顺序（优先级从高到低，全部来自宿主真实数据，不猜测）：
     *   ① 源 provider 若仍在列表里 → 用它的第一个 model
     *   ② 同一个前缀家族里的其它 provider（多路由切换的常见情形）
     *   ③ 任何一个能列出一个以上 model 的 provider
     *
     * @param {object} ctx Cordis 上下文
     * @param {object} sessionSvc remote.session 服务
     * @param {string[]} excludeProviders 不再尝试的 provider（通常是被拒的那个）
     * @returns {Promise<object>} {ok:true, provider, model} 或 {ok:false, message}
     */
    async function refinePickAvailableModel(ctx, sessionSvc, excludeProviders) {
      var excluded = {};
      var ex = Array.isArray(excludeProviders) ? excludeProviders : [];
      for (var ei = 0; ei < ex.length; ei++) excluded[ex[ei]] = true;

      var llm = refineRemoteService(ctx, 'llm');
      if (llm === null || typeof llm.listProviders !== 'function') {
        return { ok: false, message: '宿主未提供 remote.llm 服务，无法列举可用 provider' };
      }

      var provNames = [];
      try {
        var listed = await llm.listProviders();
        var provArr = listed && listed.value !== undefined ? listed.value : listed;
        if (Array.isArray(provArr)) {
          for (var pi = 0; pi < provArr.length; pi++) {
            var one = provArr[pi];
            var pid = one && typeof one === 'object' ? (one.id || one.provider) : one;
            if (typeof pid === 'string' && pid !== '') provNames.push(pid);
          }
        }
      } catch (errorL) { /* 下面统一报错 */ }

      if (provNames.length === 0) {
        return { ok: false, message: '宿主 listProviders() 返回空，没有可选 provider' };
      }

      // 家族优先级：多路由场景下，同一前缀家族的其它路由通常还在。
      // 家族 = provider id 里第一个 '-' 之前的部分（如 "acme-cn-x1" 与 "acme-global-x2" 同属 "acme"）；
      // 没有 '-' 的就是它自己。不写死任何具体厂商名，换谁来都能用。
      var familyOf = function (name) {
        var s = String(name === undefined || name === null ? '' : name);
        var cut = s.indexOf('-');
        return cut > 0 ? s.slice(0, cut) : s;
      };
      var wantedFamilies = {};
      for (var wi = 0; wi < ex.length; wi++) wantedFamilies[familyOf(ex[wi])] = true;

      var ordered = provNames.filter(function (p) { return !excluded[p]; });
      ordered.sort(function (a, b) {
        var fa = wantedFamilies[familyOf(a)] ? 0 : 1;
        var fb = wantedFamilies[familyOf(b)] ? 0 : 1;
        return fa - fb;
      });

      /* 候选模型来源（客户端侧拿不到 llm.listModels —— 它是 Host 方法，Client 半调不到）：
       * 【实测】改用 session.list() 里各会话的 modelSelection —— 那是宿主真实回填的数据，
       * 「最近有人成功用过」的模型必然是可用的。
       * 按最近使用时间倒序，跳过被排除的 provider。 */
      var candidates = [];
      if (sessionSvc && typeof sessionSvc.list === 'function') {
        try {
          var listed2 = await sessionSvc.list({});
          var items = listed2 && listed2.value && Array.isArray(listed2.value.items) ? listed2.value.items : [];
          for (var si = 0; si < items.length; si++) {
            var sess = items[si];
            var pv = sess && sess.projections && sess.projections.values ? sess.projections.values : null;
            var sel = pv && pv.modelSelection ? (pv.modelSelection.lastUsed || pv.modelSelection.next) : null;
            if (!sel || typeof sel.provider !== 'string' || typeof sel.model !== 'string') continue;
            candidates.push({
              provider: sel.provider,
              model: sel.model,
              reasoningEffort: typeof sel.reasoningEffort === 'string' ? sel.reasoningEffort : undefined,
              updated: Number(sess.updatedAt) || 0,
            });
          }
          candidates.sort(function (a, b) { return b.updated - a.updated; });
        } catch (errorL2) { candidates = []; }
      }

      // 去重（provider+model 相同只留最新那条）+ 排除 + 家族优先
      var seenKey = {};
      var finalList = [];
      for (var ki = 0; ki < candidates.length; ki++) {
        var c = candidates[ki];
        if (excluded[c.provider]) continue;
        var key = c.provider + '/' + c.model;
        if (Object.prototype.hasOwnProperty.call(seenKey, key)) continue;
        seenKey[key] = true;
        finalList.push(c);
      }
      finalList.sort(function (a, b) {
        var fa = wantedFamilies[familyOf(a.provider)] ? 0 : 1;
        var fb = wantedFamilies[familyOf(b.provider)] ? 0 : 1;
        if (fa !== fb) return fa - fb;
        return b.updated - a.updated;
      });

      for (var fi2 = 0; fi2 < finalList.length && fi2 < 40; fi2++) {
        var cand = finalList[fi2];
        var out = { ok: true, provider: cand.provider, model: cand.model };
        if (typeof cand.reasoningEffort === 'string' && cand.reasoningEffort !== '') out.reasoningEffort = cand.reasoningEffort;
        return out;
      }

      return {
        ok: false,
        message: '遍历了 ' + ordered.length + ' 个 provider 都没能列出任何模型',
      };
    }

    /** ⑧ 分批预算的真实来源（十三 G5：modelCatalog 里没有 contextWindow）。 */
    async function refineResolveContextWindow(ctx, sourceSessionId) {
      var svc = refineRemoteService(ctx, 'session');
      var fallback = { ok: true, contextWindow: REFINE_DEFAULT_CONTEXT_WINDOW, source: 'default' };
      if (svc === null) return fallback;
      var response = null;
      try { response = await svc.projections({ sessionId: sourceSessionId }); } catch (error) { response = null; }
      var got = refineCallOf(response);
      if (got.ok) {
        var values = got.value && got.value.values ? got.value.values : {};
        var pressure = values.contextPressure;
        if (pressure && typeof pressure === 'object' && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0) {
          return { ok: true, contextWindow: pressure.contextWindow, source: 'contextPressure' };
        }
      }
      if (typeof svc.events === 'function') {
        var page = null;
        try { page = await svc.events({ address: { kind: 'session', sessionId: sourceSessionId }, maxMessages: 200 }); } catch (error2) { page = null; }
        var pageGot = refineCallOf(page);
        if (pageGot.ok) {
          var records = pageGot.value && Array.isArray(pageGot.value.records) ? pageGot.value.records : [];
          for (var i = records.length - 1; i >= 0; i--) {
            var rec = records[i];
            var ev = rec && rec.event ? rec.event : null;
            if (!ev || ev.type !== 'request/context') continue;
            var data = ev.data && typeof ev.data === 'object' ? ev.data : {};
            if (Number.isFinite(data.contextWindow) && data.contextWindow > 0) {
              return { ok: true, contextWindow: data.contextWindow, source: 'request/context' };
            }
          }
        }
      }
      return fallback;
    }

    /** 读一个会话当前的游标（用 state.cursor，再与末页最大 seq 取大者，避免基线落后）。 */
    async function refineCurrentCursor(ctx, sessionId) {
      var svc = refineRemoteService(ctx, 'session');
      if (svc === null) return refineFail('REFINE_NO_REMOTE_SESSION', '宿主未提供 remote.session 服务');
      var cursor = -1;
      var stateResponse = null;
      try { stateResponse = await svc.state({ sessionId: sessionId }); } catch (error) { stateResponse = null; }
      var stateGot = refineCallOf(stateResponse);
      if (stateGot.ok === false) return stateGot;
      var stateValue = stateGot.value || {};
      if (Number.isFinite(stateValue.cursor)) cursor = stateValue.cursor;
      var pageResponse = null;
      try { pageResponse = await svc.events({ address: { kind: 'session', sessionId: sessionId }, maxMessages: 20 }); } catch (error2) { pageResponse = null; }
      var pageGot = refineCallOf(pageResponse);
      if (pageGot.ok) {
        var pageValue = pageGot.value || {};
        if (Number.isFinite(pageValue.cursor) && pageValue.cursor > cursor) cursor = pageValue.cursor;
        var records = Array.isArray(pageValue.records) ? pageValue.records : [];
        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          var ev = rec && rec.event ? rec.event : null;
          if (ev && Number.isFinite(ev.seq) && ev.seq > cursor) cursor = ev.seq;
        }
      }
      return { ok: true, cursor: cursor < 0 ? 0 : cursor };
    }

    /**
     * ⑨ 等本轮跑完（P3）。双判据：turn/end 事件（主）+ state.running===false（辅）。
     * ★ 实测坑（五）：prompt 接受后 running 仍可能短暂为 false，所以必须先看到本轮的 turn/start，
     *   再看 turn/end；页被截断看不到 turn/start 时，退化为「turn/end.seq > 基线 + running===false」。
     * ★ 无硬超时：5 分钟只提醒、10 分钟只告警，绝不自动中断（5.4）；只有用户点取消才停。
     */
    async function refineWaitForTurn(ctx, sessionId, baselineSeq, token) {
      var svc = refineRemoteService(ctx, 'session');
      if (svc === null || typeof svc.events !== 'function') {
        return refineFail('REFINE_NO_EVENTS_METHOD', '宿主 remote.session 没有 events 方法');
      }
      var address = { kind: 'session', sessionId: sessionId };
      var seenStartSeq = -1;
      var turnNo = -1;
      var observedRunning = false;
      var pageLimit = REFINE_EVENTS_PAGE;
      var hardFailures = 0;
      var warnedWarn = false;
      var warnedAlert = false;
      var replies = new Map();
      for (;;) {
        if (refineIsAborted(token.signal)) return refineFail('HANDOFF_CANCELLED', '已取消（输入框内容保留）');
        var elapsed = Date.now() - token.startedAt;
        if (!warnedWarn && elapsed >= REFINE_WARN_MS) {
          warnedWarn = true;
          token.report('refine', { level: 'warn', message: '已 5 分钟。大会话或较慢的模型需要更久，可以继续等或取消。', elapsedMs: elapsed });
        }
        if (!warnedAlert && elapsed >= REFINE_ALERT_MS) {
          warnedAlert = true;
          token.report('refine', { level: 'alert', message: '已超 10 分钟，可能出问题。可以取消，也可以继续等。', elapsedMs: elapsed });
        }
        var response = null;
        try { response = await svc.events({ address: address, maxMessages: pageLimit }); } catch (error) { response = null; }
        var got = refineCallOf(response);
        if (got.ok === false) {
          if (got.code === 'session/not-found') return got;
          hardFailures += 1;
          if (hardFailures >= 10) return got;
          await refineSleep(REFINE_POLL_MS, token.signal);
          continue;
        }
        hardFailures = 0;
        var value = got.value || {};
        var records = Array.isArray(value.records) ? value.records : [];
        var endEvent = null;
        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          var ev = rec && rec.event ? rec.event : null;
          if (!ev || typeof ev !== 'object') continue;
          var seq = Number(ev.seq);
          if (!Number.isFinite(seq)) continue;
          var data = ev.data && typeof ev.data === 'object' ? ev.data : {};
          // ★ 修复（2026-12-03，实测死循环）：turn/start 只认**本次**的，即 seq > baselineSeq。
          //   旧写法把「页面里第一个 turn/start」当本轮起点，而那一批早的 turn/start 属于**上一批**：
          //   第 2 批开始轮询时，页面里同时有 turn1(start seq=6) 与 turn2(start seq=19)，
          //   旧代码把 turnNo 钉成 1，于是 turn2 的 turn/end(data.turn=2) 被下面
          //   data.turn !== turnNo 那条判断把 turn2 的结束事件过滤掉 ⇒ endEvent 永远是 null ⇒ 无限轮询，
          //   表现为「前两批出来了，然后卡死，第 3 批的 prompt 从没发出去」。
          //   （2026-11-08 那条「turn/start 不能按 baseline 过滤」的顾虑仍然成立：
          //     若页面里没有任何 seq > baseline 的 turn/start，turnNo 保持 -1，
          //     下面的完成判定会退回 endEvent.seq > baselineSeq 这条路径，不受影响。）
          //   取 seq 最大的那个：页面里可能同时出现多个 seq > baseline 的 turn/start，
          //   最靠近现在的那个才是本批。
          if (ev.type === 'turn/start') {
            if (seq > baselineSeq && seq > seenStartSeq) {
              seenStartSeq = seq;
              if (Number.isFinite(data.turn)) turnNo = data.turn;
            }
            continue;
          }
          // 其余事件仍按 baseline 过滤（只要本次之后产生的）
          if (seq <= baselineSeq) continue;
          if (ev.type === 'assistant/message') {
            var message = data.message && typeof data.message === 'object' ? data.message : data;
            var text = clientTextOf(message ? message.content : undefined);
            if (text.trim() !== '' && !replies.has(seq)) replies.set(seq, text);
          } else if (ev.type === 'turn/end') {
            // 同一个 turn 的结束事件才算（turn 号对不上就跳过）
            if (turnNo >= 0 && Number.isFinite(data.turn) && data.turn !== turnNo) continue;
            if (endEvent === null || seq < endEvent.seq) endEvent = { seq: seq, reason: data.reason && typeof data.reason === 'object' ? data.reason : {} };
          }
        }
        if (endEvent !== null) {
          var stateResponse = null;
          try { stateResponse = await svc.state({ sessionId: sessionId }); } catch (error2) { stateResponse = null; }
          var stateGot = refineCallOf(stateResponse);
          if (stateGot.ok === false && stateGot.code === 'session/not-found') return stateGot;
          var running = stateGot.ok ? (stateGot.value || {}).running === true : false;
          if (running) {
            observedRunning = true;
          } else if (seenStartSeq !== -1 || observedRunning || endEvent.seq > baselineSeq) {
            var replyText = '';
            var seqs = Array.from(replies.keys()).sort(function (a, b) { return a - b; });
            for (var k = 0; k < seqs.length; k++) {
              if (replyText !== '') replyText += '\n';
              replyText += replies.get(seqs[k]);
            }
            var reasonError = endEvent.reason && endEvent.reason.error ? endEvent.reason.error : null;
            var reasonText = '';
            if (reasonError && typeof reasonError.message === 'string' && reasonError.message !== '') {
              reasonText = reasonError.message;
            } else if (endEvent.reason && typeof endEvent.reason.text === 'string' && endEvent.reason.text !== '') {
              reasonText = endEvent.reason.text;
            }
            return {
              ok: true,
              turn: turnNo,
              endSeq: endEvent.seq,
              reasonKind: typeof endEvent.reason.kind === 'string' ? endEvent.reason.kind : '',
              reasonText: reasonText.slice(0, 800),
              replyText: replyText,
              elapsedMs: Date.now() - token.startedAt,
            };
          }
        }
        if (value.hasMore === true && endEvent === null && pageLimit < REFINE_EVENTS_PAGE_MAX) {
          pageLimit = Math.min(pageLimit * 4, REFINE_EVENTS_PAGE_MAX);
        }
        await refineSleep(REFINE_POLL_MS, token.signal);
      }
    }

    /** ⑧ P8 取消：cancel → 等静止 → 归档（归档由调用方 finally 统一做）。 */
    async function refineCancelSession(ctx, sessionId) {
      var svc = refineRemoteService(ctx, 'session');
      if (svc === null || typeof svc.cancel !== 'function') return false;
      try { await svc.cancel({ sessionId: sessionId }); } catch (error) { return false; }
      for (var i = 0; i < REFINE_CANCEL_SETTLE_TRIES; i++) {
        var response = null;
        try { response = await svc.state({ sessionId: sessionId }); } catch (error2) { response = null; }
        var got = refineCallOf(response);
        if (got.ok === false) break;
        if ((got.value || {}).running !== true) break;
        await refineSleep(REFINE_POLL_MS);
      }
      return true;
    }

    /**
     * ⑬ 归档（P14：只归档，绝不 delete）。
     * 返回 archivedSessionIds 是否包含本会话（true/false），拿不到就返回 null。
     * ★ G1：session.list() 不会因归档而隐藏会话，所以本函数**不**用 list 做任何判断。
     */
    async function refineArchiveSession(ctx, sessionId) {
      var ws = refineRemoteService(ctx, 'workspace');
      if (ws === null || typeof ws.archiveSession !== 'function') return null;
      var response = null;
      try { response = await ws.archiveSession({ sessionId: sessionId, stopActivity: true }); } catch (error) { return null; }
      var got = refineCallOf(response);
      if (got.ok === false) return null;
      var ids = (got.value || {}).archivedSessionIds;
      if (!Array.isArray(ids)) return null;
      return ids.indexOf(sessionId) !== -1;
    }

    /**
     * ★ T14 主入口：在「_交接精炼区」的临时会话里跑一次模型，把素材挑成可校验的条目。
     *
     * 严格照 docs/方案-AI精炼-v2.md 第 1.3 节 13 步 + 评审处置实现，签名里的 API 形状一律以
     * docs/运行时能力实测.md 为准。**不改 buildHandoverPack**：本函数只产出条目，接线由调用方做。
     *
     * @param {object} ctx Cordis 上下文（内部用 ctx.get('remote.session') 等）
     * @param {object} options
     *   - sourceSessionId {string} 源会话（只读；本函数不写它任何东西）
     *   - materials {Array<{seq:number, text:string, type?:string}>|{segments:Array,title?:string}}
     *       必须是能追到 seq 的段落（纯文本补不出 source.ref，会被 REFINE_BAD_MATERIALS 拒掉）
     *   - signal {AbortSignal?} 用户取消
     *   - onProgress {(state)=>void}? 进度回调；state = { stage, detail, level, elapsedMs, batchIndex, batchCount }
     *   - modelHint {{provider,model,reasoningEffort?}}? 显式指定模型（缺省走 P9 的读法）
     *   - workspacePath {string}? 覆盖精炼区路径（缺省为空 = 用源会话所在工作区）
     * @returns {Promise<object>} 成功 { ok:true, entries, learnings, pointers, nextSteps, warnings, ai }；
     *   失败 { ok:false, code, message, details? }（不抛；校验不过整包失败，绝不发半成品）
     */
    async function refineViaTempSession(ctx, options) {
      var opts = options && typeof options === 'object' ? options : {};
      var sourceSessionId = typeof opts.sourceSessionId === 'string' ? opts.sourceSessionId.trim() : '';
      if (sourceSessionId === '') return refineFail('REFINE_BAD_INPUT', 'sourceSessionId 必须是非空字符串');

      // P6 循环污染：精炼会话自己永远不能当数据源。
      if (REFINE_SOURCE_BLACKLIST.has(sourceSessionId)) {
        return refineFail('REFINE_BLACKLISTED_SOURCE', '这个会话是精炼用的临时会话，不能当数据源（防循环污染 P6）');
      }

      // P7 连点：同一源会话同时只允许一次精炼在飞。
      if (refineInflight.has(sourceSessionId)) {
        return refineFail('REFINE_BUSY', '这个会话正在精炼中，请等它结束（防连点 P7）');
      }
      refineInflight.set(sourceSessionId, { startedAt: Date.now() });

      var signal = opts.signal && typeof opts.signal === 'object' ? opts.signal : undefined;
      var startedAt = Date.now();
      var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
      function report(stage, extra) {
        if (onProgress === null) return;
        var state = { stage: stage, elapsedMs: Date.now() - startedAt };
        if (extra && typeof extra === 'object') {
          for (var key in extra) { if (Object.prototype.hasOwnProperty.call(extra, key)) state[key] = extra[key]; }
        }
        try { onProgress(state); } catch (error) { /* 进度回调不能影响主流程 */ }
      }
      var token = { signal: signal, startedAt: startedAt, report: report };

      var sessionSvc = refineRemoteService(ctx, 'session');
      if (sessionSvc === null) return refineFail('REFINE_NO_REMOTE_SESSION', '宿主未提供 remote.session 服务');
      if (typeof sessionSvc.create !== 'function') return refineFail('REFINE_NO_CREATE', '宿主 remote.session 没有 create 方法');

      var refineSessionId = '';
      var cancelled = false;
      var warnings = [];
      // ★ 2026-11-09：记录临时会话是否真的发过 prompt。
      //   实测事故：使用者点发送后，交接新会话的注入器没挂上（binding 缺失），
      //   精炼根本没启动；但临时会话（若已建）会以「0 条消息的空壳」留在列表里。
      //   收尾时据此判断要不要在 warnings 里点出「这次没发出去」。
      var refinePromptSent = false;
      try {
        // ---- ⑧ 先算预算：切批需要 contextWindow，拿不到就用保守默认（G5） ----
        var mats = refineNormalizeMaterials(opts.materials);
        if (mats.ok === false) return mats;
        var ctxWindow = await refineResolveContextWindow(ctx, sourceSessionId);
        var usable = Math.max(REFINE_MIN_BATCH_CHARS, Math.floor(ctxWindow.contextWindow * REFINE_CONTEXT_FILL_RATIO));
        var batches = refineSplitBatches(mats.segments, usable);
        report('refine', { detail: '素材 ' + mats.chars + ' 字 · 共 ' + batches.length + ' 批 · 预算 ' + usable + ' 字/批' });
        if (refineIsAborted(signal)) return refineFail('HANDOFF_CANCELLED', '已取消（输入框内容保留）');

        // ---- ⑦ 模型：读不到就报错，绝不猜（P9）；effort 缺失必须省略（C3）----
        // 放在建会话之前：读不到模型就直接失败，不白建临时会话（也就不会在归档上留垃圾）。
        var model = await refineResolveModel(ctx, sourceSessionId, opts.modelHint);
        if (model.ok === false) return model;
        report('refine', { detail: '模型：' + model.provider + ' / ' + model.model + '（来源 ' + model.source + '）' });

        // ---- ⑥ 前置：preset 有没有注册（T2 提示 b：报「预设不存在」而不是硬发）----
        var presetCheck = await refineCheckPreset(ctx, REFINE_PRESET_ID);
        if (presetCheck.ok === false) return presetCheck;

        // ---- ⑥ 工作区：优先精炼区，绝不 workspace.delete（P14） ----
        var workspace = await refineEnsureWorkspace(ctx, sourceSessionId, opts.workspacePath);
        if (workspace.ok === false) return workspace;
        if (workspace.source !== 'refine-area') {
          warnings.push('精炼区目录不可用，已回落到 ' + workspace.path + '（建议先建好精炼区目录）');
        }

        // ---- ⑥ 建临时会话：全新 sessionId + preset；校验返回的 agentPreset（P13） ----
        var wantedId = 'session-' + refineNewId();
        var createRequest = { sessionId: wantedId, agentPreset: REFINE_PRESET_ID };
        // workspaceId 与 cwd 互斥（实测同时传会被 gateway/bad-request 拒）。
        if (typeof workspace.workspaceId === 'string' && workspace.workspaceId !== '') createRequest.workspaceId = workspace.workspaceId;
        else if (typeof workspace.cwd === 'string' && workspace.cwd !== '') createRequest.cwd = workspace.cwd;
        var createResponse = null;
        try { createResponse = await sessionSvc.create(createRequest); } catch (error) { createResponse = null; }
        var created = refineCallOf(createResponse);
        if (created.ok === false) {
          if (created.code === 'agent-preset/not-found') {
            var available = created.details && Array.isArray(created.details.available) ? created.details.available : [];
            return refineFail('REFINE_PRESET_MISSING',
              '宿主里没有 ' + REFINE_PRESET_ID + ' 预设（可用：' + (available.join('/') || '（空）') + '）。请检查 cordis.patch.yml 里的 preset 注册并重启。',
              { available: available });
          }
          return created;
        }
        var createdValue = created.value || {};
        // schema 明说 sessionId「may differ」⇒ 一律用返回值。
        refineSessionId = typeof createdValue.sessionId === 'string' ? createdValue.sessionId : '';
        if (refineSessionId === '') return refineFail('REFINE_NO_SESSION_ID', 'create 没有返回 sessionId');
        // P6：它一出生就进黑名单，之后任何调用都不能把它当数据源。
        REFINE_SOURCE_BLACKLIST.add(refineSessionId);
        // P13：防「复用了别的会话」——返回的 agentPreset 必须真是我们指定的那个。
        if (typeof createdValue.agentPreset === 'string' && createdValue.agentPreset !== REFINE_PRESET_ID) {
          return refineFail('REFINE_PRESET_MISMATCH',
            'create 返回的 agentPreset 是「' + createdValue.agentPreset + '」而不是「' + REFINE_PRESET_ID + '」，拒绝在错配置的会话里跑（P13）',
            { agentPreset: createdValue.agentPreset });
        }
        report('refine', { detail: '临时会话已建：' + refineSessionId });

        /* ---- ⑦b 绑定模型（select 只允许在空白会话上切 preset ⇒ 必须在第一个 turn 之前，T2 提示 c）
         * ⚠ 2026-11-14 修：原来 selectModel 一失败就直接 return，整个精炼失败，
         *   使用者看到的就是「交接失败: Select an available model before sending a message.」
         *   根因：源会话记着 lastUsed 指向一个已卸载的 provider，但该 provider 已经不在宿主注册表里了
         *   （实测：源会话模型记的 provider，在 listProviders() 的 26 个里找不到）。
         *   宿主 requireModel()（dsh-api-session-controller）会做 modelAvailable 校验：
         *     provider 不在 listProviders() 里 或 该 provider 的 listModels() 不含此 model ⇒ 拒。
         *   修法：先按源模型试；被拒就依次尝试「宿主确实可用的 provider」里的候选模型，
         *   并把实际用了哪个模型写进 warnings，绝不静默换掉。
         *   仍然不行才报错，报错文案带上可选的 provider 清单，方便定位。
         */
        var selectRequest = { sessionId: refineSessionId, provider: model.provider, model: model.model };
        if (typeof model.reasoningEffort === 'string' && model.reasoningEffort !== '') selectRequest.reasoningEffort = model.reasoningEffort;
        var selectResponse = null;
        try { selectResponse = await sessionSvc.selectModel(selectRequest); } catch (error2) { selectResponse = null; }
        var selected = refineCallOf(selectResponse);

        if (selected.ok === false) {
          // 只有「模型不可用」这一类才换；别的错误（如会话不存在）照常硬失败。
          var selCode = String((selected && selected.code) || '');
          var selErrCode = String((selected && selected.error && selected.error.code) || '');
          var isModelUnavailable = selCode === 'session/model-unavailable' || selErrCode === 'session/model-unavailable';
          if (!isModelUnavailable) return selected;

          var srcDesc = '源会话模型 ' + model.provider + '/' + model.model + '（来源 ' + model.source + '）宿主已不可用';
          var picked = await refinePickAvailableModel(ctx, sessionSvc, model.provider === '' ? [] : [model.provider]);
          if (picked.ok !== true) {
            return refineFail('REFINE_NO_USABLE_MODEL',
              srcDesc + '，且自动挑选备用模型失败：' + String(picked.message || '没有可用的 provider'),
              { triedProvider: model.provider, triedModel: model.model });
          }
          var retryRequest = { sessionId: refineSessionId, provider: picked.provider, model: picked.model };
          if (typeof picked.reasoningEffort === 'string' && picked.reasoningEffort !== '') retryRequest.reasoningEffort = picked.reasoningEffort;
          var retryResponse = null;
          try { retryResponse = await sessionSvc.selectModel(retryRequest); } catch (error3) { retryResponse = null; }
          var retried = refineCallOf(retryResponse);
          if (retried.ok === false) {
            return refineFail('REFINE_NO_USABLE_MODEL',
              srcDesc + '，改用 ' + picked.provider + '/' + picked.model + ' 也被拒：' + String((retried && retried.message) || '未知原因'),
              { triedProvider: model.provider, triedModel: model.model });
          }
          warnings.push(srcDesc + '，本次精炼改用 ' + picked.provider + '/' + picked.model + '（自动挑选）');
          model = { provider: picked.provider, model: picked.model, source: 'auto-fallback' };
          if (typeof picked.reasoningEffort === 'string' && picked.reasoningEffort !== '') model.reasoningEffort = picked.reasoningEffort;
          report('refine', { detail: '模型已切换为 ' + picked.provider + '/' + picked.model });
        }

        // ---- ⑧~⑩ 逐批：送素材 → 等 turn/end → 解析 → 原文回查 → 补 ref ----
        var perBatch = [];
        var batchesRun = 0;
        for (var b = 0; b < batches.length; b++) {
          if (refineIsAborted(signal)) { cancelled = true; return refineFail('HANDOFF_CANCELLED', '已取消（输入框内容保留）'); }
          var built = refineBuildBatchText(batches[b]);
          var prompt = buildRefinePrompt({
            batchText: built.text,
            batchIndex: b,
            batchCount: batches.length,
            sourceTitle: mats.title,
          });
          var baseline = await refineCurrentCursor(ctx, refineSessionId);
          if (baseline.ok === false) return baseline;
          var requestId = refineNewId();
          report('refine', {
            detail: '第 ' + (b + 1) + '/' + batches.length + ' 批已发送（' + built.text.length + ' 字）',
            batchIndex: b,
            batchCount: batches.length,
          });
          var promptResponse = null;
          try {
            promptResponse = await sessionSvc.prompt({
              requestId: requestId,
              sessionId: refineSessionId,
              mode: 'queue',
              content: [{ type: 'text', text: prompt.text }],
            });
          } catch (error3) { promptResponse = null; }
          var accepted = refineCallOf(promptResponse);
          if (accepted.ok === false) return accepted;
          refinePromptSent = true;
          // accepted:true 只代表入队（实测 三）——真正的成败看下面等到的 turn/end。
          var finished = await refineWaitForTurn(ctx, refineSessionId, baseline.cursor, token);
          if (finished.ok === false) {
            if (finished.code === 'HANDOFF_CANCELLED') cancelled = true;
            return finished;
          }
          // ★ turn 结束原因不是 completed ⇒ 【硬失败】，不能当「模型没产出正文」混过去。
          //   2026-11-08 实测：本机账号被 429 限流时，宿主会连试 6 次 llm/retry 全失败，
          //   最后 turn/end 的 data.reason = { kind:'error', error:{ message:'429: ...' } }，
          //   assistant/message 一条都没有。原实现只 push 一条 warning 就往下走，
          //   于是报成 REFINE_EMPTY_REPLY（「模型没有产出任何正文」），把「账号限流」
          //   误诊成「模型不肯说话」，使用者按这个提示去排查会走错方向。
          if (finished.reasonKind !== '' && finished.reasonKind !== 'completed') {
            if (finished.reasonKind === 'aborted') {
              return refineFail('HANDOFF_CANCELLED', '第 ' + (b + 1) + ' 批被中止（输入框内容保留）', { batchIndex: b });
            }
            var endReason = finished.reasonText !== '' ? finished.reasonText : ('turn 结束原因：' + finished.reasonKind);
            if (finished.replyText.trim() === '') {
              return refineFail('REFINE_MODEL_FAILED',
                '第 ' + (b + 1) + ' 批模型调用失败，没有产出任何内容：' + endReason,
                { batchIndex: b, reasonKind: finished.reasonKind });
            }
            warnings.push('第 ' + (b + 1) + ' 批的 turn 结束原因不是 completed，而是 ' + finished.reasonKind + '（' + endReason + '）');
          }
          if (finished.replyText.trim() === '') {
            return refineFail('REFINE_EMPTY_REPLY', '第 ' + (b + 1) + ' 批等到了 turn/end，但模型没有产出任何正文');
          }
          var parsed = null;
          try { parsed = parseRefineOutput(finished.replyText); } catch (error4) { return refineFailFromError(error4, 'REFINE_PARSE_FAILED'); }
          // 回查用**本批未打码原文**（T4 约定 ②）。
          var verified = verifyStatements(parsed.entries, built.text);
          if (verified.invalid.length > 0) {
            return refineFail('REFINE_STATEMENT_NOT_FOUND',
              '第 ' + (b + 1) + ' 批有 ' + verified.invalid.length + ' 条 statement 在原文里找不到（AI 改了字），整包不发',
              { batchIndex: b, statements: verified.invalid.slice(0, 5).map(function (x) { return String(x.statement).slice(0, 120); }) });
          }
          var attached = refineAttachSourceRefs(verified.valid, built.spans, built.text);
          if (attached.ok === false) return attached;
          perBatch.push({
            batchIndex: b,
            entries: attached.items,
            learnings: parsed.learnings,
            pointers: parsed.pointers,
            nextSteps: parsed.nextSteps,
          });
          batchesRun += 1;
          report('refine', {
            detail: '第 ' + (b + 1) + '/' + batches.length + ' 批完成：' + attached.items.length + ' 条',
            batchIndex: b,
            batchCount: batches.length,
          });
        }

        // ---- ⑩ 跨批合并（只拼接去重，绝不二次总结） ----
        var merged = mergeBatches(perBatch);
        if (merged.duplicates.length > 0) warnings.push('跨批重复条目 ' + merged.duplicates.length + ' 条已合并');
        report('verify', { detail: '共 ' + merged.entries.length + ' 条，全部能在原文里逐字搜到' });
        return {
          ok: true,
          entries: merged.entries,
          learnings: merged.learnings,
          pointers: merged.pointers,
          nextSteps: merged.nextSteps,
          warnings: warnings,
          ai: {
            used: true,
            sessionId: refineSessionId,
            preset: REFINE_PRESET_ID,
            provider: model.provider,
            model: model.model,
            modelSource: model.source,
            contextWindow: ctxWindow.contextWindow,
            contextWindowSource: ctxWindow.source,
            charsPerBatch: usable,
            batchCount: batches.length,
            batchesRun: batchesRun,
            elapsedMs: Date.now() - startedAt,
          },
        };
      } catch (error5) {
        return refineFailFromError(error5, 'REFINE_UNEXPECTED');
      } finally {
        // ★ 先放锁，再清理（2026-11-08 实测 bug 修复）
        //   原实现把 refineInflight.delete 放在 finally 最后，前面还有两个 await：
        //     refineCancelSession（最长 40 次 x 300ms = 12 秒）+ refineArchiveSession。
        //   这两步一慢，锁就一直被捂着 —— 使用者此时点同一会话会看到
        //   「这个会话正在精炼中，请等它结束（防连点 P7）」，可流程其实早就 failed 了。
        //   实测：progress.stage==='failed'、临时会话仍在 running、inflight 里锁 46 秒未释放。
        //   ⇒ 锁只负责「同一会话别并发精炼」，业务逻辑一结束就该放，不该被收尾拖住。
        refineInflight.delete(sourceSessionId);
        // ---- ⑬ 收尾：取消则先 cancel 再归档；正常结束直接归档（P8/P14） ----
        if (refineSessionId !== '') {
          try {
            if (cancelled) await refineCancelSession(ctx, refineSessionId);
          } catch (error6) { /* 取消失败不阻塞归档 */ }
          var archived = await refineArchiveSession(ctx, refineSessionId);
          if (archived === null) warnings.push('临时会话归档结果没读到（不影响条目，但请在会话列表里确认一下）');
          else if (archived === false) warnings.push('归档返回的集合里没有这个临时会话，可能没归档成功');
          // ★ 2026-11-09：临时会话建出来了、却一条 prompt 都没发出去 ⇒ 这次精炼是空转，
          //   不能静默当成功，必须让人看见「没发出去」而不是「跑了但没结果」。
          if (!refinePromptSent) warnings.push('这次精炼没有真正发出任何提示词（临时会话 ' + refineSessionId + ' 是空壳，已归档）：会话列表里可能多出一个空会话，可忽略');
        }
        refineInflight.delete(sourceSessionId);
      }
    }
    exports.refineViaTempSession = refineViaTempSession;
    exports.__refine = {
      REFINE_PRESET_ID: REFINE_PRESET_ID,
      REFINE_WORKSPACE_PATH: resolveRefineWorkspacePath,
      setRefineWorkspacePath: setRefineWorkspacePath,
      REFINE_POLL_MS: REFINE_POLL_MS,
      REFINE_WARN_MS: REFINE_WARN_MS,
      REFINE_ALERT_MS: REFINE_ALERT_MS,
      REFINE_SOURCE_BLACKLIST: REFINE_SOURCE_BLACKLIST,
      refineInflight: refineInflight,
      refineNormalizeMaterials: refineNormalizeMaterials,
      refineSplitBatches: refineSplitBatches,
      refineBuildBatchText: refineBuildBatchText,
      refineAttachSourceRefs: refineAttachSourceRefs,
      refineResolveModel: refineResolveModel,
      refinePickAvailableModel: refinePickAvailableModel,
      refineResolveContextWindow: refineResolveContextWindow,
      refineWaitForTurn: refineWaitForTurn,
      refineEnsureWorkspace: refineEnsureWorkspace,
      refineCheckPreset: refineCheckPreset,
      refineCancelSession: refineCancelSession,
      refineArchiveSession: refineArchiveSession,
      refineCallOf: refineCallOf,
    };
    // ==================== T12 / T13：点击 → 真生成交接包 ====================
    //
    // T13：会话读取主路径改走宿主 Client 半自带的 remote.session.events（① 路径），
    // 不再依赖本插件 Host 半的 Typert SRC 服务。静态 bundle 的 Host 半 apply() 从未执行，
    // 所以 remote.handoffAi.prepare / generate 只作为可选增强（有则用，无则纯规则兜底）。
    // 四阶段进度（S8 状态机）：read → dedupe → refine → verify；
    // 失败：progress 打 failed + setHandoverProgress 保留，绝不 setPendingHandover（不发半成品）；
    // 取消：cancelHandoverProgress 的 AbortSignal 传进 generate，Host 侧透传给 llm.stream。

    /**
     * 生成完整交接包 markdown。成功返回 { ok:true, markdown, title, stats }，
     * 失败返回 { ok:false, code, message }（不抛，调用方标红）。
     */
    async function buildHandoverPack(ctx, sessionId, userRequest, signal, options) {
      const packStartedAt = Date.now();   // 进度条「已用时」的起点
      const P = { set: setHandoverProgress, clear: clearHandoverProgress };
      const opt = options && typeof options === 'object' ? options : {};
      const setStage = (stage, extra) => {
        const state = Object.assign({ stage: stage }, extra || {});
        if (signal) state.cancel = signal;
        // ★ 统一带上开始时间：进度条靠它每秒算「已用时」（调用方未给时用本函数入口时刻）
        if (!Number.isFinite(state.startedAt)) state.startedAt = packStartedAt;
        P.set(sessionId, state);
        // ★ 可选转发：调用方（armInjector）希望进度显示在【另一个会话】上时用这个钩子。
        //   本函数自己的进度始终写自己的 sessionId（= 源会话），转发由调用方决定。
        if (typeof opt.onStage === 'function') {
          // ★ 第三次参数带上 startedAt（2026-11-09 修「已用时消失」）：
          //   调用方 onStage 只写 {stage, detail} 会把 startedAt 覆盖掉，
          //   进度条拿不到起点就不显示「已用时」（上一版就栽在这）。
          try { opt.onStage(stage, extra && extra.detail !== undefined ? extra.detail : '', state.startedAt); } catch (e) { /* 转发失败不影响主流程 */ }
        }
      };
      try {
        // ---- 阶段 1：读取旧会话（T13 主路径：Client 半 remote.session.events） ----
        setStage('read', { detail: '' });
        let prepared = await readSessionEventsViaRemote(ctx, sessionId, { signal: signal });
        let legacyPrepared = false;
        if (prepared && prepared.ok === false) {
          // 兼容回落：旧 Host 端点在别处可用时仍可走（静态 bundle 实测不可用，不阻塞主路径）。
          const legacy = await clientPrepare(ctx, sessionId);
          if (legacy && legacy.ok !== false) {
            legacyPrepared = true;
            prepared = Object.assign({}, legacy, prepared, { ok: true });
            const cached = sessionEventsCache.get(String(sessionId));
            if (!Array.isArray(prepared.events)) prepared.events = cached ? cached.events : [];
          } else {
            return prepared;
          }
        }
        const events = Array.isArray(prepared.events) ? prepared.events : [];
        setStage('read', { detail: (prepared.eventCount || events.length) + ' 条事件' + (prepared.badLines > 0 ? '（跳过 ' + prepared.badLines + ' 坏行）' : '') });
        if (signal && signal.aborted) return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消' };

        // ---- 阶段 2：剥壳去重（已在 readSessionEventsViaRemote 反选 INFRA_KINDS） ----
        setStage('dedupe', { detail: '' });
        await Promise.resolve();
        setStage('dedupe', { detail: (prepared.rawChars || 0) + ' 字 · ' + (prepared.batchCount || 1) + ' 批' });

        // ---- 阶段 3：AI 精修。走 refineViaTempSession（临时会话挑句子）；关闭/不可用/回退走纯规则版 ----
        // 评审 P11：只替换本阶段（含完成汇总）；read / dedupe / verify 与 clientPackFromEvents（规则版渲染）
        // 一律复用不动；runHandover / armInjector / renderer.js / entry-rules.js 均未触碰。
        // 下列 helper 全部是本函数内的局部闭包，物理上只落在 refine 这一段里。
        const settings = resolveModelSettings();

        // ① 能力门禁：宿主 remote.session 必须同时具备 create/prompt/state 才算有精炼链路。
        //    缺方法 = 老版本宿主 / 隔离测试桩，等价于旧代码的「Host 半未挂载」→ 静默降级纯规则，不报错；
        //    方法齐、运行时失败（读不到模型 / preset 缺失 / 限额）= 真失败，绝不静默降级（P9 / 方案第六节）。
        const refineSvcForGate = refineRemoteService(ctx, 'session');
        const refineCapable = !!refineSvcForGate
          && typeof refineSvcForGate.create === 'function'
          && typeof refineSvcForGate.prompt === 'function'
          && typeof refineSvcForGate.state === 'function';

        // ② 纯规则版是唯一回退出口：原样复用既有 clientPackFromEvents，一个字不改。
        const makeRulePack = () => {
          const fallbackEvents = events.length > 0 ? events : (function () {
            const synthetic = [];
            const titleText = String(prepared.title || '').trim();
            if (titleText) synthetic.push({ type: 'session/title', seq: 0, time: 0, data: { title: titleText } });
            synthetic.push({ type: 'user/message', seq: 1, time: 0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '（旧通道未提供原始事件，仅保留会话摘要）' }] } });
            return synthetic;
          })();
          return clientPackFromEvents(fallbackEvents, userRequest, prepared.title);
        };

        // ③ 素材：反选 INFRA_KINDS + plugin:* 前缀、剥 data.stream，逐段带 seq（P16）。
        //    refineViaTempSession 只认 { seq, text, type } 段落；纯文本补不出 source.ref 会被拒。
        const refineCollectMaterials = (evts) => {
          const out = [];
          const pushSeg = (seq, type, text) => {
            if (typeof text !== 'string' || text.trim() === '') return;
            out.push({ seq: seq, type: type, text: text.trim() });
          };
          for (let ei = 0; ei < evts.length; ei++) {
            const ev = evts[ei];
            if (!ev || typeof ev !== 'object') continue;
            const dd = ev.data && typeof ev.data === 'object' ? ev.data : {};
            if (dd.stream !== undefined) continue; // 流式增量不是完整原句
            const sq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : ei;
            if (ev.type === 'user/message') {
              const kind = dd.source && typeof dd.source.kind === 'string' ? dd.source.kind : 'user';
              if (SESSION_INFRA_KINDS.has(kind) || kind.indexOf('plugin:') === 0) continue;
              pushSeg(sq, kind === 'user' ? 'user' : kind, clientTextOf(dd.content));
            } else if (ev.type === 'assistant/message' && dd.message) {
              pushSeg(sq, 'assistant', clientTextOf(dd.message.content));
            } else if (ev.type === 'goal/change' && dd.goal && typeof dd.goal.objective === 'string') {
              pushSeg(sq, 'goal', dd.goal.objective);
            } else if (ev.type === 'todo/write' && Array.isArray(dd.todos)) {
              for (const tdi of dd.todos) if (tdi && typeof tdi.content === 'string') pushSeg(sq, 'todo', tdi.content);
            } else if (ev.type === 'deliverables/presented' && Array.isArray(dd.files)) {
              for (const fi of dd.files) if (fi && typeof fi.path === 'string') pushSeg(sq, 'deliverable', fi.path + (fi.description ? ' — ' + String(fi.description) : ''));
            } else if (ev.type === 'tool/result' && dd.message) {
              const mmsg = dd.message;
              const mtxt = clientTextOf(mmsg.content);
              if (mtxt) pushSeg(sq, mmsg.isError === true ? 'tool-error' : 'tool-result', (mmsg.isError === true ? '（工具调用失败）' : '') + mtxt);
            }
          }
          return out;
        };

        // ④ P15 覆盖基线 —— 只认【对 AI 的行为要求】，不认技术陈述
        //
        // 【两次实测后的结论，这是第三次改，前两次都错在同一个地方】
        //   第 1 版：只要句子含「必须/不许/禁止…」就算基线。
        //     实测某会话样本：基线 160 条，其中绝大多数是【技术陈述】而非对 AI 的要求，
        //     例如「3230-3233 label 必须是函数」「stream 无 @Remote ⇒ 只能 Host 半调」
        //     「④ 必须自己兜底：会话读取/Client 取模型/llm 调用通道」。
        //     这些是使用者转述的调研结论/代码笔记，AI 不该把它们当行为约束挑出来，
        //     而旧实现却要求 AI 一条不漏 ⇒ 107 条正确结果被判覆盖率不足、整包丢弃。
        //   第 2 版（C）：滤掉碎片、要求完整句 —— 基线降到 50 条，但留下的仍是技术陈述，
        //     覆盖率反而跌到 8%，因为 AI 更不会挑那些句子。
        //   ⇒ 根子不在阈值、也不在句子完整度，而在【基线定义错了】：
        //     交接包 BINDING RECORD 要的是「对下一个 AI 的行为约束」，不是「这个项目里的技术事实」。
        //
        // 【本版判据：一条句子要成为基线，必须同时满足】
        //   ① 含强约束词（必须/不许/禁止/务必/不得…）；
        //   ② 且属于「对 AI 说话」的语气，三者其一即可：
        //      a) 含第二人称「你」（你不要、你要、你必须、你只能…）；
        //      b) 句首是祈使/禁止动词（不要/别/禁止/严禁/务必/记得/注意/千万/别忘/只能/必须…）；
        //      c) 含明确的「对 AI 的祈使」短语（记住、千万别、下次不许、以后不要…）。
        //   ③ 且不是技术陈述：含代码符号密集（: / ⇒ / => / :: / 反引号）或明显是文件名/行号引用的，判为技术陈述，排除。
        //
        // 【A：覆盖率阈值保留】达到 REFINE_COVERAGE_MIN 即采用；低于才回退。
        const REFINE_COVERAGE_MIN = 0.6;
        const refineCheckCoverage = (entries, evts) => {
          const strongWords = ['不许', '不准', '禁止', '严禁', '切勿', '绝对不', '千万别', '千万不', '一定不要', '绝不允许', '必须', '务必', '不得', '不可', '只能', '一律'];
          const imperativeHead = ['不要', '别', '禁止', '严禁', '务必', '记得', '注意', '千万', '别忘', '只能', '必须', '不得', '不准', '不许', '一律', '绝不', '切勿', '记住', '以后', '下次', '从现在', '你给我', '你不要', '不准你', '不许你', '别再'];
          const strip = (x) => String(x === undefined || x === null ? '' : x).replace(/\s+/g, '');
          // 是不是「对 AI 说话」的语气
          const talksToAgent = (s) => {
            if (s.indexOf('你') !== -1) return true;
            for (const h of imperativeHead) { if (s.indexOf(h) === 0) return true; }
            if (/记住|千万别|下次不许|以后不要|别再|不许再|不准再/.test(s)) return true;
            return false;
          };
          // 是不是技术陈述（代码符号密集 / 文件名行号引用）
          const isTechNote = (s) => {
            if (/[\u21d2]|=>|::|:\d{1,4}(-\d{1,4})?|\b\w+\.(js|mjs|cjs|json|md|yml|yaml|ts)\b/.test(s)) return true;
            // 含命令行/API 样式的标识符也算技术陈述（Test-Path / Get-ChildItem / readdirSync 这类）
            if (/(Test-Path|Get-ChildItem|readdirSync|openSync|File\.Exists|Invoke-|Select-String|res\.|req\.|ctx\.|await |function |const |=>)/.test(s)) return true;
            const sym = (s.match(/[\\\/{}()\[\]<>|\u0060~@#$%^&*+=_]/g) || []).length;
            if (sym / s.length > 0.08) return true;
            return false;
          };
          // 规整：剥列表/引用/编号前缀，剥 "label: 内容" 外壳
          const normalizeBaseline = (raw) => {
            let s = String(raw === undefined || raw === null ? '' : raw).trim();
            if (s === '') return '';
            s = s.replace(/^[\s>\-*+\u2022!]+/, '').replace(/^\[c\d+\]\s*/i, '').replace(/^\d+[.)\u3001]\s*/, '').trim();
            if (s === '') return '';
            if (s.length < 8) return '';
            if (!/[\u4e00-\u9fa5]/.test(s)) return '';
            return s;
          };
          const baseline = [];
          const seen = new Set();
          let skippedTech = 0;
          let skippedNotAgent = 0;
          for (const ev of evts) {
            if (!ev || ev.type !== 'user/message') continue;
            const dd = ev.data && typeof ev.data === 'object' ? ev.data : {};
            const kind = dd.source && typeof dd.source.kind === 'string' ? dd.source.kind : 'user';
            if (SESSION_INFRA_KINDS.has(kind) || kind.indexOf('plugin:') === 0) continue;
            const sentences = clientTextOf(dd.content).split(/[。！？\n；!?;]+/);
            for (const raw of sentences) {
              const cand = normalizeBaseline(raw);
              if (cand === '') continue;
              let hasStrong = false;
              for (const w of strongWords) { if (cand.indexOf(w) !== -1) { hasStrong = true; break; } }
              if (!hasStrong) continue;
              // ② 必须是在对 AI 说话
              if (!talksToAgent(cand)) { skippedNotAgent += 1; continue; }
              // ③ 排除技术陈述
              if (isTechNote(cand)) { skippedTech += 1; continue; }
              const key = strip(cand);
              if (key === '' || seen.has(key)) continue;
              seen.add(key);
              baseline.push(cand);
            }
          }
          const pool = (Array.isArray(entries) ? entries : []).map((x) => strip(x && x.statement));
          const missing = [];
          let hitCount = 0;
          for (const b of baseline) {
            const nb = strip(b);
            let hit = false;
            for (const p of pool) { if (p !== '' && (p.indexOf(nb) !== -1 || nb.indexOf(p) !== -1)) { hit = true; break; } }
            if (hit) hitCount += 1;
            else missing.push(b);
          }
          const total = baseline.length;
          const ratio = total === 0 ? 1 : hitCount / total;
          return { ok: ratio >= REFINE_COVERAGE_MIN, missing: missing, total: total, hit: hitCount, ratio: ratio,
            min: REFINE_COVERAGE_MIN, skippedTech: skippedTech, skippedNotAgent: skippedNotAgent };
        };

        // ⑤ 只把「模型输出/校验不可用」判为可回退；其余一律硬失败（方案第六节）。
        const refineShouldFallback = (code) => [
          'REFINE_STATEMENT_NOT_FOUND', 'REFINE_SOURCE_UNRESOLVED', 'REFINE_PARSE_FAILED',
          'REFINE_EMPTY_REPLY', 'REFINE_EMPTY_OUTPUT', 'REFINE_EMPTY_RESPONSE',
          'REFINE_BAD_JSON', 'REFINE_NOT_OBJECT', 'REFINE_BAD_ENTRIES', 'REFINE_BAD_ENTRY',
          'REFINE_BAD_KIND', 'REFINE_BAD_STATEMENT', 'REFINE_BAD_BLOCKING', 'REFINE_BAD_STATUS',
          'REFINE_BAD_LIST', 'REFINE_BAD_SOURCE', 'REFINE_BAD_MATERIALS', 'REFINE_NO_MATERIALS',
        ].indexOf(String(code || '')) !== -1;

        // ⑥ 渲染：运行时加载不了 src/renderer.js（t1 实测 require/import 全不可用），
        //    故以纯规则版 markdown 为骨架，只替换 BINDING RECORD 段（AI 逐字条目）并叠加 AI 叙述；
        //    TASK / STATE OF PLAY / 六节固定顺序 / 用户要求段全部复用规则版口径，不动。
        const refineRenderBinding = (entries) => {
          const subs = ['goal', 'prohibition', 'constraint', 'decision', 'rejected_option', 'tool_schema', 'permission'];
          const L = ['## BINDING RECORD（逐字；以下每一条都是对你行为的约束，不是背景信息）', ''];
          const list = Array.isArray(entries) ? entries : [];
          for (const kind of subs) {
            L.push('### ' + kind);
            const group = list.filter((x) => x && x.kind === kind);
            if (group.length === 0) { L.push('（无）'); L.push(''); continue; }
            for (const e of group) {
              const mark = e.blocking === true ? '!' : '-';
              const id = typeof e.id === 'string' ? e.id : '';
              const parts = String(e.statement === undefined || e.statement === null ? '' : e.statement).replace(/\r\n/g, '\n').split('\n');
              L.push(mark + ' [' + id + '] ' + parts[0]);
              for (let pi = 1; pi < parts.length; pi++) L.push(parts[pi].length === 0 ? '' : '    ' + parts[pi]);
              const ref = e.source && typeof e.source.ref === 'string' ? e.source.ref : '';
              if (ref !== '') L.push('    source: ' + ref);
              const rat = typeof e.rationale === 'string' ? e.rationale.trim().replace(/\s*\n\s*/g, ' ') : '';
              // 结构契约：每条都保留 rationale；模型没给就明确写「（无）」，绝不静默省略。
              L.push('    rationale: ' + (rat !== '' ? rat : '（无）'));
            }
            L.push('');
          }
          while (L.length > 0 && L[L.length - 1] === '') L.pop();
          return L.join('\n');
        };
        const refineBullets = (values, tag, numbered) => {
          const out = [];
          const arr = Array.isArray(values) ? values : [];
          for (let vi = 0; vi < arr.length; vi++) {
            const x = arr[vi];
            let text = '';
            if (typeof x === 'string') text = x;
            else if (x && typeof x === 'object' && typeof x.text === 'string') text = x.text;
            if (text.trim() === '') continue;
            out.push((numbered ? (vi + 1) + '. ' : '- ') + '[' + tag + '] ' + text.trim().replace(/\s*\n\s*/g, ' '));
          }
          return out;
        };
        const injectAfterHeading = (md, heading, lines) => {
          if (!Array.isArray(lines) || lines.length === 0) return md;
          const at = md.indexOf(heading);
          if (at < 0) return md;
          const lineEnd = md.indexOf('\n', at);
          if (lineEnd < 0) return md;
          // 规则版空小节写「（无）」；现在有 AI 内容了，去掉紧跟的这个占位（空小节仍保留「（无）」）。
          let rest = md.slice(lineEnd + 1);
          const nl = rest.indexOf('\n');
          const firstLine = nl < 0 ? rest : rest.slice(0, nl);
          if (firstLine.trim() === '（无）') rest = nl < 0 ? '' : rest.slice(nl + 1);
          return md.slice(0, lineEnd + 1) + lines.join('\n') + '\n' + rest;
        };
        const refineRenderPack = (refined, rulePack) => {
          let md = String(rulePack.markdown || '');
          md = md.replace(
            '> 本包由 Client 半经宿主 remote.session.events 读取原始事件后生成（AI 精修未启用）。',
            '> 本包由 AI 精修挑句（临时会话）+ 宿主 remote.session.events 客观事实拼接生成。'
          );
          const H2B = '## BINDING RECORD（逐字；以下每一条都是对你行为的约束，不是背景信息）';
          const H2S = '## STATE OF PLAY（客观事实，非推断）';
          const bi = md.indexOf(H2B);
          const si = md.indexOf(H2S);
          if (bi >= 0 && si > bi) md = md.slice(0, bi) + refineRenderBinding(refined.entries) + '\n\n' + md.slice(si);
          md = injectAfterHeading(md, '## LEARNINGS & LANDMINES', refineBullets(refined.learnings, 'AI'));
          md = injectAfterHeading(md, '## POINTERS', refineBullets(refined.pointers, 'AI'));
          md = injectAfterHeading(md, '## NEXT STEPS（以下只是建议，你可以改）', refineBullets(refined.nextSteps, 'AI', true));
          const opens = (Array.isArray(refined.entries) ? refined.entries : []).filter((x) => x && x.kind === 'open_issue').map((x) => x.statement);
          md = injectAfterHeading(md, '## OPEN QUESTIONS（未决；不要当成已定）', refineBullets(opens, '未决'));
          const rai = refined.ai || {};
          return {
            ok: true,
            markdown: md,
            title: rulePack.title,
            warnings: Array.isArray(rulePack.warnings) ? rulePack.warnings.slice() : [],
            stats: Object.assign({}, rulePack.stats, { aiUsed: true, refineEntries: (Array.isArray(refined.entries) ? refined.entries.length : 0) }),
            ai: { used: true, batchCount: rai.batchCount || 0, batchesRun: rai.batchesRun || 0, elapsedMs: rai.elapsedMs || 0 },
          };
        };

        let result = null;
        let refineWarnings = [];
        const fallbackNotices = [];
        const useRefine = refineCapable;
        if (!useRefine) {
          // 能力缺失：直接纯规则版，不碰模型（沿用旧 detail 文案）。
          // captain 硬要求：降级必须在 warnings 里留一句可读原因，别让使用者以为 AI 真的跑了。
          refineWarnings.push('宿主未提供完整精炼链路（remote.session 缺 create/prompt/state），本次使用纯规则版（未调用模型）');
          setStage('refine', { detail: 'AI 精修不可用，改用纯规则' });
          result = makeRulePack();
        } else {
          const materials = refineCollectMaterials(events);
          /* ---- 模型优先级（2026-11-14 改）----
           * ① 弹窗里直接选的（opt.modelHint）—— 最高优先，使用者当场定的
           * ② 设置页里锁定的（settings.mode === 'provider'）
           * ③ 都没有就 undefined，交给 refineResolveModel 走「宿主默认 / 自动回退」
           * 之前这里只有 ②，导致弹窗选模型无效（使用者提出的正是这个问题）。
           */
          const modelHint = (opt && opt.modelHint && opt.modelHint.provider && opt.modelHint.model)
            ? { provider: opt.modelHint.provider, model: opt.modelHint.model }
            : (settings.mode === 'provider' && settings.provider && settings.model
              ? { provider: settings.provider, model: settings.model } : undefined);
          const refineStartedAt = Date.now();
          setStage('refine', { detail: '准备素材 ' + materials.length + ' 段' });

          // ★ 每次都问（v0.3.2，按使用者要求恢复旧行为）：点「交接对话」先弹
          //   「AI 精修 / 规则版」的选择条，选择权当场交还。大会话（>40 万字）
          //   的文案里带字数与耗时预估，小会话就是一句普通的选择问。
          //   选择结果存在 progress 状态里，由 HandoffProgress 的按钮回写（ask.answer）。
          const materialsChars = materials.reduce((sum, seg) => sum + (typeof seg.text === 'string' ? seg.text.length : 0), 0);
          const waited = await refineAskBigSession(ctx, sessionId, materialsChars, signal);
          if (waited === 'rule') {
            refineWarnings.push('按你的选择走纯规则版（未调用模型）');
            setStage('refine', { detail: '按你的选择走纯规则版' });
            result = makeRulePack();
          } else if (waited === 'cancel') {
            return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消（输入框内容保留）' };
          } else {
            setStage('refine', { detail: 'AI 精炼中' });
          }
          // 若上面选了规则版，result 已经被赋值，跳过精炼。
          if (result === null) {
          const refined = await refineViaTempSession(ctx, {
            sourceSessionId: String(sessionId),
            materials: { segments: materials, title: String(prepared.title || '') },
            signal: signal,
            modelHint: modelHint,
            onProgress: (state) => {
              // 沿用 setStage('refine', {detail})：把「第 x/y 批」「已用时」显示出来。
              let detail = state && typeof state.detail === 'string' ? state.detail : '';
              if (state && Number.isFinite(state.batchCount) && state.batchCount > 0) {
                const x = Number.isFinite(state.batchIndex) ? state.batchIndex + 1 : state.batchCount;
                detail += ' · 第 ' + x + '/' + state.batchCount + ' 批';
              }
              // ★ 已用时不再拼进 detail（2026-11-09 修「一直显示 0s」）：
              //   原来在这里把 elapse 拼成字符串，而本回调只在【状态变化】时触发 ——
              //   模型生成期间没有任何事件，那一秒的数字就永远冻在 0s（实测：跑 2 分钟仍显示 0s）。
              //   改成把 startedAt 一起交给进度状态，由组件用 1 秒定时器自己算显示值。
              if (state && state.level === 'warn' && state.message) detail += ' · ⚠ ' + state.message;
              setStage('refine', { detail: detail, startedAt: refineStartedAt });
            },
          });
          if (refined && refined.ok === false) {
            if (refined.code === 'HANDOFF_CANCELLED') {
              // 取消：按取消处理，输入框内容保留（refine 内部已 cancel + 归档）。
              return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消（输入框内容保留）' };
            }
            if (refineShouldFallback(refined.code)) {
              // 校验不过 / 模型输出不可用 → 回退纯规则版 + 黄字警告，不报错。
              const notice = 'AI 精修未采用（' + refined.code + '）：' + String(refined.message || '') + '，已回退纯规则版';
              refineWarnings.push(notice);
              fallbackNotices.push(notice);
              setStage('refine', { detail: '⚠ AI 精修结果不可用，回退纯规则版' });
              result = makeRulePack();
            } else {
              // 硬失败（preset / 模型 / 限额 / 凭据 / 宿主错误）：返回 ok:false，不发半成品，
              // 调用方 onSelect 据此标红且不调 runHandover，绝不 setPendingHandover。
              return { ok: false, code: String(refined.code), message: String(refined.message || 'AI 精修失败') };
            }
          } else if (!refined || refined.ok !== true) {
            return { ok: false, code: 'REFINE_BAD_RESULT', message: 'AI 精修返回了无法识别的结果' };
          } else {
            const coverage = refineCheckCoverage(refined.entries, events);
            const covPct = Math.round(coverage.ratio * 100);
            if (!coverage.ok) {
              // A（放宽后）：覆盖率低于阈值才回退；把比例报出来，方便判断是 AI 差还是基线脏。
              const notice = 'AI 精修覆盖率 ' + covPct + '%（' + coverage.hit + '/' + coverage.total + ' 条基线，阈值 '
                + Math.round(coverage.min * 100) + '%）：' + coverage.missing.slice(0, 3).join('；') + '，已回退纯规则版';
              refineWarnings.push(notice);
              fallbackNotices.push(notice);
              setStage('refine', { detail: '⚠ AI 精修覆盖率 ' + covPct + '% 低于阈值，回退纯规则版' });
              result = makeRulePack();
            } else if (coverage.total > 0 && coverage.missing.length > 0) {
              // 达到阈值但有少量缺口：采用 AI 结果，同时把缺口写进 warnings（不静默丢弃）。
              const notice = 'AI 精修覆盖率 ' + covPct + '%（' + coverage.hit + '/' + coverage.total
                + ' 条基线），已采用；未覆盖的有 ' + coverage.missing.length + ' 条：' + coverage.missing.slice(0, 3).join('；');
              refineWarnings.push(notice);
              result = refineRenderPack(refined, makeRulePack());
              if (Array.isArray(refined.warnings)) refineWarnings = refineWarnings.concat(refined.warnings);
            } else if (!Array.isArray(refined.entries) || refined.entries.length === 0) {
              const notice = 'AI 精修没有挑出任何条目，已回退纯规则版';
              refineWarnings.push(notice);
              fallbackNotices.push(notice);
              setStage('refine', { detail: '⚠ AI 精修没有条目，回退纯规则版' });
              result = makeRulePack();
            } else {
              result = refineRenderPack(refined, makeRulePack());
              if (Array.isArray(refined.warnings)) refineWarnings = refineWarnings.concat(refined.warnings);
            }
          }
          }
        }
        if (signal && signal.aborted) return { ok: false, code: 'HANDOFF_CANCELLED', message: '已取消' };

        // 黄字警告：回退类经既有 toast 提示条显示（不碰 UI 组件/CSS）；全部挂到 result.warnings 供验收可见。
        result.warnings = (Array.isArray(result.warnings) ? result.warnings : []).concat(refineWarnings);
        if (fallbackNotices.length > 0) {
          try { toast('⚠ ' + fallbackNotices.join('；')); } catch (e) { /* 提示失败不影响主流程 */ }
        }

        // ---- 完成：批次/耗时汇总补报一次（沿用 setStage('refine', ...) 的 detail 文案）----
        const ai = result.ai || {};
        if (ai.used === true) {
          const secs = Math.floor((Number(ai.elapsedMs) || 0) / 1000);
          setStage('refine', { detail: '第 ' + (ai.batchesRun || 0) + '/' + (ai.batchCount || 0) + ' 批 · 已用时 ' + secs + 's' });
        } else {
          setStage('refine', { detail: '纯规则版（未调用模型）' });
        }
        setStage('verify', { detail: '' });
        await Promise.resolve();
        return { ok: true, markdown: result.markdown, title: result.title, stats: result.stats, warnings: result.warnings };
      } catch (error) {
        return { ok: false, code: 'HANDOFF_UNEXPECTED', message: String(error && error.message ? error.message : error) };
      }
    }

    /** Client 侧薄壳（src/ai-channel-client 的同款调用，本文件直接走 remote 服务）。 */
    function remoteOf(ctx) {
      try {
        if (!ctx || typeof ctx.get !== 'function') return null;
        const service = ctx.get('remote.handoffAi');
        return service === undefined ? null : service;
      } catch {
        return null;
      }
    }
    async function clientPrepare(ctx, sessionId) {
      const service = remoteOf(ctx);
      if (service === null || typeof service.prepare !== 'function') {
        return { ok: false, code: 'AI_NO_HOST_SERVICE', message: '会话读取通道不可用（宿主 remote.handoffAi 未就位）' };
      }
      try {
        return await service.prepare(String(sessionId));
      } catch (error) {
        return { ok: false, code: 'HANDOFF_PREPARE_FAILED', message: String(error && error.message ? error.message : error) };
      }
    }
    async function clientGenerate(ctx, args, options) {
      const service = remoteOf(ctx);
      if (service === null || typeof service.generate !== 'function') {
        return { ok: false, code: 'AI_NO_HOST_SERVICE', message: '交接包生成通道不可用（宿主 remote.handoffAi 未就位）' };
      }
      const callArgs = [args];
      if (options && options.signal !== undefined) callArgs.push(options.signal);
      try {
        return await service.generate.apply(service, callArgs);
      } catch (error) {
        return { ok: false, code: 'HANDOFF_GENERATE_FAILED', message: String(error && error.message ? error.message : error) };
      }
    }

    /** 工作区快照的落点（菜单项在点击时读；effect 负责保持新鲜）。 */
    const WorkspaceLookup = {
      items: [],
      set(items) {
        this.items = Array.isArray(items) ? items : [];
      },
      workspaceOfSession(sessionId) {
        return this.findIn(this.items, sessionId);
      },
      findIn(items, sessionId) {
        for (const workspace of items) {
          if (!workspace || !Array.isArray(workspace.sessionIds)) continue;
          if (workspace.sessionIds.indexOf(sessionId) !== -1) return workspace.workspaceId;
        }
        return undefined;
      },
    };

    // ==================== 组件 ====================

    /** 宿主菜单行的观感：只引用 --dsw-alias-* token，不写死颜色。 */
    const ROW_STYLE = {
      display: 'block',
      width: '100%',
      textAlign: 'left',
      padding: '7px 12px',
      border: 'none',
      borderRadius: 6,
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary,inherit)',
      font: 'inherit',
      fontSize: 13,
      lineHeight: '20px',
      cursor: 'pointer',
    };

    /**
     * 会话「...」菜单里的「交接对话」行。
     * S7 阶段交接包由 S8 的精修流程生成；本行先接通链路（开新会话 + 空登记），
     * pack 生成管线接上后由 HandoverMenuPack 提供。
     */
    function HandoverRow(props) {
      const { sessionId, displayTitle, useMenuOpenState, useWorkspaces } = props;
      const [, setMenuOpen] = useMenuOpenState();
      const items = useWorkspaces((state) => state.items);
      const [busy] = React.useState(false);   // 点击不再异步建会话，busy 恒 false
      const t = (key) => t_safe(ctxRef.current, key);

      React.useEffect(() => {
        WorkspaceLookup.set(items);
      }, [items]);

      const onSelect = React.useCallback(() => {
        setMenuOpen(false);
        // ★★ 2026-11-09 最终流程：点「交接对话」【不建任何会话】，只登记草稿 + 弹常驻卡片。
        //   原因：宿主侧边栏源码（docs/_sidebar-src.js）实测四层过滤，没发过消息的新会话
        //   在「不是当前会话」时根本不渲染，切走就找不回来（详见 handoverDrafts 上方注释）。
        //   所以改成「先精炼、后建会话」：点这里只出卡片，等你写完追加提示词点「开始交接」。
        const wsId = WorkspaceLookup.workspaceOfSession(sessionId);
        setHandoverDraft(sessionId, {
          title: displayTitle ? String(displayTitle) : '',
          workspaceId: typeof wsId === 'string' ? wsId : '',
          text: '',
          status: 'draft',
          error: '',
          resultWorkspace: '',
          resultTitle: '',
        });
        toast('已准备好交接「' + (displayTitle || '这个对话') + '」：在下方卡片里写下你的要求，点「开始交接」');
      }, [setMenuOpen, sessionId, displayTitle]);

      return h('button', {
        type: 'button',
        role: 'menuitem',
        disabled: busy,
        onClick: onSelect,
        style: ROW_STYLE,
        onMouseEnter: (event) => {
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))';
        },
        onMouseLeave: (event) => {
          event.currentTarget.style.background = 'transparent';
        },
      }, busy ? t('handover.busy') : t('handover.label'));
    }


    // ==================== 设置页 ====================

    /** 一行「标题 + 说明 + 右侧控件」。 */
    function SettingsRow(props) {
      const { title, desc, control } = props;
      return h('div', { className: 'dsh-ho-settings-row' },
        h('div', { className: 'dsh-ho-settings-rowtext' },
          h('div', { className: 'dsh-ho-settings-rowtitle' }, title),
          desc ? h('div', { className: 'dsh-ho-settings-rowdesc' }, desc) : null,
        ),
        control ?? null,
      );
    }

    /** 滑杆式开关（role=switch；轨道走 --dsw-alias-* token，圆钮实心白）。 */
    function SettingsSwitch(props) {
      const { checked, onChange, ariaLabel } = props;
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': ariaLabel,
        className: 'dsh-ho-settings-slider',
        onClick: () => onChange(!checked),
      },
      h('span', { className: 'dsh-ho-settings-slider-knob', 'aria-hidden': true }));
    }

    /**
     * 设置页：两张分组卡片（AI 精修模型 / 交接对话）+ 精炼区目录。
     * 保存策略：即时保存（改开关 / 步进即写）。不提供「交接前缀模板」——
     * 交接包内容完全来自旧会话，没有可编辑的模板。
     */
    function SettingsSection(props) {
      const { t } = props;
      const [savedTick, setSavedTick] = React.useState(0);
      const [savedOk, setSavedOk] = React.useState(true);
      // 精炼区路径：留空 = 用源会话所在工作区；填了 = 用该目录（必须已存在）。
      const [refineWs, setRefineWs] = React.useState(() => resolveRefineWorkspacePath());
      // S8：模型选择（初始读专用键）。
      const initialModel = React.useMemo(() => resolveModelSettings(), []);
      const [modelMode, setModelMode] = React.useState(() => initialModel.mode);
      const [providerText, setProviderText] = React.useState(() => initialModel.provider);
      // 模型下拉：从 Host 拉真实 provider/model 清单（不再手打 provider 名）。
      const [modelList, setModelList] = React.useState(() => ({ loading: true, ok: false, providers: [], message: '' }));
      const [pickedModel, setPickedModel] = React.useState(() => initialModel.model || '');
      // 模型清单：直接用 DSH 自己的 remote.session.modelCatalog()（官方模型选择器用的就是它）
      // 不依赖 llm.listProviders，也不依赖 typert-protocol（插件目录解析不到那个包）。
      React.useEffect(() => {
        let alive = true;
        const ctx = ctxRef.current;
        (async () => {
          try {
            const remote = ctx && ctx.remote ? ctx.remote : undefined;
            const sessionSvc = remote && remote.session ? remote.session : undefined;
            // 同时尝试 ctx.get('remote') 这条路径作为兜底
            let sessionSvc2 = sessionSvc;
            if (!sessionSvc2 && ctx && typeof ctx.get === 'function') {
              try { const alt = ctx.get('remote'); if (alt && alt.session) { sessionSvc2 = alt.session; } } catch (e) {}
            }
            if (!sessionSvc2 || typeof sessionSvc2.modelCatalog !== 'function') {
              if (alive) setModelList({ loading: false, ok: false, providers: [], message: '宿主未提供模型目录（remote.session.modelCatalog 不可用），请在设置里手填 provider 与模型名。' });
              return;
            }
            const response = await sessionSvc2.modelCatalog();
            if (!alive) return;
            if (!response || response.ok !== true || !response.value) {
              const msg = response && response.error ? (response.error.code + ': ' + response.error.message) : '读取模型目录失败';
              setModelList({ loading: false, ok: false, providers: [], message: msg });
              return;
            }
            const groups = Array.isArray(response.value.groups) ? response.value.groups : [];
            const providers = groups.map((g) => {
              const pv = {
                id: String(g.id),
                label: String(g.label || g.name || g.id),
                models: (Array.isArray(g.models) ? g.models : []).map((m) => ({
                  id: String(m.id),
                  label: String(m.label || m.name || m.id),
                  badge: m.badge,
                  description: m.description,
                })),
              };
              // Host 侧补的官方判定（listConfigurableProviders.declared）与端点
              if (g.declared !== undefined) pv.declared = g.declared;
              if (g.baseURL !== undefined) pv.baseURL = g.baseURL;
              return pv;
            });
            setModelList({ loading: false, ok: true, providers: providers, message: '' });
          } catch (error) {
            if (alive) setModelList({ loading: false, ok: false, providers: [], message: String(error && error.message ? error.message : error) });
          }
        })();
        return () => { alive = false; };
      }, []);

      const commitModel = React.useCallback((patch) => {
        const ok = writeModelSettings(patch);
        setSavedOk(ok);
        setSavedTick((value) => value + 1);
      }, []);


      const card = (groupKey, ...children) => h('div', { className: 'dsh-ho-settings-card' },
        h('div', { className: 'dsh-ho-settings-group' }, t(groupKey)),
        ...children,
      );

      return h('div', { className: 'dsh-ho-settings' },
        h('div', { className: 'dsh-ho-settings-head' },
          h('div', { className: 'dsh-ho-settings-title' }, t('settings.title')),
          h('div', { className: 'dsh-ho-settings-desc' }, t('settings.desc')),
          savedTick > 0
            ? h('span', { className: 'dsh-ho-settings-saved', role: 'status' },
              t(savedOk ? 'settings.saved' : 'settings.savedFailed'))
            : null,
        ),



        // ---- 卡片三：AI 精修模型（S8）----
        card('settings.groupModel',
          h(SettingsRow, {
            title: t('settings.modelTitle'),
            desc: t('settings.modelDesc'),
          }),
          h('div', { className: 'dsh-ho-settings-actions' },
            // 两选一：当前会话模型 / 指定 provider。用宿主 radio 语义（role=ratio 自绘按钮组）。
            h('button', {
              type: 'button',
              className: 'dsh-ho-settings-btn',
              'data-selected': modelMode === 'session' ? 'true' : 'false',
              onClick: () => {
                setModelMode('session');
                commitModel({ mode: 'session' });
              },
            }, t('settings.modelSession') + (modelMode === 'session' ? ' ✓' : '')),
            h('select', {
              className: 'dsh-ho-settings-input',
              value: providerText,
              disabled: !modelList.ok,
              onChange: (event) => {
                const nextProvider = event.target.value;
                const found = modelList.providers.filter((x) => x.id === nextProvider)[0];
                const firstModel = found && found.models.length > 0 ? found.models[0].id : '';
                setProviderText(nextProvider);
                setPickedModel(firstModel);
                commitModel({ mode: 'provider', provider: nextProvider, model: firstModel });
              },
            },
              modelList.loading
                ? h('option', { value: '' }, '正在读取模型清单…')
                : (modelList.ok && modelList.providers.length > 0
                    ? [h('option', { key: '__none', value: '' }, '请选择 provider…')].concat(
                        modelList.providers.map((pv) => h('option', { key: pv.id, value: pv.id }, pv.label + ' (' + pv.id + ')')),
                      )
                    : [h('option', { key: '__fail', value: '' }, modelList.message || '没有可用的 provider')]),
            ),
            h('select', {
              className: 'dsh-ho-settings-input',
              value: pickedModel,
              disabled: !modelList.ok || providerText === '',
              onChange: (event) => {
                const nextModel = event.target.value;
                setPickedModel(nextModel);
                commitModel({ mode: 'provider', provider: providerText, model: nextModel });
              },
            },
              (function () {
                const found = modelList.providers.filter((x) => x.id === providerText)[0];
                if (!found) return [h('option', { key: '__x', value: '' }, '先选 provider')];
                if (found.models.length === 0) return [h('option', { key: '__e', value: '' }, '该 provider 没有模型')];
                return [h('option', { key: '__none', value: '' }, '请选择模型…')].concat(
                  found.models.map((m) => h('option', { key: m.id, value: m.id }, m.label + ' (' + m.id + ')')),
                );
              })(),
            ),
          ),
          // 隐私提示（常驻，不做条件判断）。
          // 原因：DSH 的 modelCatalog 只给 id / name / description，拿不到 baseURL 或端点，
          // 客户端无法可靠判断一个 provider 是不是第三方中转。与其误报（把官方判成中转）
          // 或漏报（把中转当成安全），不如恒定提示一句，把判断权交给使用者。
          // 选了「指定 provider」模式时才显示（「当前会话模型」跟随会话，无需提示）。
          modelMode === 'provider' && providerText.trim() !== ''
            ? h('div', { className: 'dsh-ho-settings-note' }, t('settings.modelPrivacyNote'))
            : null,

        ),

        // ---- 卡片四：交接对话（只读说明；交接包内容来自旧会话，无模板可编辑） ----
        card('settings.groupHandover',
          h(SettingsRow, {
            title: t('handover.label'),
            desc: '\u4ea4\u63a5\u5305\u5185\u5bb9\u5b8c\u5168\u6765\u81ea\u65e7\u4f1a\u8bdd\uff08\u7cbe\u4fee\u7ba1\u9053\u751f\u6210\uff09\uff0c\u6ca1\u6709\u53ef\u7f16\u8f91\u7684\u524d\u7f00\u6a21\u677f\uff1b\u53d1\u9001\u65f6\u4ee5\u300c\u7528\u6237\u8ffd\u52a0\u300d\u5355\u72ec\u4e00\u6bb5\u5e26\u4e0a\u4f60\u7684\u8981\u6c42\u3002',
          }),
        ),

        // 精炼区路径：填了就把临时会话建到那个目录；留空则落在源会话所在工作区。
        h(SettingsRow, {
          title: t('settings.refineWsTitle'),
          desc: t('settings.refineWsDesc'),
          control: h('input', {
            type: 'text',
            className: 'dsh-ho-settings-input',
            value: refineWs,
            placeholder: t('settings.refineWsPlaceholder'),
            onChange: (event) => {
              setRefineWs(event.target.value);
              const ok = setRefineWorkspacePath(event.target.value) !== undefined;
              setSavedOk(ok);
              setSavedTick((v) => v + 1);
            },
          }),
        }),
      );
    }

    const SETTINGS_STYLE = [
      '.dsh-ho-settings { display: flex; flex-direction: column; gap: 18px; padding: 20px 28px 32px; max-width: 760px; }',
      '.dsh-ho-settings-head { align-items: baseline; display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 2px; }',
      '.dsh-ho-settings-title { color: var(--dsw-alias-label-primary, inherit); font-size: 16px; font-weight: 500; line-height: 24px; }',
      '.dsh-ho-settings-desc { color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; line-height: 18px; }',
      '.dsh-ho-settings-saved { color: var(--dsw-alias-state-success-primary, #48bb78); font-size: 12px; line-height: 18px; }',
      '/* 一张分组卡片。 */',
      '.dsh-ho-settings-card {',
      '  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.05));',
      '  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22));',
      '  border-radius: var(--dsw-radius-lg, 10px);',
      '  display: flex; flex-direction: column; gap: 14px; padding: 16px 18px;',
      '}',
      '.dsh-ho-settings-group {',
      '  color: var(--dsw-alias-label-secondary, inherit);',
      '  font-size: 12px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase;',
      '}',
      '.dsh-ho-settings-row { align-items: center; display: flex; gap: 16px; }',
      '.dsh-ho-settings-rowtext { display: flex; flex: 1 1 auto; flex-direction: column; gap: 4px; min-width: 0; }',
      '.dsh-ho-settings-rowtitle { color: var(--dsw-alias-label-primary, inherit); font-size: 14px; line-height: 22px; }',
      '.dsh-ho-settings-rowdesc { color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; line-height: 18px; white-space: pre-wrap; }',
      '/* 滑杆开关：开态填品牌色，圆钮实心白。 */',
      '.dsh-ho-settings-slider {',
      '  background: var(--dsw-alias-bg-module-platform, rgba(127,127,127,.24));',
      '  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.45));',
      '  border-radius: 999px; cursor: pointer; flex: none;',
      '  height: 22px; padding: 0; position: relative; transition: background .16s ease, border-color .16s ease; width: 40px;',
      '}',
      '.dsh-ho-settings-slider-knob {',
      '  background: #ffffff;',
      '  border-radius: 50%;',
      '  box-shadow: 0 1px 3px rgba(0,0,0,.35);',
      '  height: 16px; left: 2px; position: absolute; top: 2px;',
      '  transition: transform .16s ease; width: 16px;',
      '}',
      '.dsh-ho-settings-slider[aria-checked="true"] {',
      '  background: var(--dsw-alias-brand-primary, #4f8cff);',
      '  border-color: var(--dsw-alias-brand-primary, #4f8cff);',
      '}',
      '.dsh-ho-settings-slider[aria-checked="true"] .dsh-ho-settings-slider-knob { transform: translateX(18px); }',
      '.dsh-ho-settings-slider:hover { border-color: var(--dsw-alias-brand-primary, rgba(79,140,255,.55)); }',
      '.dsh-ho-settings-slider:focus-visible {',
      '  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #4f8cff));',
      '  outline-offset: 2px;',
      '}',
      '/* 数字步进器：- N + */',
      '.dsh-ho-settings-stepper { align-items: center; display: flex; flex: none; gap: 8px; }',
      '.dsh-ho-settings-stepper-btn {',
      '  background: var(--dsw-alias-bg-module-platform, rgba(127,127,127,.16));',
      '  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4));',
      '  border-radius: 6px; color: var(--dsw-alias-label-primary, inherit);',
      '  cursor: pointer; font: inherit; font-size: 15px; height: 26px; line-height: 1; width: 26px;',
      '}',
      '.dsh-ho-settings-stepper-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.28)); }',
      '.dsh-ho-settings-stepper-btn:disabled { cursor: not-allowed; opacity: .45; }',
      '.dsh-ho-settings-stepper-value {',
      '  color: var(--dsw-alias-label-secondary, inherit); font-size: 12px;',
      '  min-width: 64px; text-align: center; white-space: nowrap;',
      '}',
      '.dsh-ho-settings-note {',
      '  color: var(--dsw-alias-label-tertiary, inherit);',
      '  font-size: 12px; line-height: 18px;',
      '  overflow-wrap: anywhere; white-space: pre-wrap;',
      '}',
      '/* 交接胶囊：composer 上方一条窄带，蓝底示「交接包已就绪」。 */',
      '.dsh-session-handoff-pill {',
      '  align-items: center;',
      '  background: var(--dsw-alias-bg-layer-1, rgba(79,140,255,.08));',
      '  border: 1px solid var(--dsw-alias-brand-primary, rgba(79,140,255,.55));',
      '  border-radius: 999px;',
      '  color: var(--dsw-alias-brand-primary, #4f8cff);',
      '  display: flex;',
      '  flex: 0 0 auto;',
      '  font-size: 13px;',
      '  gap: 8px;',
      '  line-height: 20px;',
      '  margin: 0 0 6px;',
      '  padding: 4px 14px;',
      '  width: fit-content;',
      '  max-width: 100%;',
      '}',
      '.dsh-session-handoff-pill-dot {',
      '  background: var(--dsw-alias-brand-primary, #4f8cff);',
      '  border-radius: 50%;',
      '  flex: none;',
      '  height: 7px;',
      '  width: 7px;',
      '}',
      '.dsh-session-handoff-pill-hint {',
      '  color: var(--dsw-alias-label-tertiary, inherit);',
      '  font-size: 12px;',
      '  font-weight: 400;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  white-space: nowrap;',
      '}',
      '/* 交接进度条：挂在输入框上方（conversation.input.dock），一行状态 + 取消按钮。 */',
      '.dsh-session-handoff-progress {',
      '  align-items: center;',
      '  background: var(--dsw-alias-bg-l2, rgba(127,127,127,.08));',
      '  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));',
      '  border-radius: 8px;',
      '  color: var(--dsw-alias-label-primary, inherit);',
      '  display: flex;',
      '  flex: 0 0 auto;',
      '  font-size: 13px;',
      '  gap: 8px;',
      '  line-height: 20px;',
      '  margin: 0 0 6px;',
      '  max-width: 100%;',
      '  padding: 6px 12px;',
      '  width: fit-content;',
      '}',
      '.dsh-session-handoff-progress[data-error="true"] {',
      '  border-color: var(--dsw-alias-border-danger, rgba(255,90,90,.55));',
      '  background: var(--dsw-alias-bg-danger-weak, rgba(255,90,90,.10));',
      '}',
      '.dsh-session-handoff-progress[data-ask="true"] {',
      '  border-color: var(--dsw-alias-brand-primary, rgba(79,140,255,.55));',
      '  background: var(--dsw-alias-bg-layer-1, rgba(79,140,255,.08));',
      '  flex-wrap: wrap;',
      '}',
      '/* 状态圆点：进行中呼吸，失败变红。 */',
      '.dsh-session-handoff-progress-dot {',
      '  background: var(--dsw-alias-brand-primary, #4f8cff);',
      '  border-radius: 50%;',
      '  flex: none;',
      '  height: 7px;',
      '  width: 7px;',
      '}',
      '.dsh-session-handoff-progress[data-error="true"] .dsh-session-handoff-progress-dot {',
      '  background: var(--dsw-alias-danger, #ff5a5a);',
      '}',
      '/* 状态文字：长文案省略，不把整行撑爆。 */',
      '.dsh-session-handoff-progress-line {',
      '  color: var(--dsw-alias-label-secondary, inherit);',
      '  flex: 0 1 auto;',
      '  min-width: 0;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  white-space: nowrap;',
      '}',
      '/* 取消 / 选择按钮：小号胶囊，与设置页按钮同风格。 */',
      '.dsh-session-handoff-progress-cancel {',
      '  background: transparent;',
      '  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4));',
      '  border-radius: 999px;',
      '  color: var(--dsw-alias-label-secondary, inherit);',
      '  cursor: pointer;',
      '  flex: none;',
      '  font: inherit;',
      '  font-size: 12px;',
      '  line-height: 18px;',
      '  padding: 2px 10px;',
      '}',
      '.dsh-session-handoff-progress-cancel:hover {',
      '  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));',
      '}',
      '.dsh-session-handoff-progress-cancel:focus-visible {',
      '  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #4f8cff));',
      '  outline-offset: 2px;',
      '}',
      '.dsh-ho-settings-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }',
      '/* 第三方中转黄字提示：状态色左边框 + 弱化底，跟随主题 warn token。 */',
      '.dsh-ho-settings-warn {',
      '  border-left: 3px solid var(--dsw-alias-state-warn-primary, #d69e2e);',
      '  color: var(--dsw-alias-state-warn-primary, #d69e2e);',
      '  font-size: 12px;',
      '  line-height: 18px;',
      '  padding-left: 10px;',
      '  overflow-wrap: anywhere;',
      '}',
      '.dsh-ho-settings-btn[data-selected="true"] {',
      '  border-color: var(--dsw-alias-brand-primary, #4f8cff);',
      '  color: var(--dsw-alias-brand-primary, #4f8cff);',
      '}',
      '.dsh-ho-settings-btn {',
      '  background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4));',
      '  border-radius: 999px; color: var(--dsw-alias-label-secondary, inherit); cursor: pointer;',
      '  font: inherit; font-size: 12px; line-height: 18px; padding: 3px 12px;',
      '}',
      '.dsh-ho-settings-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14)); }',
    ].join('\n');

    // ==================== UI 挂载 ====================

    function injectSlots(ctx) {
      // ---- 会话作用域隐形 helper：arm 注入器 + 交接胶囊 ----
      const HandoverDock = (props) => {
        const sessionId = props ? props.sessionId : undefined;
        const [pending, setPending] = React.useState(() => hasPendingHandover(sessionId));
        React.useEffect(() => {
          if (typeof sessionId !== 'string') return undefined;
          // 登记表订阅：登记/清除都会广播到这里，胶囊即时显隐
          //（connectWorkspace 复用空白会话时组件不重挂载，只能靠推送）。
          const listener = () => setPending(hasPendingHandover(sessionId));
          const unsubscribe = subscribePendingHandover(sessionId, listener);
          listener();
          const sessions = ctx ? ctx.get('sessions') : undefined;
          let cancelled = false;
          let timer = null;
          const attempt = (triesLeft) => {
            if (cancelled) return;
            if (hasPendingHandover(sessionId)) {
              const binding = sessions && typeof sessions.binding === 'function'
                ? sessions.binding(sessionId)
                : undefined;
              if (armInjector(binding, sessionId)) return;
            }
            if (triesLeft > 0) timer = window.setTimeout(() => attempt(triesLeft - 1), 120);
          };
          attempt(20);
          return () => {
            cancelled = true;
            unsubscribe();
            if (timer !== null) window.clearTimeout(timer);
          };
        }, [sessionId]);
        if (!pending) return null;
        const t = (key) => t_safe(ctxRef.current, key);
        return h('div', { className: 'dsh-session-handoff-pill', role: 'status' },
          h('span', { className: 'dsh-session-handoff-pill-dot', 'aria-hidden': true }),
          t('handover.badge'),
          h('span', { className: 'dsh-session-handoff-pill-hint' }, t('handover.badgeHint')),
        );
      };

      ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register(
        { name: DOCK_SLOT, id: DOCK_ID, order: DOCK_ORDER, locale: NS },
        HandoverDock,
      ));

      // ---- 交接准备卡片（常驻：点「交接对话」后出现，直到精炼完成或手动取消）----
      ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register(
        { name: DOCK_SLOT, id: 'dsh-session-handoff-draft', order: 0, locale: NS },
        HandoverDraftDock,
      ));

      // ---- 交接进度条（S8：挂在输入框上方，绝不往正文流插行）----
      ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register(
        { name: DOCK_SLOT, id: 'dsh-session-handoff-progress', order: 1, locale: NS },
        HandoffProgress,
      ));


      // ---- 菜单行「交接对话」----
      ctx.slots.inject(MENU_SLOT, () => ctx.slots.register(
        { name: MENU_SLOT, id: MENU_ID, order: MENU_ORDER, locale: NS },
        HandoverRow,
      ));

      // ---- 设置页 ----
      // ⚠️ label 必须是函数（【实测】旧插件 client.js:3230-3233：写成字面量键名时，
      // 侧栏会直接把键名显示出来 —— slot 对 string 形态不做翻译）。
      const t = ctx.locale.bind(NS);
      ctx.slots.inject(SETTINGS_SLOT, () => ctx.slots.register(
        {
          name: SETTINGS_SLOT,
          id: SETTINGS_ID,
          order: SETTINGS_ORDER,
          label: () => t('settings.nav'),
          locale: NS,
        },
        SettingsSection,
      ));
    }

    function apply(ctx) {
      ctxRef.current = ctx;
      try { window.__DSH_HANDOFF_CTX__ = ctx; } catch (e) {}
      // 字典注册（ctx.effect 管清理，卸载即摘）。
      ctx.effect(() => ctx.locale.register(NS, { zh, en: zh }), 'dsh-session-handoff: dictionary');

      // 样式：一次注入，卸载即移除（不裸挂 body —— ctx.effect 管清理）。
      if (typeof document !== 'undefined' && !document.getElementById(STYLE_ID)) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = SETTINGS_STYLE;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove(), 'dsh-session-handoff: styles');
      }

      injectSlots(ctx);
    }

    // ==================== S8：交接进度（progress）状态 ====================
    //
    // 进度条挂在 conversation.input.dock（不要往正文流里插行 —— 宿主正文流每行由
    // 固定类型驱动，插件插不进去，【实测】新总纲.md:310）。
    //
    // 状态机本体由精修管线（ai-channel-client / Host 侧 runAiChannel）驱动：
    // 调用方 setHandoverProgress(sessionId, stage) 推进阶段，本文件只提供
    // 展示（HandoffProgress 组件）与取消（cancelHandoverProgress -> AbortSignal）。
    //
    // 阶段（与总纲用户流程 ⑤ 对齐）：
    //   read    读取旧会话     detail: N 条事件
    //   dedupe  剥壳去重       detail: N 字
    //   refine  AI 精修        detail: 第 x/y 批 · 已用 N tokens
    //   verify  校验中
    //   done / failed / cancelled（终态：done 由注入状态机接管，failed 标红可重试）

    /** sessionId -> { stage, detail, cancel?: AbortSignal, error? }。内存态，不落盘。 */
    const handoverProgress = new Map();
    const handoverProgressListeners = new Map();

    // ===========================================================================
    // ★★ 交接草稿（2026-11-09 使用者确认的最终流程）
    // ===========================================================================
    //
    // 【为什么不在点「交接对话」时就建会话】
    //   从宿主侧边栏源码（docs/_sidebar-src.js，运行时扒下来的 7.19MB）实测出四层过滤：
    //     ① sessionVisible: if (session.blank && session.id !== current) return false;
    //        —— 没发过消息的会话，只有【当前选中】时才显示；
    //     ② deriveGroups: sessions: expanded ? ... : []  —— 分组折叠时整个为空；
    //     ③ watermarkRows(sessions, SESSION_WATERMARK_BASE=5)
    //        —— 非空白会话只显示前 5 条，其余进「展开其余 N 个」；
    //     ④ requiredWatermark 只在 session.running 或 session.id===current 时才抬高水位线。
    //   而我们用 sessions.create 建出来的会话被追加到 sessionIds 末尾（实测第 86/87 位），
    //   又因为没发过消息而 blank=true ⇒ 四层全部踩中 ⇒ 使用者「切走就找不回来」。
    //   实测补充：completionUnread=true 也【不能】让它显示（只有 running / current 行）。
    //
    //   ⇒ 所以改成：点「交接对话」只登记草稿 + 弹常驻卡片，【不建任何会话】；
    //     精炼跑在 _交接精炼区（那个会话是 running，必然显示在侧边栏）；
    //     精炼完才建会话、把「交接包 + 追加提示词」一条发进去。
    //
    // 【卡片必须常驻】使用者原话：他去别处看别的对话，回来卡片不能不见。
    //   所以草稿存在模块级 Map 里，不随组件卸载消失；只在「精炼成功并已发出」或
    //   使用者主动点「取消」时才清掉。
    //
    // 【完成后不跳转】使用者原话：他可能在别的对话打字，不要给他跳过去。
    //   改成在源会话卡片上显示「已经放到哪个工作区、叫什么名字」，由他自己去点。

    /** 源 sessionId -> { title, workspaceId, text, status, error, resultTitle, startedAt } */
    const handoverDrafts = new Map();
    const handoverDraftListeners = new Map();

    function notifyDraft(sessionId) {
      const listeners = handoverDraftListeners.get(sessionId);
      if (!listeners) return;
      const entry = handoverDrafts.get(sessionId);
      for (const listener of [...listeners]) {
        try { listener(entry); } catch { /* 订阅者坏了不影响主流程 */ }
      }
    }

    /* ---- 弹窗内直选模型（2026-11-14）----
     * 背景：使用者反馈「在设置界面去选有点麻烦，希望直接在弹窗里选模型」
     *       「选中会跟随会话变动的模型，这个设计有问题」
     * 做法：从宿主 session.modelCatalog() 拿**当前真实可用**的 provider + 模型清单，
     *       在交接卡片里直接渲染两个下拉框。选中的模型存进 draft.model（"provider::model"），
     *       点「开始交接」时作为 modelHint 传给精炼，**不再依赖源会话的 lastUsed**。
     * 缓存 30 秒，避免每次渲染都打一次宿主接口。
     */
    var MODEL_CATALOG_CACHE = { at: 0, data: null, promise: null };
    var MODEL_CATALOG_TTL = 30000;

    /** 把 modelCatalog 的 groups 拍平成 [{ provider, providerName, models:[{id,name}] }]。 */
    function flattenModelCatalog(raw) {
      var value = raw && raw.value !== undefined ? raw.value : raw;
      var groups = value && Array.isArray(value.groups) ? value.groups : [];
      var out = [];
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        if (!g || typeof g.id !== 'string') continue;
        var models = [];
        var list = Array.isArray(g.models) ? g.models : [];
        for (var j = 0; j < list.length; j++) {
          var m = list[j];
          if (!m || typeof m.id !== 'string') continue;
          models.push({ id: m.id, name: typeof m.name === 'string' && m.name !== '' ? m.name : m.id });
        }
        if (models.length === 0) continue;
        out.push({ provider: g.id, providerName: typeof g.name === 'string' && g.name !== '' ? g.name : g.id, models: models });
      }
      return out;
    }

    /**
     * 取模型目录（带 30 秒缓存与并发合流）。
     *
     * 返回 {ok:true, list} 或 {ok:false, reason}，**不再用空数组糊弄过去** ——
     * 2026-11-16 实测：原来失败也返回 []，界面永远显示「读取模型清单中…」，
     * 使用者看不出是「还在读」还是「读炸了」。现在把原因带回界面。
     *
     * @param {object} ctx Cordis 上下文（可以是 ctxRef.current）
     */
    function fetchModelCatalog(ctx) {
      var now = Date.now();
      if (MODEL_CATALOG_CACHE.data !== null && (now - MODEL_CATALOG_CACHE.at) < MODEL_CATALOG_TTL) {
        return Promise.resolve({ ok: true, list: MODEL_CATALOG_CACHE.data });
      }
      if (MODEL_CATALOG_CACHE.promise !== null) return MODEL_CATALOG_CACHE.promise;
      var svc = null;
      try { svc = ctx && typeof ctx.get === 'function' ? ctx.get('remote.session') : null; } catch (e) { svc = null; }
      if (!svc) {
        return Promise.resolve({ ok: false, reason: '拿不到 remote.session 服务（ctx 未就绪）' });
      }
      if (typeof svc.modelCatalog !== 'function') {
        return Promise.resolve({ ok: false, reason: '宿主 remote.session 没有 modelCatalog 方法（版本太旧？）' });
      }
      MODEL_CATALOG_CACHE.promise = Promise.resolve()
        .then(function () { return svc.modelCatalog(); })
        .then(function (raw) {
          var flat = flattenModelCatalog(raw);
          MODEL_CATALOG_CACHE.data = flat;
          MODEL_CATALOG_CACHE.at = Date.now();
          MODEL_CATALOG_CACHE.promise = null;
          if (flat.length === 0) return { ok: false, reason: '宿主返回的模型目录是空的' };
          return { ok: true, list: flat };
        })
        .catch(function (error) {
          MODEL_CATALOG_CACHE.promise = null;
          return { ok: false, reason: '读取失败：' + String(error && error.message ? error.message : error).slice(0, 120) };
        });
      return MODEL_CATALOG_CACHE.promise;
    }

    function setHandoverDraft(sessionId, patch) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const cur = handoverDrafts.get(sessionId) || { title: '', workspaceId: '', text: '', status: 'draft', error: '', resultTitle: '', model: '' };
      const next = Object.assign({}, cur, patch && typeof patch === 'object' ? patch : {});
      handoverDrafts.set(sessionId, next);
      notifyDraft(sessionId);
      return true;
    }

    function getHandoverDraft(sessionId) {
      return handoverDrafts.get(sessionId) ?? null;
    }

    function clearHandoverDraft(sessionId) {
      const existed = handoverDrafts.delete(sessionId);
      if (existed) notifyDraft(sessionId);
      return existed;
    }

    function subscribeHandoverDraft(sessionId, listener) {
      if (typeof sessionId !== 'string') return () => {};
      let listeners = handoverDraftListeners.get(sessionId);
      if (!listeners) {
        listeners = new Set();
        handoverDraftListeners.set(sessionId, listeners);
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function notifyProgress(sessionId) {
      const listeners = handoverProgressListeners.get(sessionId);
      if (!listeners) return;
      const entry = handoverProgress.get(sessionId);
      for (const listener of [...listeners]) {
        try { listener(entry); } catch { /* 订阅者坏了不影响状态推进 */ }
      }
    }

    /** 登记或更新某会话的进度（管线调用方用）。 */
    function setHandoverProgress(sessionId, state) {
      if (typeof sessionId !== 'string' || sessionId === '' || !state || typeof state !== 'object') return false;
      handoverProgress.set(sessionId, state);
      notifyProgress(sessionId);
      return true;
    }

    /** 大会话阈值：素材超过它时，弹窗文案里带上字数与耗时预估（小会话不带）。 */
    const REFINE_BIG_SESSION_CHARS = 400000;
    /**
     * 大会话预提示（方案 5.5）：素材超过阈值时，把「AI 精炼 / 规则版」的选择权交给使用者。
     *
     * 工作方式：往 handoverProgress 里写一个 stage='ask' 的状态，HandoffProgress 组件据此渲染
     * 两个按钮；按钮回调把结果写回同一个状态对象，这里轮询等使用者点。
     *
     * 返回 'ai'（走精炼）/ 'rule'（走规则版）/ 'cancel'（取消）。
     * signal 中止、或等待超时（默认 10 分钟无人点）也按 'cancel' 处理，避免永久挂住。
     */
// 大会话阈值：素材超过它时，弹窗文案里带上字数与耗时预估（小会话不带）。
function refineAskBigSession(ctx, sessionId, chars, signal) {
  const isBig = chars > REFINE_BIG_SESSION_CHARS;
  const wanChars = Math.round(chars / 10000);
  // 预估耗时：按实测 55 万字 ≈ 12 分钟线性折算（只有大会话才估）。
  const estMinutes = isBig ? Math.max(1, Math.round(chars / 550000 * 12)) : null;
      return new Promise((resolve) => {
  // 计时器解析：优先 window.*（渲染进程），shim/测试环境回退到裸全局（两者等价）。
  var winSetInterval = (typeof window !== 'undefined' && typeof window.setInterval === 'function') ? window.setInterval.bind(window) : setInterval;
  var winClearInterval = (typeof window !== 'undefined' && typeof window.clearInterval === 'function') ? window.clearInterval.bind(window) : clearInterval;
  var winClearTimeout = (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') ? window.clearTimeout.bind(window) : clearTimeout;
        var answered = false;
        var timer = null;
        var poll = null;
        var finish = function (choice) {
          if (answered) return;
          answered = true;
          if (timer !== null) { try { winClearTimeout(timer); } catch (e) { /* 忽略 */ } }
          if (poll !== null) { try { winClearInterval(poll); } catch (e) { /* 忽略 */ } }
          clearHandoverProgress(sessionId);
          resolve(choice);
        };
        // 先把「在问」这个状态写进去，组件会渲染按钮。
        setHandoverProgress(sessionId, {
          stage: 'ask',
          detail: isBig
            ? '这个会话约 ' + wanChars + ' 万字，AI 精炼预计 ' + estMinutes + ' 分钟（规则版秒出）。要怎么做？'
            : '用 AI 精修（更准，走模型），还是规则版（秒出、不经模型）？',
          ask: { chars: chars, wanChars: wanChars, estMinutes: estMinutes, answer: '' },
        });
        // 轮询看使用者点了哪个（按钮回调把 ask.answer 写进去）。
        poll = winSetInterval(function () {
          var cur = getHandoverProgress(sessionId);
          if (!cur || cur.stage !== 'ask') { finish('cancel'); return; }
          var ans = cur.ask && typeof cur.ask.answer === 'string' ? cur.ask.answer : '';
          if (ans === 'ai' || ans === 'rule' || ans === 'cancel') finish(ans);
        }, 200);
        // 兜底：10 分钟没人点就取消（不无限挂着）。
        timer = window.setTimeout(function () { finish('cancel'); }, 600000);
        // 外部取消
        if (signal && typeof signal.addEventListener === 'function') {
          var onAbort = function () { finish('cancel'); };
          if (signal.aborted) { finish('cancel'); return; }
          try { signal.addEventListener('abort', onAbort); } catch (e) { /* 忽略 */ }
        }
      });
    }

    /** 使用者在「大会话预提示」里做了选择时，由 UI 回调写入。 */
    function answerBigSession(sessionId, choice) {
      var cur = getHandoverProgress(sessionId);
      if (!cur || cur.stage !== 'ask' || !cur.ask) return false;
      cur.ask.answer = choice;
      setHandoverProgress(sessionId, cur);
      return true;
    }

    /** 读某会话当前进度（无则 null）。 */
    function getHandoverProgress(sessionId) {
      return handoverProgress.get(sessionId) ?? null;
    }

    /** 订阅某会话进度变化；返回退订函数。 */
    function subscribeHandoverProgress(sessionId, listener) {
      if (typeof sessionId !== 'string') return () => {};
      let listeners = handoverProgressListeners.get(sessionId);
      if (!listeners) {
        listeners = new Set();
        handoverProgressListeners.set(sessionId, listeners);
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    /** 取消：置 cancelled 终态并调管线的 AbortSignal（如果有）。永不碰输入框内容。 */
    function cancelHandoverProgress(sessionId) {
      const entry = handoverProgress.get(sessionId);
      if (!entry) return false;
      if (entry.cancel && typeof entry.cancel.abort === 'function') {
        try { entry.cancel.abort(); } catch (error) { warn('进度取消信号失败', error); }
      }
      entry.stage = 'cancelled';
      notifyProgress(sessionId);
      return true;
    }

    /** 清掉某会话进度（管线结束/注入完成时调用方清理；终态展示由组件自管）。 */
    function clearHandoverProgress(sessionId) {
      const existed = handoverProgress.delete(sessionId);
      if (existed) notifyProgress(sessionId);
      return existed;
    }

    /** 阶段 → 展示文案（zh 兜底，走 locale 键）。 */
    function progressLine(entry, t) {
      const label = (key, fallback) => (typeof t === 'function' ? t(key) : (zh[key] ?? fallback));
      switch (entry.stage) {
        case 'read': return label('progress.read', '读取旧会话') + (entry.detail ? ' · ' + entry.detail : '');
        case 'dedupe': return label('progress.dedupe', '剥壳去重') + (entry.detail ? ' · ' + entry.detail : '');
        case 'refine': return label('progress.refine', 'AI 精修') + (entry.detail ? ' · ' + entry.detail : '');
        case 'verify': return label('progress.verify', '校验中') + (entry.detail ? ' · ' + entry.detail : '');
        case 'failed': return label('progress.failed', '交接失败') + (entry.error ? '：' + entry.error : '');
        case 'cancelled': return label('progress.cancelled', '已取消（输入框内容保留）');
        default: return '';
      }
    }

    const STAGES_ACTIVE = ['read', 'dedupe', 'refine', 'verify'];
    const STAGES_ALL = ['read', 'dedupe', 'refine', 'verify', 'failed', 'cancelled'];

    /**
     * ★ 交接准备卡片（2026-11-09 最终版）。挂在 input.dock，点「交接对话」后立刻出现，
     *   并【常驻】到精炼结束或使用者取消 —— 使用者切去别的对话再回来，它还在。
     *
     * 常驻原理：状态存在模块级 handoverDrafts（不随组件卸载消失），组件每次挂载都从
     * getHandoverDraft 重新读，因此切换会话、切到别的对话、甚至重开面板都能恢复。
     *
     * 完成后【不跳转】：卡片显示「已放到哪个工作区 / 叫什么名字」，由使用者自己点过去
     * （使用者原话：他可能正在别的对话打字，不要给他跳走）。
     */
    function HandoverDraftDock(props) {
      const { sessionId } = props;
      const [draft, setDraft] = React.useState(() => getHandoverDraft(sessionId));
      const [text, setText] = React.useState(() => {
        const d = getHandoverDraft(sessionId);
        return d && typeof d.text === 'string' ? d.text : '';
      });
      /* ---- 弹窗内直选模型（2026-11-14）----
       * 使用者要求：不要「用当前会话的模型」，直接在弹窗里选。
       * 这里从宿主 modelCatalog 拉**当前真实可用**的清单，渲染两个下拉框。
       * 选择结果写进 draft.model（"provider::model"），点开始时当 modelHint 传下去。 */
      const [catalog, setCatalog] = React.useState([]);
      const [catalogErr, setCatalogErr] = React.useState('');
      const [provider, setProvider] = React.useState('');
      const [modelId, setModelId] = React.useState('');
      React.useEffect(() => {
        if (typeof sessionId !== 'string') return undefined;
        const sync = (next) => {
          setDraft(next ?? null);
          if (next && typeof next.text === 'string') setText(next.text);
        };
        const unsubscribe = subscribeHandoverDraft(sessionId, sync);
        sync(getHandoverDraft(sessionId));   // 挂载即恢复（常驻的关键）
        return unsubscribe;
      }, [sessionId]);
      // 拉模型目录（只在卡片出现时拉一次，30 秒缓存）+ 从 draft.model 恢复上次选择
      React.useEffect(() => {
        if (!draft) return undefined;
        let alive = true;
        // 注意：这个组件由 slots.register 挂载，props 里**没有 ctx**（实测 2026-11-16：
        // 原来写 props.ctx 永远是 undefined ⇒ 模型清单永远停在「读取模型清单中…」）。
        // 统一从模块级 ctxRef 取，与同文件其它组件一致。
        fetchModelCatalog(ctxRef.current).then((result) => {
          if (!alive) return;
          if (!result || result.ok !== true) {
            setCatalog([]);
            setCatalogErr(result && result.reason ? String(result.reason) : '读取模型清单失败');
            return;
          }
          setCatalogErr('');
          setCatalog(result.list);
          // 恢复上次选的（常驻卡片切走再回来不能丢）
          const saved = typeof draft.model === 'string' ? draft.model : '';
          if (saved !== '') {
            const sep = saved.indexOf('::');
            if (sep > 0) {
              const sp = saved.slice(0, sep);
              const sm = saved.slice(sep + 2);
              if (sp !== '') { setProvider(sp); setModelId(sm); }
            }
          }
        });
        return () => { alive = false; };
      }, [draft ? 'has' : 'none']);
      if (!draft) return null;
      const busy = draft.status === 'running';
      const failed = draft.status === 'failed';
      const done = draft.status === 'done';
      const start = () => {
        if (busy) return;
        // 弹窗里选过模型就带上（"provider::model"），没选就传空 → 精炼自行决定（宿主默认）
        const chosen = provider && modelId ? provider + '::' + modelId : '';
        setHandoverDraft(sessionId, { text: text, status: 'running', error: '', model: chosen });
        startDeferredHandover(sessionId, text, chosen).catch(() => { /* 内部已写 failed */ });
      };
      const S = {
        wrap: {
          display: 'flex', flexDirection: 'column', gap: 6, margin: '0 0 8px',
          padding: '10px 12px', borderRadius: 10,
          border: '1px solid ' + (failed ? 'var(--dsw-alias-border-danger, rgba(255,90,90,.55))'
            : done ? 'var(--dsw-alias-border-success, rgba(80,200,120,.55))'
            : 'var(--dsw-alias-border-l2, rgba(127,127,127,.35))'),
          background: done ? 'var(--dsw-alias-bg-success-weak, rgba(80,200,120,.10))' : 'var(--dsw-alias-bg-l2, rgba(127,127,127,.08))',
        },
        head: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, lineHeight: '18px', color: 'var(--dsw-alias-label-primary, inherit)' },
        dot: { width: 7, height: 7, borderRadius: 999, flex: '0 0 auto', background: failed ? 'var(--dsw-alias-danger, #ff5a5a)' : done ? 'var(--dsw-alias-success, #50c878)' : 'var(--dsw-alias-brand-primary, #4f8cff)' },
        title: { fontWeight: 600 },
        input: {
          width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: 56,
          padding: '8px 10px', borderRadius: 8, font: 'inherit', fontSize: 13, lineHeight: '19px',
          color: 'var(--dsw-alias-label-primary, inherit)',
          background: 'var(--dsw-alias-bg-l1, rgba(0,0,0,.18))',
          border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        },
        pickRow: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '16px', flexWrap: 'wrap' },
        pickLabel: { flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary, rgba(200,200,200,.75))' },
        errHint: { fontSize: 11, lineHeight: '15px', color: 'var(--dsw-alias-danger, #ff8a8a)' },
        select: {
          flex: '1 1 140px', minWidth: 0, padding: '3px 6px', borderRadius: 6,
          font: 'inherit', fontSize: 12, lineHeight: '16px',
          color: 'var(--dsw-alias-label-primary, inherit)',
          background: 'var(--dsw-alias-bg-l1, rgba(0,0,0,.18))',
          border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        },
        foot: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, lineHeight: '16px' },
        hint: { flex: '1 1 auto', color: 'var(--dsw-alias-label-secondary, rgba(200,200,200,.75))' },
        btn: {
          flex: '0 0 auto', padding: '4px 14px', borderRadius: 999, cursor: 'pointer',
          font: 'inherit', fontSize: 12, lineHeight: '18px',
          border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))',
          background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)',
        },
        btnPrimary: {
          flex: '0 0 auto', padding: '4px 14px', borderRadius: 999, cursor: 'pointer',
          font: 'inherit', fontSize: 12, lineHeight: '18px',
          border: '1px solid var(--dsw-alias-brand-primary, #4f8cff)',
          background: 'var(--dsw-alias-brand-primary, #4f8cff)', color: '#fff',
        },
      };
      // 完成态：只报「在哪个工作区、叫什么」，不跳转、不自动消失，等使用者点「知道了」。
      if (done) {
        return h('div', { className: 'dsh-session-handoff-draft', role: 'status', style: S.wrap, 'data-done': 'true' },
          h('div', { style: S.head },
            h('span', { style: S.dot, 'aria-hidden': true }),
            h('span', { style: S.title }, '交接完成'),
          ),
          h('div', { style: S.hint }, '原生新对话已打开，交接包已经填在输入框里。确认模式和模型没问题后，按回车发出即可。'),
          h('div', { style: S.foot },
            h('span', { style: S.hint }, ''),
            h('button', {
              type: 'button', className: 'dsh-session-handoff-draft-cancel', style: S.btn,
              onClick: () => { clearHandoverDraft(sessionId); },
            }, '知道了'),
          ),
        );
      }
      return h('div', {
        className: 'dsh-session-handoff-draft',
        role: 'group',
        'aria-label': '交接准备',
        style: S.wrap,
        ...(failed ? { 'data-error': 'true' } : {}),
      },
        h('div', { style: S.head },
          h('span', { style: S.dot, 'aria-hidden': true }),
          h('span', { style: S.title },
            failed ? '交接失败：' + (draft.error || '未知错误')
              : ('准备交接「' + (draft.title || '这个对话') + '」')),
        ),
        /* ---- 模型直选区（2026-11-14 新增）----
         * 两个下拉：先选服务商，再选该服务商下的模型。
         * 数据来自宿主 modelCatalog（当前真实可用），不是源会话的历史值。
         * 不选 = 跟随宿主默认（catalog 里的 default），不绑定源会话。 */
        h('div', { style: S.pickRow },
          h('span', { style: S.pickLabel }, '精炼模型'),
          h('select', {
            className: 'dsh-session-handoff-draft-provider',
            style: S.select,
            disabled: busy,
            value: provider,
            onChange: (event) => {
              const nextProvider = event.target.value;
              setProvider(nextProvider);
              // 切 provider 时，模型自动落到该 provider 的第一个（避免留旧值）
              const grp = catalog.find((g) => g.provider === nextProvider);
              const firstModel = grp && grp.models.length ? grp.models[0].id : '';
              setModelId(firstModel);
              setHandoverDraft(sessionId, { model: nextProvider && firstModel ? nextProvider + '::' + firstModel : '' });
            },
          },
            h('option', { value: '' },
              catalogErr !== '' ? '（读取失败：' + catalogErr + '）'
                : catalog.length === 0 ? '（读取模型清单中…）' : '跟随默认'),
            catalog.map((g) => h('option', { key: g.provider, value: g.provider }, g.providerName)),
          ),
          h('select', {
            className: 'dsh-session-handoff-draft-model',
            style: S.select,
            disabled: busy || provider === '',
            value: modelId,
            onChange: (event) => {
              const nextModel = event.target.value;
              setModelId(nextModel);
              setHandoverDraft(sessionId, { model: provider && nextModel ? provider + '::' + nextModel : '' });
            },
          },
            provider === ''
              ? h('option', { value: '' }, '（先选服务商）')
              : (() => {
                  const grp = catalog.find((g) => g.provider === provider);
                  const list = grp ? grp.models : [];
                  if (list.length === 0) return h('option', { value: '' }, '（该服务商无模型）');
                  return list.map((m) => h('option', { key: m.id, value: m.id }, m.name));
                })(),
          ),
        ),
        catalogErr !== '' ? h('div', { style: S.errHint }, catalogErr) : null,
        h('textarea', {
          className: 'dsh-session-handoff-draft-input',
          style: S.input,
          placeholder: '写下你到新对话要接着做什么（可留空）…',
          value: text,
          rows: 3,
          disabled: busy,
          onChange: (event) => setText(event.target.value),
          onKeyDown: (event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault();
              start();
            }
          },
        }),
        h('div', { style: S.foot },
          h('span', { style: S.hint },
            busy ? '正在精炼，可以切到别的对话干别的，回来这张卡片还在'
              : '点「开始交接」后才建新会话；这时切走也不会丢'),
          h('button', {
            type: 'button', className: 'dsh-session-handoff-draft-cancel', style: S.btn,
            onClick: () => {
              if (busy) cancelHandoverProgress(sessionId);
              clearHandoverDraft(sessionId);
            },
          }, '取消'),
          h('button', {
            type: 'button', className: 'dsh-session-handoff-draft-start', style: S.btnPrimary,
            disabled: busy,
            onClick: start,
          }, busy ? '精炼中…' : '开始交接'),
        ),
      );
    }

    /**
     * 进度条组件（S8）。挂在 input.dock；pending 交接胶囊之上、正文之下。
     * 终态 failed/cancelled 显示到使用者点掉为止（不自动消失，与进度条同一取舍）。
     */
    function HandoffProgress(props) {
      const { sessionId } = props;
      const [entry, setEntry] = React.useState(() => getHandoverProgress(sessionId));
      // ★ 每秒跳一次，只为让「已用时」自己走（2026-11-09 修「一直显示 0s」）
      const [, tick] = React.useState(0);
      React.useEffect(() => {
        if (typeof sessionId !== 'string') return undefined;
        const unsubscribe = subscribeHandoverProgress(sessionId, (next) => setEntry(next ?? null));
        setEntry(getHandoverProgress(sessionId));
        return unsubscribe;
      }, [sessionId]);
      const running = !!(entry && (entry.stage === 'read' || entry.stage === 'dedupe' || entry.stage === 'refine' || entry.stage === 'verify'));
      // ★ 兜底起点（2026-11-09）：万一上游没给 startedAt，也不能不显示「已用时」。
      //   用「这个会话第一次进入进行中」的时刻，保证一定有个可算的锚点。
      const fallbackStart = React.useRef(0);
      if (running && fallbackStart.current === 0) fallbackStart.current = Date.now();
      if (!running) fallbackStart.current = 0;
      React.useEffect(() => {
        if (!running) return undefined;
        const timer = window.setInterval(() => tick((n) => n + 1), 1000);
        return () => window.clearInterval(timer);
      }, [running]);
      if (!entry) {
        return null;
      }
      const t = (key) => t_safe(ctxRef.current, key);
      let line = progressLine(entry, t);
      // ★ 已用时：用 entry.startedAt 现场算，保证每秒都在走。
      //   只有「进行中」的阶段才显示；失败/取消/选择态不显示。
      const startAt = Number.isFinite(entry.startedAt) ? entry.startedAt : fallbackStart.current;
      if (running && startAt > 0) {
        const secs = Math.max(0, Math.floor((Date.now() - startAt) / 1000));
        const mm = Math.floor(secs / 60);
        const ss = secs % 60;
        line += ' · 已用时 ' + (mm > 0 ? mm + ' 分 ' + ss + ' 秒' : secs + ' 秒');
      }
      // ★★ 2026-11-09 修「点开始交接后卡在精炼中、什么都不动」：
      //   原来 'if (line === '') return null;' 放在 ask 分支【之前】，
      //   而 progressLine 对 stage='ask' 返回空串 ⇒ 直接 return null ⇒
      //   「用 AI 精炼 / 用规则版 / 取消」三个按钮永远不渲染，流程永远等不到选择。
      //   实测日志：stage 从 'read' 直接跳到 'ask'，卡片停在「精炼中…」24 秒无变化。
      //   ⇒ ask 分支必须排在空串检查【之前】（它自己就带文案，不依赖 line）。
      // ★ 大会话预提示（方案 5.5）：stage='ask' 时渲染两个选择按钮，而不是进度+取消。
      if (entry.stage === 'ask') {
        const ask = entry.ask || {};
        // ask 的文案来自 entry.detail（refineAskBigSession 里写的），不依赖 progressLine
        const askLine = (entry.detail && String(entry.detail).trim() !== '')
? String(entry.detail) : '用 AI 精修，还是规则版？';
        return h('div', {
          className: 'dsh-session-handoff-progress',
          role: 'status',
          'aria-live': 'polite',
          'data-ask': 'true',
        },
          h('span', { className: 'dsh-session-handoff-progress-dot', 'aria-hidden': true }),
          h('span', { className: 'dsh-session-handoff-progress-line' }, askLine),
          h('button', {
            type: 'button',
            className: 'dsh-session-handoff-progress-cancel',
            onClick: () => answerBigSession(sessionId, 'ai'),
        }, '用 AI 精炼' + (ask.estMinutes ? '（更准，约 ' + ask.estMinutes + ' 分钟）' : '（更准，走模型）')),
          h('button', {
            type: 'button',
            className: 'dsh-session-handoff-progress-cancel',
            onClick: () => answerBigSession(sessionId, 'rule'),
          }, '用规则版（秒出，无 AI）'),
          h('button', {
            type: 'button',
            className: 'dsh-session-handoff-progress-cancel',
            onClick: () => answerBigSession(sessionId, 'cancel'),
          }, '取消'),
        );
      }
      const isActive = STAGES_ACTIVE.indexOf(entry.stage) !== -1;
      const isError = entry.stage === 'failed';
      return h('div', {
        className: 'dsh-session-handoff-progress',
        role: 'status',
        'aria-live': 'polite',
        ...(isError ? { 'data-error': 'true' } : {}),
      },
        h('span', { className: 'dsh-session-handoff-progress-dot', 'aria-hidden': true }),
        h('span', { className: 'dsh-session-handoff-progress-line' }, line),
        isActive
          ? h('button', {
            type: 'button',
            className: 'dsh-session-handoff-progress-cancel',
            onClick: () => cancelHandoverProgress(sessionId),
          }, t_safe(ctxRef.current, 'progress.cancel'))
          : null,
      );
    }

    /** 测试钩子：拿到内部状态机（tools/selftest 用，不进 UI）。 */
    exports.__internals = {
      pendingHandovers,
      INJECT_MARK,
      WorkspaceLookup,
    };
    exports.setPendingHandover = setPendingHandover;
    exports.cancelPendingHandover = cancelPendingHandover;
    exports.hasPendingHandover = hasPendingHandover;
    exports.subscribePendingHandover = subscribePendingHandover;
    exports.getHandoverStatus = getHandoverStatus;
    exports.armInjector = armInjector;
    exports.runHandover = runHandover;
    exports.startDeferredHandover = startDeferredHandover;
    exports.setHandoverDraft = setHandoverDraft;
    exports.getHandoverDraft = getHandoverDraft;
    exports.clearHandoverDraft = clearHandoverDraft;
    exports.subscribeHandoverDraft = subscribeHandoverDraft;    exports.buildHandoverPack = buildHandoverPack;
    // 计数 / 通知 / 演练相关导出（回归测试用）。
    // S8：进度状态机导出（精修管线调用方用）。
    exports.__progress = {
      setHandoverProgress,
      getHandoverProgress,
      subscribeHandoverProgress,
      cancelHandoverProgress,
      clearHandoverProgress,
      handoverProgress,
    };
    exports.setHandoverProgress = setHandoverProgress;
    exports.getHandoverProgress = getHandoverProgress;
    exports.subscribeHandoverProgress = subscribeHandoverProgress;
    exports.cancelHandoverProgress = cancelHandoverProgress;
    exports.answerBigSession = answerBigSession;
    exports.clearHandoverProgress = clearHandoverProgress;
    exports.__settings = { resolveModelSettings, writeModelSettings };
    exports.apply = apply;
    // Cordis 依赖声明：必须是字符串数组，不能是函数（2026-11-08 崩溃事故）
    // 旧插件 loop-watcher 用的是 ['slots', 'locale']；本插件额外需要 'remote'
    // 注册逻辑入口已改名 injectSlots，避免同名覆盖。
    const INJECT_DEPS = ['slots', 'locale', 'remote', 'remote.session'];
    exports.inject = INJECT_DEPS;
    return module.exports;
  },
});