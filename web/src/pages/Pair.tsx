import { useState } from "react"
import { setCredentials } from "../lib/api"

export function Pair({ onPaired }: { onPaired: () => void }) {
  const [url, setUrl] = useState("http://127.0.0.1:3000")
  const [token, setToken] = useState("")
  const [err, setErr] = useState("")

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!token.trim()) { setErr("token 不能为空"); return }
    setCredentials(url, token)
    onPaired()
  }

  return (
    <div className="pair">
      <h2>Ergatai 连接</h2>
      <p className="muted">输入电脑上 ergatai-server 的地址与 token（或扫码配对）。</p>
      <form onSubmit={submit}>
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.168.x.x:3000" />
        <input value={token} onChange={(e) => setToken(e.target.value)} placeholder="API token (UUIDv4)" />
        <button type="submit">连接</button>
      </form>
      {err && <p className="muted">{err}</p>}
      <p className="muted">提示：server 需 --host 0.0.0.0 对外暴露；公网请用 TLS + VPN。</p>
    </div>
  )
}
