const STORAGE_URL = "ergatai_url"
const STORAGE_TOKEN = "ergatai_token"

export function getApiUrl() {
  return localStorage.getItem(STORAGE_URL) || "http://127.0.0.1:3000"
}
export function getToken() {
  return localStorage.getItem(STORAGE_TOKEN) || ""
}
export function setCredentials(url: string, token: string) {
  localStorage.setItem(STORAGE_URL, url.trim())
  localStorage.setItem(STORAGE_TOKEN, token.trim())
}
export function clearCredentials() {
  localStorage.removeItem(STORAGE_URL)
  localStorage.removeItem(STORAGE_TOKEN)
}
export function isPaired() {
  return !!localStorage.getItem(STORAGE_TOKEN)
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiUrl()}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getToken()}`,
      ...(init?.headers || {}),
    },
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(`${res.status} ${text}`)
  }
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

// ---- endpoints (paths follow docs/architecture.md §3.2) ----
export const listWorkspaces = () => api<any[]>("/api/v1/workspaces")
export const listConversations = () => api<any[]>("/api/v1/conversations")
export const createConversation = (workspaceId: string, title?: string) =>
  api<any>("/api/v1/conversations", {
    method: "POST",
    body: JSON.stringify({ workspace_id: workspaceId, title }),
  })
export const sendMessage = (agentId: string, text: string) =>
  api<any>(`/api/v1/agents/${agentId}/prompt`, {
    method: "POST",
    body: JSON.stringify({ text }),
  })
export const respondPermission = (id: string, decision: "allow" | "reject") =>
  api<any>(`/api/v1/permissions/${id}/respond`, {
    method: "POST",
    body: JSON.stringify({ decision }),
  })
