// 429 的等待时长必须回传给宿主：读 guard-retry-after-ms / Retry-After，并在响应上写回 Retry-After。
// 这修的是「一被限流，账号就被按到次日重置、8 个号越用越少」的根因。
import { test } from "node:test"
import assert from "node:assert/strict"

import { hostRetryAfterSeconds, retryAfterMs } from "../src/pacing.mjs"
import { chatFetch } from "../src/chat.mjs"

const hdr = (obj) => new Response("", { status: 429, headers: obj })

test("hostRetryAfterSeconds：优先 guard-retry-after-ms（毫秒→秒，向上取整）", () => {
  assert.equal(hostRetryAfterSeconds(hdr({ "guard-retry-after-ms": "1215768" })), 1216) // ~20.3 分钟
})

test("hostRetryAfterSeconds：无 guard 时用标准 Retry-After 秒数", () => {
  assert.equal(hostRetryAfterSeconds(hdr({ "retry-after": "30" })), 30)
})

test("hostRetryAfterSeconds：Retry-After HTTP-date", () => {
  const now = Date.parse("2026-12-11T12:00:00Z")
  const r = hdr({ "retry-after": "Thu, 11 Dec 2026 12:01:00 GMT" })
  assert.equal(hostRetryAfterSeconds(r, { now: () => now }), 60)
})

test("hostRetryAfterSeconds：都没有 → fallbackSeconds（默认 120）", () => {
  assert.equal(hostRetryAfterSeconds(hdr({})), 120)
})

test("hostRetryAfterSeconds：封顶 maxSeconds，防一个头把号冻太久", () => {
  assert.equal(hostRetryAfterSeconds(hdr({ "guard-retry-after-ms": "999999999" }), { maxSeconds: 3600 }), 3600)
})

test("retryAfterMs：读同一来源，封顶 maxMs（默认 10 分钟）", () => {
  assert.equal(retryAfterMs(hdr({ "guard-retry-after-ms": "1215768" })), 10 * 60_000) // 20.3min 被 10min 封顶
  assert.equal(retryAfterMs(hdr({ "retry-after": "30" })), 30_000)
  assert.equal(retryAfterMs(hdr({})), 90_000)
})

test("chatFetch：上游 429 带 guard-retry-after-ms → 返回的响应带 Retry-After", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: "模型服务当前繁忙" } }), {
      status: 429,
      headers: { "content-type": "application/json", "guard-retry-after-ms": "1215768" },
    })
  try {
    const res = await chatFetch({
      input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "spark-x2.6", messages: [{ role: "user", content: "hi" }] }),
      },
      credential: { session: "retry-after-test-sess" },
      session: "retry-after-test-sess",
      usageValue: undefined,
    })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "1216")
  } finally {
    globalThis.fetch = orig
  }
})