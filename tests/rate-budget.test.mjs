import test from "node:test"
import assert from "node:assert/strict"
import { createRateBudget } from "../src/pacing.mjs"

test("预算：先吃突发，再按每分钟速率排队", async () => {
  let t = 0
  const take = createRateBudget({
    perMinute: 60, // 1 个/秒
    burst: 2,
    now: () => t,
    sleepFn: async (ms) => { t += ms },
  })
  await take("a")
  await take("a")
  assert.equal(t, 0, "突发两个不等待")
  await take("a")
  assert.ok(t >= 1000, `第三个应等约 1 秒，实际 ${t}ms`)
})

test("预算按账号分道：一个账号排队不影响另一个", async () => {
  let t = 0
  const take = createRateBudget({ perMinute: 60, burst: 1, now: () => t, sleepFn: async (ms) => { t += ms } })
  await take("a")
  await take("b")
  assert.equal(t, 0, "b 有自己的令牌，不该等 a")
})
