import { getApiUrl, getToken } from "./api"

// Read an SSE stream with Bearer auth (EventSource cannot set headers).
export async function streamSSE(
  path: string,
  onEvent: (ev: any) => void,
  signal?: AbortSignal,
  params?: Record<string, string>,
) {
  const url = new URL(`${getApiUrl()}${path}`)
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${getToken()}`, Accept: "text/event-stream" },
    signal,
  })
  if (!res.ok || !res.body) throw new Error(`sse ${res.status}`)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const chunk = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const dataLine = chunk.split("\n").find((l) => l.startsWith("data:"))
      if (dataLine) {
        const raw = dataLine.slice(5).trim()
        if (raw && raw !== "[DONE]") {
          try {
            onEvent(JSON.parse(raw))
          } catch {
            onEvent({ raw })
          }
        }
      }
    }
  }
}
