import { useEffect, useRef, useState } from "react"
import { streamSSE } from "../lib/sse"
import { sendMessage, listConversations, listWorkspaces } from "../lib/api"

type Msg = { role: "user" | "assistant" | "system"; text: string }

export function Chat() {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [input, setInput] = useState("")
  const [agentId, setAgentId] = useState<string>("")
  const [convId, setConvId] = useState<string>("")
  const [drawer, setDrawer] = useState<"none" | "workspaces" | "conversations">("none")
  const [workspaces, setWorkspaces] = useState<any[]>([])
  const [conversations, setConversations] = useState<any[]>([])
  const [pendingPerm, setPendingPerm] = useState<any | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    listWorkspaces().then(setWorkspaces).catch(() => {})
    listConversations().then(setConversations).catch(() => {})
  }, [])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [msgs])

  // Subscribe to conversation runtime stream
  useEffect(() => {
    if (!convId) return
    const ctrl = new AbortController()
    streamSSE(`/api/v1/conversations/${convId}/runtime/stream`, (ev) => {
      const text = ev?.text ?? ev?.message ?? ev?.raw
      if (text) setMsgs((m) => [...m, { role: ev?.role ?? "assistant", text: String(text) }])
    }, ctrl.signal).catch(() => {})
    return () => ctrl.abort()
  }, [convId])

  // Subscribe to permission stream (global)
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
    if (!text) return
    setMsgs((m) => [...m, { role: "user", text }])
    setInput("")
    try {
      if (agentId) await sendMessage(agentId, text)
    } catch (e: any) {
      setMsgs((m) => [...m, { role: "system", text: `发送失败: ${e.message}` }])
    }
  }

  return (
    <div className="app">
      <div className="topbar">
        <button onClick={() => setDrawer("workspaces")}>≡ 工作区</button>
        <span className="muted">{convId ? `对话 ${convId.slice(0, 8)}` : "未选择对话"}</span>
        <button onClick={() => setDrawer("conversations")}>对话列表</button>
      </div>

      <div className="chat">
        {msgs.length === 0 && <div className="muted">选择一个对话并开始聊天…</div>}
        {msgs.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>{m.text}</div>
        ))}
        <div ref={bottomRef} />
      </div>

      <div className="inputbar">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
          placeholder="输入消息…"
        />
        <button onClick={send}>发送</button>
      </div>

      {drawer !== "none" && (
        <>
          <div className="overlay" onClick={() => setDrawer("none")} />
          <div className={`drawer ${drawer === "conversations" ? "right" : ""}`}>
            <h3>{drawer === "workspaces" ? "工作区" : "对话"}</h3>
            {(drawer === "workspaces" ? workspaces : conversations).map((it: any) => (
              <div
                key={it.id}
                className="listitem"
                onClick={() => {
                  if (drawer === "conversations") { setConvId(it.id); setAgentId(it.agent_id ?? it.agentId ?? agentId) }
                  setDrawer("none")
                }}
              >
                {it.title || it.name || it.id}
              </div>
            ))}
            {drawer === "workspaces" && (
              <p className="muted">工作区切换需后端支持；当前仅展示。</p>
            )}
          </div>
        </>
      )}

      {pendingPerm && (
        <div className="sheet">
          <h3>权限审批</h3>
          <p>{pendingPerm.tool ?? "工具调用"} · {pendingPerm.path ?? pendingPerm.resource ?? ""}</p>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={async () => { await (await import("../lib/api")).respondPermission(pendingPerm.id, "allow"); setPendingPerm(null) }}>允许</button>
            <button onClick={async () => { await (await import("../lib/api")).respondPermission(pendingPerm.id, "reject"); setPendingPerm(null) }}>拒绝</button>
          </div>
        </div>
      )}
    </div>
  )
}
