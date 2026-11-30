import { useState } from "react"
import { setCredentials } from "../lib/api"

export function Pair({ onPaired }: { onPaired: () => void }) {
  const [url, setUrl] = useState("https://3000-agrcw4uuuh7ag74zsh74ejemyy.instabox.tech")
  const [token, setToken] = useState("")
  const [err, setErr] = useState("")

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!token.trim()) { setErr("Token 不能为空"); return }
    setCredentials(url, token)
    onPaired()
  }

  return (
    <div className="flex h-full items-center justify-center bg-bg px-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-accent text-3xl">
            🤖
          </div>
          <h1 className="text-2xl font-bold text-gray-100">Ergatai</h1>
          <p className="mt-2 text-sm text-muted">多智能体协作助手</p>
        </div>
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted">服务器地址</label>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://xxx.instabox.tech"
              className="w-full rounded-xl border border-border bg-surface px-4 py-3 text-sm text-gray-100 placeholder-muted outline-none focus:border-accent transition"
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted">API Token</label>
            <input
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="输入 token"
              className="w-full rounded-xl border border-border bg-surface px-4 py-3 text-sm text-gray-100 placeholder-muted outline-none focus:border-accent transition"
            />
          </div>
          {err && <p className="text-sm text-red-400">{err}</p>}
          <button
            type="submit"
            className="w-full rounded-xl bg-accent py-3 text-sm font-semibold text-white hover:opacity-90 transition"
          >
            连接
          </button>
        </form>
        <p className="mt-6 text-center text-xs text-muted">
          在电脑/box 上启动 ergatai-server 后，填入地址与 token 即可连接
        </p>
      </div>
    </div>
  )
}
