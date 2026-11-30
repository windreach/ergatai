export function Sidebar({
  open,
  onClose,
  conversations,
  onSelect,
  onNew,
}: {
  open: boolean
  onClose: () => void
  conversations: any[]
  onSelect: (c: any) => void
  onNew: () => void
}) {
  if (!open) return null
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <aside className="fixed left-0 top-0 z-50 flex h-full w-[82%] max-w-sm flex-col bg-surface border-r border-border shadow-2xl">
        <div className="flex items-center justify-between px-4 py-4 border-b border-border">
          <span className="font-semibold text-gray-100">对话</span>
          <button
            onClick={onNew}
            className="rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
          >
            + 新对话
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-2">
          {conversations.length === 0 && (
            <p className="px-3 py-6 text-center text-sm text-muted">暂无对话</p>
          )}
          {conversations.map((c) => (
            <button
              key={c.id}
              onClick={() => { onSelect(c); onClose() }}
              className="w-full rounded-lg px-3 py-2.5 text-left text-sm text-gray-200 hover:bg-surface2 transition"
            >
              <div className="truncate font-medium">{c.title || c.name || "未命名"}</div>
              <div className="truncate text-xs text-muted">{c.id?.slice(0, 12)}</div>
            </button>
          ))}
        </div>
        <div className="border-t border-border px-4 py-3 text-xs text-muted">
          Ergatai Mobile
        </div>
      </aside>
    </>
  )
}
