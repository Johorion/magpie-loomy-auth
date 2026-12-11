// Loomy · 微信扫码登录流程（本地服务器承载二维码页 + 轮询 + 绑手机号）
//
// magpie 的登录契约：authorize() 返回 { url, method, instructions, callback, opened }。
// 本模块起一个 127.0.0.1:随机端口 的本地页：
//   GET  /wechat/qr       内联二维码（data URL）+ 前端轮询 + 需时弹绑手机号表单
//   GET  /wechat/poll     转发一次微信长轮询，返回状态
//   POST /wechat/complete 提交微信 code 后的绑定手机号（send_sms / verify_sms）
// 二维码 uuid 由纯 HTTP 拿，微信 code 由长轮询拿，完全绕开那个 404 回调页。

import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"

import { POLL_STATUS, fetchUuid, fetchQrImage, pollOnce } from "./wechat.mjs"
import { bindThirdAccount, bindSkip, bindSendMsg, bindCheckCode } from "./api.mjs"

export const WX_QR_PATH = "/wechat/qr"
export const WX_POLL_PATH = "/wechat/poll"
export const WX_COMPLETE_PATH = "/wechat/complete"
export const WX_LOGIN_TIMEOUT_MS = 5 * 60 * 1000

/** 用系统默认浏览器打开 URL。失败静默（界面还会显示 url 让用户手动打开）。 */
export function openBrowser(url) {
  try {
    const p = process.platform
    const [cmd, args] =
      p === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : p === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]]
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" })
    child.unref?.()
  } catch {
    // 打不开就算了：instructions 里带了 url，用户可以手动打开
  }
}

/**
 * 启动微信扫码登录流程。立即返回 { loginUrl, result, close }，不阻塞。
 * result 在「扫完 + 绑完手机号（或已绑）」时 resolve 为 { session, userid, phone, nickname }。
 */
/** 在指定 host:port 上 listen；失败 reject（调用方据此退回随机端口）。 */
function listenOn(server, port, host) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { server.off("listening", onOk); reject(e) }
    const onOk = () => {
      server.off("error", onErr)
      const a = server.address()
      const p = typeof a === "object" && a ? a.port : 0
      p ? resolve(p) : reject(new Error("微信登录服务器未拿到端口"))
    }
    server.once("error", onErr)
    server.once("listening", onOk)
    server.listen(port, host)
  })
}

/** 从 MAGPIE_PUBLIC_URL / LOOMY_WX_PUBLIC_URL 取主机名（局域网地址）。 */
function publicHostFromEnv() {
  for (const key of ["MAGPIE_PUBLIC_URL", "LOOMY_WX_PUBLIC_URL"]) {
    const raw = process.env[key]
    if (!raw) continue
    try { return new URL(raw).hostname } catch {}
  }
  return "127.0.0.1"
}
export async function startWechatLogin({ fetcher = fetch, timeoutMs = WX_LOGIN_TIMEOUT_MS } = {}) {
  const state = { uuid: "", lastErrcode: "", wechatCode: "", rcode: "", bind: 0, nickname: "", bindMsgid: "" }

  let resolveResult, rejectResult
  const result = new Promise((res, rej) => {
    resolveResult = res
    rejectResult = rej
  })
  result.catch(() => {})
  let settled = false
  const ok = (v) => {
    if (settled) return
    settled = true
    resolveResult(v)
  }
  const err = (e) => {
    if (settled) return
    settled = true
    rejectResult(e)
  }

  // 先取 uuid（失败则整个流程起不来 → 直接抛给 authorize）
  state.uuid = await fetchUuid(randomUUID(), fetcher)

  const server = createServer((req, res) => {
    handle(req, res, { state, fetcher, ok, err }).catch((e) => {
      try {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end(`内部错误：${e?.message ?? e}`)
      } catch {}
    })
  })

  // NAS 上 magpie 跑在容器里，插件本地 127.0.0.1 浏览器根本访问不到；
  // 必须绑 0.0.0.0:已发布端口，并把二维码页地址拼成 NAS 的局域网地址。
  // 约定：读 MAGPIE_PUBLIC_URL（如 http://192.168.5.14:3425）取主机名；
  //      端口读 LOOMY_WX_LOGIN_PORT（默认 4399，docker 已发布 4390-4399）。
  // 本地桌面（无 MAGPIE_PUBLIC_URL）仍走 127.0.0.1 随机端口。
  let behindNas = !!process.env.MAGPIE_PUBLIC_URL
  let listenHost = behindNas ? "0.0.0.0" : "127.0.0.1"
  let listenPort = behindNas ? (Number(process.env.LOOMY_WX_LOGIN_PORT) || 4399) : 0
  let port
  try {
    port = await listenOn(server, listenPort, listenHost)
  } catch {
    behindNas = false
    listenHost = "127.0.0.1"
    port = await listenOn(server, 0, "127.0.0.1")
  }
  const publicHost = behindNas ? publicHostFromEnv() : "127.0.0.1"
  const loginUrl = `http://${publicHost}:${port}${WX_QR_PATH}`

  let closed = false
  const close = () => {
    if (closed) return Promise.resolve()
    closed = true
    return new Promise((resolve) => server.close(() => resolve()))
  }

  const timer = setTimeout(() => err(new Error(`微信登录超时（${Math.round(timeoutMs / 1000)} 秒内未完成）`)), timeoutMs)
  timer.unref?.()
  result.catch(() => {}).finally(() => {
    clearTimeout(timer)
    void close()
  })

  return { loginUrl, result, close }
}

async function handle(req, res, { state, fetcher, ok, err }) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  if (url.pathname === WX_QR_PATH) {
    let qr
    try {
      qr = await fetchQrImage(state.uuid, fetcher)
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" }).end(`<meta charset="utf-8">二维码加载失败：${e?.message ?? e}`)
      return
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(renderPage(qr))
    return
  }

  if (url.pathname === WX_POLL_PATH) {
    if (state.wechatCode) {
      writeJson(res, { status: "confirmed" })
      return
    }
    const polled = await pollOnce(state.uuid, state.lastErrcode, fetcher)
    if (polled.errcode) state.lastErrcode = polled.errcode
    if (polled.status === POLL_STATUS.confirmed && polled.code) {
      state.wechatCode = polled.code
      try {
        const auth = await bindThirdAccount(polled.code, fetcher)
        state.rcode = auth.rcode
        state.bind = auth.bind
        state.nickname = auth.nickname ?? ""
        if (auth.bind === 1) {
          const login = await bindSkip(auth.rcode, fetcher)
          ok({ ...login, phone: "", ...(state.nickname ? { nickname: state.nickname } : {}) })
          writeJson(res, { status: "done", message: "登录成功，可以关闭此页面了" })
          return
        }
        writeJson(res, { status: "need_phone" })
        return
      } catch (e) {
        err(e)
        writeJson(res, { status: "error", message: e instanceof Error ? e.message : String(e) })
        return
      }
    }
    writeJson(res, { status: polled.status })
    return
  }

  if (url.pathname === WX_COMPLETE_PATH && req.method === "POST") {
    const body = await readJson(req)
    const action = typeof body.action === "string" ? body.action : ""
    try {
      if (action === "send_sms") {
        state.bindMsgid = await bindSendMsg(state.rcode, String(body.phone ?? ""), fetcher)
        writeJson(res, { ok: true })
        return
      }
      if (action === "verify_sms") {
        const phone = String(body.phone ?? "")
        const code = String(body.code ?? "")
        const login = await bindCheckCode(state.rcode, code, state.bindMsgid, fetcher)
        ok({ session: login.session, userid: login.userid, phone: login.phone || phone, ...(state.nickname ? { nickname: state.nickname } : {}) })
        writeJson(res, { ok: true, done: true })
        return
      }
      writeJson(res, { ok: false, message: `未知 action: ${action}` })
    } catch (e) {
      writeJson(res, { ok: false, message: e instanceof Error ? e.message : String(e) })
    }
    return
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found")
}

function writeJson(res, payload) {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(payload))
}

async function readJson(req) {
  const chunks = []
  let total = 0
  for await (const c of req) {
    total += c.length
    if (total > 64 * 1024) throw new Error("请求体过大")
    chunks.push(c)
  }
  const text = Buffer.concat(chunks).toString("utf-8")
  if (!text) return {}
  const parsed = JSON.parse(text)
  return typeof parsed === "object" && parsed ? parsed : {}
}

function renderPage(qrDataUrl) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Loomy 微信登录</title>
<style>
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,"Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1f2329}
 .card{background:#fff;border-radius:12px;padding:26px 30px;box-shadow:0 4px 24px rgba(0,0,0,.08);text-align:center;width:320px}
 h1{font-size:17px;margin:0 0 4px}.sub{font-size:13px;color:#8a9099;margin-bottom:16px}
 .qr{width:220px;height:220px;display:block;margin:0 auto;border:1px solid #eceef1;border-radius:8px}
 .status{margin-top:14px;font-size:13px;color:#4e5969;min-height:20px}.status[data-tone=ok]{color:#0f9d58;font-weight:600}
 .status[data-tone=err]{color:#d93026}
 .form{display:none;margin-top:16px;text-align:left}.form[data-show="1"]{display:block}
 label{display:block;font-size:12px;color:#8a9099;margin-bottom:4px}
 input{width:100%;box-sizing:border-box;padding:8px 10px;font-size:14px;margin-bottom:10px;border:1px solid #d9dde3;border-radius:6px}
 button{width:100%;padding:9px;font-size:14px;border:0;border-radius:6px;background:#07c160;color:#fff;cursor:pointer}
 button:disabled{background:#c9cdd4}.row{display:flex;gap:8px}.row input{margin-bottom:10px}.row button{width:auto;white-space:nowrap;padding:8px 12px}
</style></head><body><div class="card">
 <h1>使用微信扫码登录 Loomy</h1><div class="sub">打开微信扫一扫，扫描下方二维码</div>
 <img class="qr" alt="微信登录二维码" src="${qrDataUrl}">
 <div class="status" id="status">等待扫码…</div>
 <div class="form" id="form"><label for="phone">首次使用需绑定手机号</label>
  <div class="row"><input id="phone" type="tel" inputmode="numeric" maxlength="11" placeholder="手机号"><button id="sendBtn" type="button">获取验证码</button></div>
  <input id="code" type="text" inputmode="numeric" maxlength="6" placeholder="短信验证码">
  <button id="verifyBtn" type="button">完成绑定并登录</button>
 </div></div>
<script>(function(){
 var st=document.getElementById('status'),form=document.getElementById('form'),phone=document.getElementById('phone'),code=document.getElementById('code'),sendBtn=document.getElementById('sendBtn'),verifyBtn=document.getElementById('verifyBtn'),stopped=false;
 function set(t,tone){st.textContent=t;if(tone)st.setAttribute('data-tone',tone);else st.removeAttribute('data-tone');}
 function post(p){return window['fetch']('${WX_COMPLETE_PATH}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)}).then(function(r){return r.json()});}
 function poll(){if(stopped)return;window['fetch']('${WX_POLL_PATH}').then(function(r){return r.json()}).then(function(res){
   if(res.status==='done'){stopped=true;set(res.message||'登录成功，可以关闭此页面了','ok');form.setAttribute('data-show','0');return;}
   if(res.status==='need_phone'){stopped=true;set('已扫码，请绑定手机号');form.setAttribute('data-show','1');return;}
   if(res.status==='expired'){stopped=true;set('二维码已失效，请关闭窗口后重试','err');return;}
   if(res.status==='cancelled'){stopped=true;set('你已取消授权，请关闭窗口后重试','err');return;}
   if(res.status==='error'){stopped=true;set(res.message||'微信授权失败','err');return;}
   if(res.status==='scanned')set('已扫码，请在手机上确认');else set('等待扫码…');
   setTimeout(poll,1200);
 }).catch(function(){setTimeout(poll,2000)});}
 sendBtn.addEventListener('click',function(){var p=(phone.value||'').replace(/\\D/g,'');if(p.length!==11){set('请输入 11 位手机号','err');return;}sendBtn.disabled=true;set('正在发送验证码…');
   post({action:'send_sms',phone:p}).then(function(r){set(r.ok?'验证码已发送至 '+p:(r.message||'发送失败'),r.ok?null:'err')}).catch(function(){set('发送失败，请重试','err')}).finally(function(){sendBtn.disabled=false});});
 verifyBtn.addEventListener('click',function(){var p=(phone.value||'').replace(/\\D/g,''),c=(code.value||'').replace(/\\D/g,'');if(p.length!==11){set('请输入 11 位手机号','err');return;}if(!c){set('请输入短信验证码','err');return;}verifyBtn.disabled=true;set('正在完成绑定…');
   post({action:'verify_sms',phone:p,code:c}).then(function(r){if(r.ok&&r.done)set('登录成功，可以关闭此页面了','ok');else set(r.message||'验证码错误，请重试','err')}).catch(function(){set('绑定失败，请重试','err')}).finally(function(){verifyBtn.disabled=false});});
 poll();
})();</script></body></html>`
}