// Loomy · 微信扫码登录（纯 HTTP，脱离官方客户端的 will-redirect）
//
// 官方客户端用 Electron `BrowserWindow.will-redirect` 在导航前截获微信 code；
// 那个回调页 https://loomy.xunfei.cn/oauth/wechat/callback 实测 404。本模块改用
// 「纯 HTTP」三步，完全绕开回调页：
//
//   1) GET open.weixin.qq.com/connect/qrconnect?appid=…&redirect_uri=…&state=…
//        → HTML 里内嵌 uuid（正则直接抠，无需执行 JS）
//   2) GET open.weixin.qq.com/connect/qrcode/<uuid>
//        → 二维码图片（实测 JPEG，转 data URL 内联渲染）
//   3) GET long.open.weixin.qq.com/connect/l/qrconnect?uuid=<uuid>[&last=<prev>]
//        → 长轮询状态机（见 POLL_STATUS）
//
// ⚠️ redirect_uri 必须是官方地址：微信校验域名白名单，换成 127.0.0.1 / 任意域名
//    会返回「redirect_uri 参数错误」。它只用于取 uuid，不参与回调（code 从长轮询拿）。

/** 微信开放平台「网站应用」AppID（取自 Loomy 客户端 .env.prod 的 LOOMY_WECHAT_APP_ID）。 */
export const LOOMY_WECHAT_APP_ID = "wx18d60be432287cf8"

/** 官方授权回调地址（域名白名单占位，实际 404，本链路不依赖它可达）。 */
export const LOOMY_WECHAT_REDIRECT_URI = "https://loomy.xunfei.cn/oauth/wechat/callback"

/** 长轮询超时（毫秒）。微信侧约 25 秒无变化才返回，给足余量。 */
export const LOOMY_WECHAT_POLL_TIMEOUT_MS = 40_000

const WECHAT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

const UUID_PATTERN = /^[A-Za-z0-9_\-=+/]{6,64}$/

export const POLL_STATUS = Object.freeze({
  waiting: "waiting", // 408 待扫码
  scanned: "scanned", // 404 已扫码待确认（继续轮询）
  confirmed: "confirmed", // 405 已确认，wx_code 就在这一帧
  cancelled: "cancelled", // 403 用户取消
  expired: "expired", // 402 二维码失效
  error: "error", // 网络/解析异常（继续轮询）
})

export function buildAuthUrl(state) {
  return (
    "https://open.weixin.qq.com/connect/qrconnect" +
    `?appid=${encodeURIComponent(LOOMY_WECHAT_APP_ID)}` +
    `&redirect_uri=${encodeURIComponent(LOOMY_WECHAT_REDIRECT_URI)}` +
    "&response_type=code&scope=snsapi_login" +
    `&state=${encodeURIComponent(state)}#wechat_redirect`
  )
}

export function extractUuid(html) {
  if (typeof html !== "string" || !html) return ""
  const fromImg = html.match(/\/connect\/qrcode\/([A-Za-z0-9_\-=+/]+)/)
  if (fromImg && UUID_PATTERN.test(fromImg[1])) return fromImg[1]
  const fromPoll = html.match(/l\/qrconnect\?uuid=([A-Za-z0-9_\-=+/]+)/)
  if (fromPoll && UUID_PATTERN.test(fromPoll[1])) return fromPoll[1]
  return ""
}

export function buildQrImageUrl(uuid) {
  return `https://open.weixin.qq.com/connect/qrcode/${encodeURIComponent(uuid)}`
}

export async function fetchUuid(state, fetcher = fetch) {
  let res
  try {
    res = await fetcher(buildAuthUrl(state), {
      headers: { "User-Agent": WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`微信授权页拉取失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!res.ok) throw new Error(`微信授权页返回 HTTP ${res.status}`)
  const uuid = extractUuid(await res.text())
  if (!uuid) throw new Error("微信授权页未包含二维码 uuid（页面结构可能已变化）")
  return uuid
}

function detectImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png"
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif"
  return ""
}

export async function fetchQrImage(uuid, fetcher = fetch) {
  let res
  try {
    res = await fetcher(buildQrImageUrl(uuid), {
      headers: { "User-Agent": WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`微信二维码下载失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!res.ok) throw new Error(`微信二维码返回 HTTP ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  const mime = detectImageMime(bytes)
  if (!mime || bytes.length < 200) throw new Error("微信二维码响应不是图片（可能是错误页）")
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`
}

// 状态语义以微信授权页内嵌 JS（switch(window.wx_errcode)）为准：
//   408 待扫码 / 404 已扫码待确认(继续轮询) / 405 已确认(wx_code 就在这帧) / 403 取消 / 402 失效
export async function pollOnce(uuid, lastErrcode, fetcher = fetch) {
  const query =
    `uuid=${encodeURIComponent(uuid)}` +
    (lastErrcode ? `&last=${encodeURIComponent(lastErrcode)}` : "") +
    `&_=${Date.now()}`
  let body
  try {
    const res = await fetcher(`https://long.open.weixin.qq.com/connect/l/qrconnect?${query}`, {
      headers: { "User-Agent": WECHAT_UA, Referer: buildAuthUrl("") },
      signal: AbortSignal.timeout(LOOMY_WECHAT_POLL_TIMEOUT_MS),
    })
    body = await res.text()
  } catch (error) {
    return { status: POLL_STATUS.error, code: "", errcode: error instanceof Error ? error.message : "network" }
  }
  const errcode = (body.match(/wx_errcode\s*=\s*(\d+)/) ?? [])[1] ?? ""
  const code = (body.match(/wx_code\s*=\s*'([^']*)'/) ?? [])[1] ?? ""
  if (errcode === "405") {
    // 405 = 已确认。没带 code 的异常形态保守判 scanned，绝不拿空 code 去换 session。
    return code ? { status: POLL_STATUS.confirmed, code, errcode } : { status: POLL_STATUS.scanned, code: "", errcode }
  }
  if (errcode === "404") return { status: POLL_STATUS.scanned, code: "", errcode }
  if (errcode === "403") return { status: POLL_STATUS.cancelled, code: "", errcode }
  if (errcode === "402") return { status: POLL_STATUS.expired, code: "", errcode }
  return { status: POLL_STATUS.waiting, code: "", errcode }
}