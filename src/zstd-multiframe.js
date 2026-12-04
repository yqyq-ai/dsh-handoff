/**
 * 多帧 zstd 解压 —— DSH 会话文件专用
 *
 * ## 为什么需要它
 *
 * DSH 的 `session.v*.jsonl.zstd` 是**多帧 zstd 拼接**的追加式文件：
 * 每写一批事件就追加一个新帧。实测数百个 v4 文件**全部是多帧**，
 * 最大的一个文件有上千帧。
 *
 * Node 内置的 `zlib.zstdDecompressSync()` **只解第一帧就停**，用它解整个文件
 * 只能拿到开头那 0.1%（实测 1.8 MB 的文件只解出 1 行）。所以必须自己拆帧。
 *
 * ## 算法
 *
 * 1. 扫描文件里所有帧魔数 `28 B5 2F FD` 的位置
 * 2. 按相邻两个魔数之间切出一帧
 * 3. 逐帧 `zstdDecompressSync`
 * 4. 按顺序拼接
 *
 * ## 实测验证（2026-11-08）
 *
 * 与 Python 的 `compression.zstd.decompress()`（它能一次解全部帧）逐字节对照：
 *
 * | 文件大小 | Python 解出 | 本模块解出 | 结果 |
 * |---|---:|---:|:---:|
 * | 0 KB | 2,809 | 2,809 | ✓ |
 * | 190 KB | 626,501 | 626,501 | ✓ |
 * | 479 KB | 1,849,220 | 1,849,220 | ✓ |
 * | 1,370 KB | 5,545,384 | 5,545,384 | ✓ |
 * | 10,370 KB | 33,011,717 | 33,011,717 | ✓ |
 *
 * 5/5 精确匹配，解析出的 JSONL 坏行 0。
 *
 * ## 已知限制
 *
 * - **帧魔数在压缩数据内部意外出现的概率极低但不为零**。若出现，切帧会错位，
 *   表现为某一帧解压抛错。当前策略是「抛错的那一帧跳过并记数」，因为：
 *   ① 跳过一帧只丢那一帧的内容，不会毁掉整个文件；
 *   ② 如果整份拒绝，用户就完全读不到这个会话了。
 *   返回结果里带 `skippedFrames`，调用方可以据此决定是否提示用户。
 * - 空文件、非 zstd 文件会抛错，由调用方处理。
 */

import { zstdDecompressSync } from 'node:zlib'

/** zstd 帧魔数：0x28 B5 2F FD（小端序的 0xFD2FB528）。 */
const MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])

/**
 * 找出 buffer 里所有帧魔数的起始偏移。
 *
 * 注意：这是**逐字节扫描**，不依赖 zstd 帧头里的 content-size 字段
 * （那个字段是可选的，DSH 写出来的帧不一定带）。
 *
 * @param {Buffer} buf
 * @returns {number[]} 每个帧的起始偏移，升序
 */
export function findFrameOffsets(buf) {
  const offsets = []
  let i = 0
  while (i <= buf.length - MAGIC.length) {
    if (
      buf[i] === MAGIC[0] &&
      buf[i + 1] === MAGIC[1] &&
      buf[i + 2] === MAGIC[2] &&
      buf[i + 3] === MAGIC[3]
    ) {
      offsets.push(i)
      i += MAGIC.length
    } else {
      i += 1
    }
  }
  return offsets
}

/**
 * 读取一个 zstd 帧头里**显式声明**的 contentSize。
 *
 * 为什么需要它（T9/T11 实测）：DSH 写入方会主动写出「帧头声明 0 字节」的合法空帧
 * （实测三个文件各有 1 帧，帧长 13 字节、desc=0x24 singleSegment=1、declaredContentSize=0）。
 * 这种帧**不是数据丢失**，把它算进 skippedFrames 会让「跳帧总数为 0」这条健康断言误报。
 * 只有「帧头没声明大小 / 声明 > 0，但解压出来是 0 字节」才是真正的静默丢数据。
 *
 * 帧头布局（RFC 8878）：magic(4) | frame_header_descriptor(1) |
 *   [window_descriptor(1) 当 singleSegment=0] | [dict_id(0/1/2/4)] | [frame_content_size(0/1/2/4/8)]
 *
 * @param {Buffer} frame 一帧的原始字节
 * @returns {number|null} 声明的内容大小；帧头不完整/解析不了时返回 null（按「未声明」处理）
 */
export function declaredContentSize(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 5) return null
  const desc = frame[4]
  const singleSegment = (desc >> 5) & 1
  const dictFlag = desc & 3
  const csFlag = desc >> 6
  let p = 5
  if (singleSegment === 0) p += 1 // window descriptor
  p += [0, 1, 2, 4][dictFlag]
  if (singleSegment === 1) {
    // single-segment 时 csFlag=0 表示 1 字节
    const size = [1, 2, 4, 8][csFlag]
    if (p + size > frame.length) return null
    let v = 0
    for (let i = 0; i < size; i++) v += frame[p + i] * Math.pow(256, i)
    return v
  }
  if (csFlag === 0) return null // 未声明
  const size = [0, 2, 4, 8][csFlag]
  if (size === 0 || p + size > frame.length) return null
  let v = 0
  for (let i = 0; i < size; i++) v += frame[p + i] * Math.pow(256, i)
  return v + 256 // csFlag 非 0 时，值要 +256（RFC 8878 规定）
}

/**
 * 解压一个多帧 zstd 文件。
 *
 * @param {Buffer} buf 文件原始字节
 * @param {{ strict?: boolean }} [options]
 *   strict=true 时任何一帧解压失败就整体抛错；默认 false（跳过坏帧）。
 * @returns {{ data: Buffer, frameCount: number, skippedFrames: number[], emptyFrames: number[], truncated: boolean }}
 *   `data` 是拼接后的全部解压内容；解析 JSONL 请自己对 `data` 按 `\n` 切分。
 */
export function decompressMultiFrame(buf, options = {}) {
  const strict = options.strict === true

  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new Error('decompressMultiFrame: 输入为空或不是 Buffer')
  }

  const offsets = findFrameOffsets(buf)
  if (offsets.length === 0) {
    throw new Error('decompressMultiFrame: 没有找到 zstd 帧魔数，这不是 zstd 文件')
  }

  const parts = []
  const skippedFrames = []
  /** 帧头显式声明 0 字节的「合法空帧」下标（不是损失，单独记账便于审计）。 */
  const emptyFrames = []
  let truncated = false

  for (let k = 0; k < offsets.length; k++) {
    const start = offsets[k]
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length
    const frame = buf.subarray(start, end)
    let out
    try {
      out = zstdDecompressSync(frame)
    } catch (err) {
      if (strict) {
        throw new Error(
          `decompressMultiFrame: 第 ${k} 帧解压失败（偏移 ${start}）：${err instanceof Error ? err.message : String(err)}`
        )
      }
      skippedFrames.push(k)
      // 最后一帧失败 = 文件末尾被截断，这在崩溃/断电时很常见
      if (k === offsets.length - 1) truncated = true
      continue
    }
    // ⚠️ 第二条静默降级路径（T9 缺陷 C）：解压**成功**但产出 0 字节。
    //
    //    两种情况必须分开（T11 实测区分）：
    //      a) 帧头**显式声明 0 字节**（declaredContentSize === 0）—— 是写入方主动写的合法空帧，
    //         没有丢失任何数据。实测数百个会话里有极少数这种帧，全被老逻辑误报成「跳帧」。
    //      b) 帧头没声明大小 / 声明 > 0，但解出来 0 字节 —— 这才是真正的静默丢数据。
    //         记录进 skippedFrames；若是最后一帧 ⇒ 文件末尾不完整 ⇒ truncated。
    if (frame.length > 0 && out.length === 0) {
      if (declaredContentSize(frame) === 0) {
        emptyFrames.push(k)   // 合法空帧：单独记账，不算损失
        parts.push(out)
        continue
      }
      if (strict) {
        throw new Error(`decompressMultiFrame: 第 ${k} 帧解出 0 字节（偏移 ${start}）`)
      }
      skippedFrames.push(k)
      if (k === offsets.length - 1) truncated = true
      continue
    }
    parts.push(out)
  }

  if (parts.length === 0) {
    throw new Error('decompressMultiFrame: 全部帧都解压失败')
  }

  return {
    data: Buffer.concat(parts),
    frameCount: offsets.length,
    skippedFrames,
    emptyFrames,
    truncated,
  }
}

/**
 * 解压并切分成 JSONL 行对象。
 *
 * **切行必须用 `bytes.split(b'\n')`**，不能用 `str.splitlines()` ——
 * 后者会在 U+2028（行分隔符）、U+0085（下一行）、U+000B、U+000C 等
 * Unicode 字符处误切，把一条完整 JSON 劈成两半，产生大量假"坏行"。
 * （本项目为此误报过 31 个文件"损坏"，实际全是好文件。）
 *
 * @param {Buffer} buf 文件原始字节
 * @param {{ strict?: boolean }} [options]
 * @returns {{ events: object[], badLines: number, frameCount: number, skippedFrames: number[], emptyFrames: number[], truncated: boolean }}
 */
export function readSessionEvents(buf, options = {}) {
  const { data, frameCount, skippedFrames, emptyFrames, truncated } = decompressMultiFrame(buf, options)

  const events = []
  let badLines = 0
  // 按字节 0x0A 切分，再逐段解码，避免 Unicode 行分隔符误切
  const text = data.toString('utf8')
  for (const rawLine of text.split('\n')) {
    if (rawLine.length === 0) continue
    try {
      events.push(JSON.parse(rawLine))
    } catch {
      badLines += 1
    }
  }

  return { events, badLines, frameCount, skippedFrames, emptyFrames, truncated }
}
