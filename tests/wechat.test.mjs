// Loomy 微信扫码登录：纯函数 + 本地二维码页服务冒烟。
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  POLL_STATUS,
  buildAuthUrl,
  buildQrImageUrl,
  extractUuid,
  fetchQrImage,
  pollOnce,
} from "../src/wechat.mjs"

const SAMPLE_HTML = `<html><img class="js_qrcode_img" src="/connect/qrcode/001ZDsw64Vu7ll2E"/></html>`
const FALLBACK_HTML = `<script>var fordevtool = "https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=4Y0N_jyVQg=="</script>`

test("extractUuid：img src 主路径", () => {
  assert.equal(extractUuid(SAMPLE_HTML), "001ZDsw64Vu7ll2E")
})
test("extractUuid：long-poll 兜底路径（含 base64 补位 =）", () => {
  assert.equal(extractUuid(FALLBACK_HTML), "4Y0N_jyVQg==")
})
test("extractUuid：无 uuid 返回空串", () => {
  assert.equal(extractUuid("<html>nothing</html>"), "")
})
test("buildAuthUrl：带 appid / redirect_uri / #wechat_redirect", () => {
  const u = buildAuthUrl("STATE123")
  assert.match(u, /^https:\/\/open\.weixin\.qq\.com\/connect\/qrconnect\?/)
  assert.match(u, /appid=wx18d60be432287cf8/)
  assert.match(u, /redirect_uri=https%3A%2F%2Floomy\.xunfei\.cn%2Foauth%2Fwechat%2Fcallback/)
  assert.match(u, /scope=snsapi_login/)
  assert.match(u, /#wechat_redirect$/)
})
test("buildQrImageUrl", () => {
  assert.equal(buildQrImageUrl("abcDEF"), "https://open.weixin.qq.com/connect/qrcode/abcDEF")
})

const respond = (body, status = 200) => new Response(body, { status })

test("pollOnce：408 → waiting", async () => {
  const r = await pollOnce("u", "", async () => respond("window.wx_errcode = 408;"))
  assert.equal(r.status, POLL_STATUS.waiting)
})
test("pollOnce：404 → scanned（已扫码待确认，不是成功）", async () => {
  const r = await pollOnce("u", "", async () => respond("window.wx_errcode = 404;"))
  assert.equal(r.status, POLL_STATUS.scanned)
})
test("pollOnce：405 带 code → confirmed", async () => {
  const r = await pollOnce("u", "", async () => respond("window.wx_errcode = 405; window.wx_code = 'WXCODE';"))
  assert.equal(r.status, POLL_STATUS.confirmed)
  assert.equal(r.code, "WXCODE")
})
test("pollOnce：405 不带 code → scanned（绝不拿空 code 去换 session）", async () => {
  const r = await pollOnce("u", "", async () => respond("window.wx_errcode = 405;"))
  assert.equal(r.status, POLL_STATUS.scanned)
  assert.equal(r.code, "")
})
test("pollOnce：403 取消 / 402 失效", async () => {
  assert.equal((await pollOnce("u", "", async () => respond("wx_errcode = 403"))).status, POLL_STATUS.cancelled)
  assert.equal((await pollOnce("u", "", async () => respond("wx_errcode = 402"))).status, POLL_STATUS.expired)
})
test("pollOnce：网络异常 → error（不抛）", async () => {
  const r = await pollOnce("u", "", async () => {
    throw new Error("boom")
  })
  assert.equal(r.status, POLL_STATUS.error)
})

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(400).fill(0)])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(400).fill(0)])

test("fetchQrImage：PNG/JPEG 转 data URL", async () => {
  assert.match(await fetchQrImage("u", async () => new Response(PNG, { status: 200 })), /^data:image\/png;base64,/)
  assert.match(await fetchQrImage("u", async () => new Response(JPEG, { status: 200 })), /^data:image\/jpeg;base64,/)
})
test("fetchQrImage：非图片 / 太短 → 抛错", async () => {
  await assert.rejects(fetchQrImage("u", async () => new Response("<html>err</html>", { status: 200 })))
  await assert.rejects(fetchQrImage("u", async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })))
})

test("本地二维码页服务：GET /wechat/qr 返回内联二维码 HTML", async () => {
  const { startWechatLogin } = await import("../src/wx-login.mjs")
  const fetcher = async (url) => {
    const u = String(url)
    if (u.includes("/connect/qrconnect")) return respond(SAMPLE_HTML)
    if (u.includes("/connect/qrcode/")) return new Response(PNG, { status: 200 })
    throw new Error(`未 mock 的 URL：${u}`)
  }
  const flow = await startWechatLogin({ fetcher, timeoutMs: 5000 })
  try {
    assert.match(flow.loginUrl, /^http:\/\/127\.0\.0\.1:\d+\/wechat\/qr$/)
    const res = await fetch(flow.loginUrl)
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /data:image\/png;base64,/)
    assert.match(html, /微信扫一扫/)
  } finally {
    await flow.close()
  }
})