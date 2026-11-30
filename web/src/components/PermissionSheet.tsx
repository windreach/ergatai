export function PermissionSheet({
  perm,
  onAllow,
  onReject,
}: {
  perm: any | null
  onAllow: () => void
  onReject: () => void
}) {
  if (!perm) return null
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" />
      <div className="fixed bottom-0 left-0 right-0 z-50 rounded-t-2xl bg-surface border-t border-border p-5 shadow-2xl animate-slide-up">
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-border" />
        <h3 className="text-base font-semibold text-gray-100">权限审批</h3>
        <p className="mt-1 text-sm text-muted">
          {perm.tool ?? "工具调用"} · {perm.path ?? perm.resource ?? ""}
        </p>
        <div className="mt-4 flex gap-3">
          <button
            onClick={onReject}
            className="flex-1 rounded-xl border border-border bg-surface2 py-3 text-sm font-medium text-gray-200 hover:bg-border transition"
          >
            拒绝
          </button>
          <button
            onClick={onAllow}
            className="flex-1 rounded-xl bg-accent py-3 text-sm font-medium text-white hover:opacity-90 transition"
          >
            允许
          </button>
        </div>
      </div>
    </>
  )
}
