// 「锁住永久积分」：今日额度见底就拦，绝不让上游静默扣永久积分。
import { test } from "node:test"
import assert from "node:assert/strict"

import { dailyExhausted, exhausted } from "../src/usage.mjs"
import { chatFetch } from "../src/chat.mjs"

const dailyWindow = (consumed, ceiling) => ({
  name: "今日积分",
  used: Math.round((100 * consumed) / ceiling),
  amount: consumed,
  limit: ceiling,
  resetsAt: "2026-12-11T16:05:00.000Z",
})
const permanentWindow = { name: "永久积分", used: 0, aside: true, display: "3000 积分" }

test("dailyExhausted：今日额度见底 ⇒ true（即使还有永久积分）", () => {
  const v = { balance: "3000 积分", windows: [dailyWindow(5000, 5000), permanentWindow] }
  assert.equal(dailyExhausted(v), true)
})

test("dailyExhausted：今日还有额度 ⇒ false", () => {
  const v = { balance: "6000 积分", windows: [dailyWindow(0, 5000), permanentWindow] }
  assert.equal(dailyExhausted(v), false)
})

test("dailyExhausted：今日额度未知（aside，非满额）⇒ false（放行，不挡好号）", () => {
  const v = { balance: "3000 积分", windows: [{ name: "今日积分", used: 0, aside: true }, permanentWindow] }
  assert.equal(dailyExhausted(v), false)
})

test("dailyExhausted：两池皆空合成 used:100 ⇒ true", () => {
  const v = { balance: "0 积分", windows: [{ name: "今日积分", used: 100, display: "积分已耗尽" }] }
  assert.equal(dailyExhausted(v), true)
})

test("对照：普通 exhausted 对「今日见底但永久>0」不拦（证明锁定闸才有用）", () => {
  const v = { balance: "3000 积分", windows: [dailyWindow(5000, 5000), permanentWindow] }
  assert.equal(exhausted(v), false, "普通闸看两池合计，永久>0 时不拦 —— 这正是要锁的原因")
})

test("chatFetch：锁定 + 今日见底 ⇒ 直接 429 锁定文案，不撞上游", async () => {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "spark-x2.6", messages: [] }),
  }
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init,
    credential: { session: "sess" },
    session: "sess",
    usageValue: { balance: "3000 积分", windows: [dailyWindow(5000, 5000), permanentWindow] },
    lockPermanent: true,
  })
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.match(body.error.message, /锁定永久积分/)
  assert.equal(body.error.code, "rate_limited")
})