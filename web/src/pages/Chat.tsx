import { useEffect, useRef, useState } from "react"
import { streamSSE } from "../lib/sse"
import { sendMessage, listConversations, respondPermission } from "../lib/api"
import { Message } from "../components/Message"
import { Sidebar } from "../components/Sidebar"
import { PermissionSheet } from "../components/PermissionSheet"

type Msg = { role: "user" | "assistant" | "system"; text: string }

export function Chat() {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [input, setInput] = useState("")
  const [agentId, setAgentId] = useState<string>("")
  const [convId, setConvId] = useState<string>("")
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [conversations, setConversations] = useState<any[]>([])
  const [pendingPerm, setPendingPerm] = useState<any | null>(null)
  const [sending, setSending] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    listConversations().then(setConversations).catch(() => {})
  }, [])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [msgs])

  useEffect(() => {
    if (!convId) return
    const ctrl = new AbortController()
    streamSSE(`/api/v1/conversations/${convId}/runtime/stream`, (ev) => {
      const text = ev?.text ?? ev?.message ?? ev?.raw
      if (text) setMsgs((m) => [...m, { role: ev?.role ?? "assistant", text: String(text) }])
    }, ctrl.signal).catch(() => {})
    return () => ctrl.abort()
  }, [convId])

  useEffect(() => {
    const ctrl = new AbortController()
    streamSSE("/api/v1/permissions/stream", (ev) => {
      if (ev?.type === "pending" || ev?.status === "pending") setPendingPerm(ev)
      if (ev?.type === "resolved" || ev?.status === "resolved") setPendingPerm(null)
    }, ctrl.signal).catch(() => {})
    return () => ctrl.abort()
  }, [])

  const send = async () => {
    const text = input.trim()
    if (!text || sending) return
    setMsgs((m) => [...m, { role: "user", text }])
    setInput("")
    setSending(true)
    try {
      if (agentId) await sendMessage(agentId, text)
    } catch (e: any) {
      setMsgs((m) => [...m, { role: "system", text: `发送失败: ${e.message}` }])
    } finally {
      setSending(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  return (
    <div className="flex h-full flex-col bg-bg text-gray-100">
      {/* Top bar */}
      <header className="flex items-center justify-between border-b border-border bg-bg/80 backdrop-blur px-4 py-3">
        <button
          onClick={() => setSidebarOpen(true)}
          className="rounded-lg p-2 hover:bg-surface2 transition"
          aria-label="菜单"
        >
          <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <h1 className="text-sm font-semibold text-gray-200">
          {convId ? `对话 ${convId.slice(0, 8)}` : "Ergatai"}
        </h1>
        <button
          onClick={() => { setMsgs([]); setConvId("") }}
          className="rounded-lg p-2 hover:bg-surface2 transition"
          aria-label="新对话"
        >
          <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
        </button>
      </header>

      {/* Messages */}
      <main className="flex-1 overflow-y-auto px-4 py-6">
        {msgs.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="mb-4 text-4xl">🤖</div>
            <h2 className="text-xl font-semibold text-gray-100">Ergatai</h2>
            <p className="mt-2 text-sm text-muted">多智能体协作助手，开始对话吧</p>
          </div>
        )}
        {msgs.map((m, i) => (
          <Message key={i} role={m.role} text={m.text} />
        ))}
        {sending && (
          <div className="flex justify-start mb-4">
            <div className="rounded-2xl rounded-bl-sm bg-surface2 px-4 py-3">
              <div className="flex gap-1">
                <span className="h-2 w-2 animate-bounce rounded-full bg-muted" style={{ animationDelay: "0ms" }} />
                <span className="h-2 w-2 animate-bounce rounded-full bg-muted" style={{ animationDelay: "150ms" }} />
                <span className="h-2 w-2 animate-bounce rounded-full bg-muted" style={{ animationDelay: "300ms" }} />
              </div>
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </main>

      {/* Input */}
      <footer className="border-t border-border bg-bg px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-border bg-surface px-3 py-2 focus-within:border-accent transition">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="发送消息…"
            rows={1}
            className="flex-1 resize-none bg-transparent text-sm text-gray-100 placeholder-muted outline-none"
            style={{ maxHeight: 120 }}
          />
          <button
            onClick={send}
            disabled={!input.trim() || sending}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-white disabled:opacity-40 transition hover:opacity-90"
            aria-label="发送"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 12h14M12 5l7 7-7 7" />
            </svg>
          </button>
        </div>
        <p className="mt-2 text-center text-xs text-muted">Enter 发送，Shift+Enter 换行</p>
      </footer>

      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        conversations={conversations}
        onSelect={(c) => { setConvId(c.id); setAgentId(c.agent_id ?? c.agentId ?? agentId) }}
        onNew={() => { setMsgs([]); setConvId("") }}
      />

      <PermissionSheet
        perm={pendingPerm}
        onAllow={async () => { if (pendingPerm) { await respondPermission(pendingPerm.id, "allow"); setPendingPerm(null) } }}
        onReject={async () => { if (pendingPerm) { await respondPermission(pendingPerm.id, "reject"); setPendingPerm(null) } }}
      />
    </div>
  )
}
