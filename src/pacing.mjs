// src/pacing.mjs —— 出站节奏器 + 429 冷却（Loomy 版）
//
// 为什么需要：官方客户端是**单进程单会话**，请求天然「一问一答」；
// 而 magpie 会并发派发（多 Agent、多模型同时打同一个账号），瞬间并发在上游
// 调度器（`provider_name: iflytek-spark-loomy-2`）眼里就是「按不住」。
//
// ── 压测实录（2026-12-10 ~ 11 凌晨，10 个真实账号，同一 IP）──────────────
//
// 测了四轮，前三轮都是错的，结论来自第四轮：
//
//   ① 多账号混测（每档换号）→ 结果非单调（200ms 全过、400/600/800 全挂）。
//      错因：账号之间权限不同（3 个新号只有 spark-x2.6-low），账号方差盖过间隔。
//   ② 按间隔聚合（每档 3 个号 × 4 次）→ 0ms 8%、1000ms 67%、1500ms 50%。
//      错因：连打会累积冷却，前一组污染后一组。
//   ③ 单账号 + 每档洗脱 60s → 600ms 8/8、1500ms 第 1 次就挂。
//      错因：洗脱不够（实测撞 429 后要 **83 秒**才恢复），且上游有 503 瞬时容量问题。
//   ④ **单账号 + 每档洗脱 100s + net 自动重试 + 12 连发**（下面这张表才是结论）
//
//     600ms  10 连发: 4/10   (429×4)          ← 明显不够
//     600ms  12 连发: 9/12   (429×0, net×3)
//     700ms  12 连发: 11/12  (429×1)
//     750ms  10 连发: 10/10  (429×0)
//     800ms  12 连发: 8/12   (429×3)          ← 非单调：上游是令牌桶，不是固定速率
//     900ms   5 连发: 5/5    (429×0)
//     900ms  10 连发: 9/10   (429×0, net×1)
//     900ms  12 连发: 12/12  (429×0)
//     900ms  12 连发: 11/12  (429×0, 503×1)
//     1050ms 10 连发: 10/10  (429×0)
//     1200ms  5 连发: 5/5    (429×0)
//
//   ⇒ **900ms 是观测到的第一个「多轮 0×429」的档位**（累计 39 次请求，0 个 429）。
//     800ms 反而撞 3 个 429 —— 上游按**令牌桶**补桶，不是固定最低速率，
//     所以「某档刚好过」不代表能压低；900ms 留的是桶意外空掉时的余量。
//
//   另有一条同样重要的结论：**撞 429 后要 83 秒才恢复**（实测 1 次，从 429 到
//   第一个 200）。所以冷却默认值取 90 秒，而不是 30 秒 —— 短了等于白撞。
//
// ── 三件事，都不改请求内容 ────────────────────────────────────────────
//
//   ① 串行：同一账号同时只有一个请求在飞；
//   ② 最小间隔：两次请求之间至少 gapMs；
//   ③ 抖动：再加 0~jitterMs 随机延迟 —— 固定间隔本身就是机器指纹。
//
// 按 key（账号）分组而不是全局：不同账号互相不该排队。

const DEFAULT_GAP_MS = 900
const DEFAULT_JITTER_MS = 300

/**
 * @param {{ gapMs?: number, jitterMs?: number }} [options]
 * @returns {<T>(key: string, fn: () => Promise<T> | T) => Promise<T>}
 */
export function createPacer({ gapMs = DEFAULT_GAP_MS, jitterMs = DEFAULT_JITTER_MS } = {}) {
  if (!Number.isFinite(gapMs) || gapMs < 0) throw new TypeError("createPacer: gapMs 必须是非负数字")
  if (!Number.isFinite(jitterMs) || jitterMs < 0) throw new TypeError("createPacer: jitterMs 必须是非负数字")

  const lanes = new Map()

  return function pace(key, fn) {
    if (typeof fn !== "function") throw new TypeError("pace: 第二个参数必须是函数")
    const laneKey = String(key ?? "")
    let lane = lanes.get(laneKey)
    if (!lane) {
      lane = { chain: Promise.resolve(), lastAt: 0 }
      lanes.set(laneKey, lane)
    }

    const run = lane.chain.then(async () => {
      const wait = lane.lastAt + gapMs - Date.now()
      const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      if (jitter > 0) await new Promise((r) => setTimeout(r, jitter))
      lane.lastAt = Date.now()
      return fn()
    })

    // 前一个失败不能卡住后面
    lane.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

/**
 * 429 / 503 冷却表。
 *
 * 撞一次限流后把账号冻结一段时间，期间不再打上游 —— 否则「越限越撞、越撞越限」。
 * 实测上游 429 不带 `Retry-After`，所以按 `fallbackMs` 给一个保守值。
 *
 * @param {{ now?: () => number }} [options]
 */
export function createCooldown({ now = Date.now } = {}) {
  const until = new Map()

  return {
    waitFor(key) {
      const k = String(key ?? "")
      const t = until.get(k)
      if (!t) return 0
      const left = t - now()
      if (left <= 0) {
        until.delete(k)
        return 0
      }
      return left
    },
    hold(key, ms) {
      const k = String(key ?? "")
      const left = Math.max(0, Number(ms) || 0)
      if (left <= 0) return
      const target = now() + left
      // 只延长不缩短
      if (target > (until.get(k) ?? 0)) until.set(k, target)
    },
    clear(key) {
      until.delete(String(key ?? ""))
    },
    get size() {
      return until.size
    },
  }
}

const clampNum = (n, lo, hi) => Math.min(Math.max(n, lo), hi)

/**
 * 从响应读「上游要求的等待秒数」。优先级：
 *   ① 自定义头 `guard-retry-after-ms`（毫秒）—— magpie/上游守卫实际给的就是这个（实测约 20 分钟）；
 *   ② 标准 `Retry-After`（秒数或 HTTP-date）。
 * 都读不到就返回 fallbackSeconds（默认 120s）。
 * ⚠ 这个值要写回响应头的 `Retry-After` 交给宿主，宿主才会按 ~N 分钟冷却账号，
 *   而不是「拿不到时长 → 按到次日重置罚一天」。
 */
export function hostRetryAfterSeconds(response, { fallbackSeconds = 120, maxSeconds = 3600, now = Date.now } = {}) {
  const h = response?.headers
  const guard = h?.get?.("guard-retry-after-ms")?.trim()
  if (guard && /^\d+$/.test(guard)) return clampNum(Math.ceil(Number(guard) / 1000), 1, maxSeconds)
  const raw = h?.get?.("retry-after")?.trim()
  if (raw) {
    if (/^\d+$/.test(raw)) return clampNum(Number(raw), 1, maxSeconds)
    const at = Date.parse(raw)
    if (Number.isFinite(at)) return clampNum(Math.ceil((at - now()) / 1000), 1, maxSeconds)
  }
  return fallbackSeconds
}

/**
 * 内部冷却用的毫秒版（读同一来源，封顶 maxMs 防止一个头把号冻太久）。
 * Loomy 实测 429 到恢复约 83 秒；没有头时默认 90 秒。
 */
export function retryAfterMs(response, { now = Date.now, fallbackMs = 90_000, maxMs = 10 * 60_000 } = {}) {
  const seconds = hostRetryAfterSeconds(response, { fallbackSeconds: fallbackMs / 1000, maxSeconds: maxMs / 1000, now })
  return clampNum(Math.round(seconds * 1000), 0, maxMs)
}

/**
 * 每账号令牌桶预算：每 `perMinute` 次/分钟匀速补桶，最多攒 `burst` 个令牌。
 * 超出的请求自动排队等令牌，削掉 magpie 多 Agent/工具调用造成的短时突发。
 */
export function createRateBudget({
  perMinute = 20,
  burst = 4,
  now = Date.now,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!(perMinute > 0)) throw new TypeError("createRateBudget: perMinute 必须为正数")
  if (!(burst >= 1)) throw new TypeError("createRateBudget: burst 至少为 1")
  const ratePerMs = perMinute / 60_000
  const lanes = new Map()

  return function take(key) {
    const k = String(key ?? "")
    let lane = lanes.get(k)
    if (!lane) {
      lane = { chain: Promise.resolve(), tokens: burst, last: now() }
      lanes.set(k, lane)
    }
    const run = lane.chain.then(async () => {
      const t = now()
      lane.tokens = Math.min(burst, lane.tokens + Math.max(0, t - lane.last) * ratePerMs)
      lane.last = t
      if (lane.tokens >= 1) {
        lane.tokens -= 1
        return
      }
      const needMs = Math.ceil((1 - lane.tokens) / ratePerMs)
      lane.tokens = 0
      lane.last = t + needMs
      await sleepFn(needMs)
    })
    lane.chain = run.catch(() => {})
    return run
  }
}
