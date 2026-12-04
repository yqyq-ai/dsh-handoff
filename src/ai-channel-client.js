/**
 * ai-channel-client —— S3 的 Client 侧薄壳（给 S8 的按钮用）。
 *
 * ## 为什么这么薄
 *
 * 【实测】ctx.llm.stream() 没有 @Remote，Client 半调不到（见 lib/index.js 头部注释）。
 * 所以 Client 只能把原料送去 Host、把条目取回来；真正调模型的是 Host 的
 * HandoffAiService（handoffAi/extract）。
 *
 * ## 通道怎么走（【实测】源码路径）
 *
 * 宿主自带 Typert 远程层，**不要自造**：
 *   · Host：TypertGateway 的 SRC 机制自动认领 `handoffAi/extract`（dsh-api-gateway/lib/index.js
 *     的 collectSrcClaims 扫 service 的 typertRemote 绑定 + remoteMethods 标记）；
 *   · Client：api-gateway 的 ClientRemoteService 装出 namespace 服务 `remote.handoffAi`，
 *     由 dsh-api-remotes / 本插件的 dsh.client.inject 保证 `remote` 服务已就位；
 *   · 调用：`ctx.get('remote.handoffAi').extract(materials, request)`，普通 Unary RPC。
 *
 * SRC 参数按 Host 方法**形参名**取 wire 字段，所以这里传的对象 key 必须与 Host 形参同名：
 *   extract(materials, request, signal)  →  传 { materials, request }。
 *
 * ## 失败语义
 *
 * Host 抛的 RemoteError 会保留 code（AI_MODEL_FAILED / AI_OUTPUT_INVALID / …）；
 * 这里**不吞异常、不降级成半成品**：调用方拿到异常就说明这次精修没成功，
 * 要么重试要么改走「关闭 AI」的 passthrough（materials 原样往下游）。
 */

/** Host 侧 Remote 服务所在的 namespace（= HandoffAiService 的 service key）。 */
export const REMOTE_NAMESPACE = 'handoffAi'

/** 取 Client 侧的 remote 服务；宿主没装 api-gateway 时返回 null（不是抛错，让 UI 能降级显示）。 */
export function remoteService(ctx) {
  try {
    if (!ctx || typeof ctx.get !== 'function') return null
    const service = ctx.get('remote.' + REMOTE_NAMESPACE)
    return service === undefined ? null : service
  } catch {
    return null
  }
}

/**
 * 探一下 AI 精修可用不可用（渲染按钮前问一句，避免按了才发现没模型）。
 * @returns {Promise<{available:boolean, reason?:string, providers?:string[]}>}
 */
export async function probe(ctx) {
  const service = remoteService(ctx)
  if (service === null || typeof service.status !== 'function') {
    return { available: false, reason: 'no-host-service' }
  }
  try {
    const result = await service.status()
    return result !== null && typeof result === 'object' ? result : { available: false, reason: 'bad-shape' }
  } catch (error) {
    return { available: false, reason: 'host-error', message: String(error && error.message ? error.message : error) }
  }
}

/**
 * 跑一次 AI 精修。
 *
 * @param {object} ctx Client context
 * @param {object|string} materials extractMaterials() 的输出，或纯字符串原文
 * @param {{enabled?:boolean, redact?:boolean, batchCharLimit?:number, maxRetries?:number, provider?:string, model?:string}} [request]
 * @param {{signal?:AbortSignal}} [options]
 * @returns {Promise<{entries:Array, materials:object, ai:object, stats:object}>}
 */
export async function extract(ctx, materials, request, options) {
  const service = remoteService(ctx)
  if (service === null || typeof service.extract !== 'function') {
    const error = new Error('AI 精修通道不可用：宿主没有暴露 remote.handoffAi（检查 dsh-api-gateway 是否在跑）')
    error.code = 'AI_NO_HOST_SERVICE'
    throw error
  }
  const payload = Object.assign({}, request)
  const callArgs = [materials, payload]
  const signal = options && options.signal
  if (signal !== undefined) callArgs.push(signal)
  return service.extract.apply(service, callArgs)
}

/**
 * 关掉 AI 时的本地等价物：不经 Host，直接给出一份「条目为空 + 原料原样」的结果。
 *
 * 与服务端 passthroughResult 的字段一致，UI 不必分支处理。
 * 注意：这里不深拷贝大对象（Client 侧原料本来就是引用传递），只包一层新对象。
 */
export function passthrough(materials, reason) {
  const isObject = materials !== null && typeof materials === 'object'
  const rawText = isObject && typeof materials.rawText === 'string' ? materials.rawText : String(materials ?? '')
  const batches = isObject && Array.isArray(materials.batches) ? materials.batches : []
  return {
    entries: [],
    materials: isObject ? materials : { rawText: rawText, batches: [] },
    ai: {
      used: false,
      reason: reason || 'disabled',
      batchCount: batches.length,
      batchesRun: 0,
      redacted: false,
      redactHits: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, samples: 0 },
      warnings: [],
    },
    stats: {
      rawChars: rawText.length,
      batchCount: batches.length,
      oversizedBatches: batches.filter((b) => b && b.oversized === true).length,
      entryCount: 0,
      duplicateCount: 0,
      truncated: false,
    },
  }
}

// ---------------------------------------------------------------------------
// T12 生产链路薄壳：读旧会话（prepare）+ 完整生成交接包（generate）。
// 与 extract 同一条 Typert SRC 通道（形参名 = wire 字段名，别改名）。
// ---------------------------------------------------------------------------

/**
 * 读旧会话文件并解析剥壳（Host 半做，Client 只拿摘要）。
 * @returns {Promise<{sessionPath,title,eventCount,badLines,rawChars,batchCount,goals,todos,deliverables,toolFailures,warnings}>}
 */
export async function prepare(ctx, sessionId) {
  const service = remoteService(ctx)
  if (service === null || typeof service.prepare !== 'function') {
    const error = new Error('会话读取通道不可用：宿主没有暴露 remote.handoffAi.prepare')
    error.code = 'AI_NO_HOST_SERVICE'
    throw error
  }
  return service.prepare(String(sessionId ?? ''))
}

/**
 * 完整生成交接包。失败返回 { ok:false, code, message }（Host 不抛跨 wire 的 Error），
 * 调用方据此标红并保持「不发半成品」。
 * @returns {Promise<{ok:true,markdown,warnings,stats,ai}|{ok:false,code,message}>}
 */
export async function generate(ctx, args, options) {
  const service = remoteService(ctx)
  if (service === null || typeof service.generate !== 'function') {
    return { ok: false, code: 'AI_NO_HOST_SERVICE', message: '交接包生成通道不可用：宿主没有暴露 remote.handoffAi.generate' }
  }
  const payload = Object.assign({}, args)
  const callArgs = [payload]
  const signal = options && options.signal
  if (signal !== undefined) callArgs.push(signal)
  return service.generate.apply(service, callArgs)
}
