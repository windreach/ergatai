import i18n from "@/lib/i18n"
import { useCallback, useSyncExternalStore } from "react"

import { trpcClient } from "../../../lib/trpc"
import { createLogger } from "../../../../main/lib/logger"
import {
  applyAgentTerminalExtension,
  clearAgentTerminals,
} from "../../agents"

import {
  readPersistedSequence,
  persistSequence,
  removePersistedSequence,
} from "../../conversation"

export type RuntimeAgentEvent = {
  type: string
  role?: string | null
  message_type?: string | null
  content?: string
  parts?: unknown
  metadata?: unknown
  timestamp_ms?: number
  sender_agent_id?: string | null
  sender_agent_name?: string | null
  delta?: string
  id?: string
  name?: string
  kind?: string
  payload?: unknown
  input?: unknown
  output?: unknown
  locations?: Array<{ path: string; line?: number }>
  title?: string
  subagent_session_id?: string | null
  task?: string
  state?: string
  stop_reason?: string
  message?: string
  attempt?: number
  max_attempts?: number
  delay_ms?: number
  next_retry_at_ms?: number
  message_id?: string | null
  cancelled?: boolean
}

export type ConversationRetryState = {
  attempt: number
  maxAttempts: number
  delayMs: number
  nextRetryAtMs: number
  errorName?: string | null
  message?: string
  messageId?: string | null
}

export type ConversationRuntimeEvent = {
  conversationId: string
  turnId: string
  sequence: number
  timestampMs: number
  event: RuntimeAgentEvent
}

export type ConversationRuntimeState = {
  conversationId: string
  status: "idle" | "streaming" | "completed" | "error"
  connectionStatus: "connecting" | "connected" | "reconnecting" | "stopped"
  epoch?: string
  turnId?: string
  lastSequence: number
  firstSequence?: number
  events: ConversationRuntimeEvent[]
  retry?: ConversationRetryState
  startedAtMs?: number
  updatedAtMs?: number
  error?: string
}

type Listener = (state: ConversationRuntimeState) => void

type RuntimeChannel = {
  state: ConversationRuntimeState
  listeners: Set<Listener>
  unsubscribe?: { unsubscribe: () => void }
  reconnectTimer?: ReturnType<typeof setTimeout>
  stopTimer?: ReturnType<typeof setTimeout>
  retryAttempt: number
  forceSnapshot?: boolean
  /** Events at or below this sequence are replayed history, not live progress. */
  historyUntilSequence?: number
}

const MAX_EVENTS = 5_000
const log = createLogger("ConversationRuntime")
const STOP_DELAY_MS = 30_000
const MAX_RETRY_DELAY_MS = 10_000

// Metadata-only events must never change a turn's lifecycle status. They can
// arrive after a turn has already completed (e.g. a late session title update
// or an agent stderr/status line) and must not flip the conversation back into
// the streaming state.
const NON_STATUS_RUNTIME_EVENTS = new Set([
  "session_title_update",
  "context_usage",
  "status",
])

function isNonStatusRuntimeEvent(type: string): boolean {
  return NON_STATUS_RUNTIME_EVENTS.has(type)
}

/**
 * Resolve the next lifecycle status for one incremental runtime event.
 *
 * `turn_started` and durable starting messages are the only events allowed to
 * reopen a finished turn. A late content/tool/subagent delta that races with
 * `done` belongs to the turn that just finished; treating it as a new turn
 * would leave the UI stuck on "Generating" with no terminal event.
 */
function resolveRuntimeStatusAfterEvent(
  currentStatus: ConversationRuntimeState["status"],
  event: {
    type: string
    stop_reason?: string | null
    role?: string | null
    message_type?: string | null
    cancelled?: boolean
  },
): ConversationRuntimeState["status"] {
  if (event.type === "retry") {
    return event.cancelled ? currentStatus : "streaming"
  }
  if (event.type === "error") return "error"
  if (event.type === "done") {
    return event.stop_reason === "error" ? "error" : "completed"
  }
  if (isNonStatusRuntimeEvent(event.type)) return currentStatus
  if (event.type === "turn_started") return "streaming"
  if (event.type === "conversation_message") {
    const startsWork =
      event.role === "user" ||
      (event.role === "agent" && event.message_type === "request")
    if (startsWork) return "streaming"
    return currentStatus
  }
  if (currentStatus === "completed" || currentStatus === "error") {
    return currentStatus
  }
  return "streaming"
}

const channels = new Map<string, RuntimeChannel>()

function cloneState(channel: RuntimeChannel): ConversationRuntimeState {
  return {
    ...channel.state,
    events: [...channel.state.events],
  }
}

function notify(channel: RuntimeChannel) {
  const state = cloneState(channel)
  for (const listener of channel.listeners) {
    listener(state)
  }
}

export { mergeSnapshot, shouldResnapshot } from "./conversation-runtime-merge"
import {
  mergeSnapshot,
  shouldResnapshot,
} from "./conversation-runtime-merge"

/**
 * Feed agent terminal metadata into the Terminal widget store.
 *
 * The runtime gateway is the active chat's event source, so terminal updates
 * must be consumed here as well as in the chat transport and message pipeline.
 */
function applyTerminalTaskRuntimeEvent(
  conversationId: string,
  event: RuntimeAgentEvent,
  observedAt?: number,
): void {
  if (event.type === "extension_update") {
    applyAgentTerminalExtension(
      conversationId,
      event.kind,
      event.payload,
      observedAt,
    )
  }
}

function connect(conversationId: string) {
  const channel = channels.get(conversationId)
  if (!channel || channel.unsubscribe) return
  const afterSequence = channel.forceSnapshot
    ? undefined
    : channel.state.lastSequence || undefined
  log.debug("connect", { conversationId, afterSequence })

  if (channel.reconnectTimer) {
    clearTimeout(channel.reconnectTimer)
    channel.reconnectTimer = undefined
  }

  channel.state = {
    ...channel.state,
    connectionStatus: "connecting",
  }
  notify(channel)

  channel.unsubscribe = trpcClient.ergatai.subscribeConversationRuntime.subscribe(
    {
      conversationId,
      afterSequence,
    },
    {
      onData: (message) => {
        console.log("[conversation-runtime-gateway] onData", {
          conversationId,
          kind: message.kind,
          ...(message.kind === "event"
            ? { type: message.event.event.type, event: message.event }
            : { status: message.snapshot.status, events: message.snapshot.events.length }),
        })
        if (message.kind === "snapshot") {
          const previous = channel.state
          const reset = shouldResnapshot(previous, message.snapshot)
          const previousLastSequence = previous.lastSequence
          channel.state = mergeSnapshot(conversationId, channel.state, message.snapshot)
          channel.retryAttempt = 0
          channel.forceSnapshot = false
          channel.historyUntilSequence = message.snapshot.lastSequence
          // Runtime sequences are monotonic across turns and backend restarts.
          // Retain terminal cursors too, so reopening a completed conversation
          // requests an empty incremental snapshot instead of all history.
          persistSequence(conversationId, channel.state.lastSequence, "stream")

          // Rebuild terminal tasks from replayable events. A reset replaces the
          // store; otherwise only events past the previous high-water mark are
          // applied so delta payloads are not appended twice.
          if (reset) clearAgentTerminals(conversationId)
          for (const runtimeEvent of message.snapshot.events) {
            if (
              runtimeEvent.conversationId === conversationId &&
              (reset || runtimeEvent.sequence > previousLastSequence)
            ) {
              applyTerminalTaskRuntimeEvent(
                conversationId,
                runtimeEvent.event,
                runtimeEvent.timestampMs,
              )
            }
          }
        } else {
          const event = message.event
          if (event.conversationId !== conversationId) return
          // Replayed history must not flip the live status. A long conversation
          // replays many finished turns, and each turn_started would look streaming.
          const historical = event.sequence <= (channel.historyUntilSequence ?? 0)

          // Retry status is ephemeral and lives outside the replayable turn
          // events. Update it in place so each attempt does not create a new
          // error message.
          if (event.event.type === "retry") {
            if (event.sequence <= channel.state.lastSequence) return
            if (event.sequence > channel.state.lastSequence + 1) {
              channel.forceSnapshot = true
              removePersistedSequence(conversationId, "stream")
              channel.state = {
                ...channel.state,
                connectionStatus: "reconnecting",
                error: i18n.t('Runtime event gap detected'),
              }
              notify(channel)
              reconnect(conversationId, 0)
              return
            }

            if (historical) {
              channel.state = {
                ...channel.state,
                lastSequence: event.sequence,
                updatedAtMs: event.timestampMs,
              }
              notify(channel)
              return
            }

            const retry = event.event
            const nextRetry =
              retry.cancelled || !retry.next_retry_at_ms
                ? undefined
                : {
                    attempt: retry.attempt ?? 1,
                    maxAttempts: retry.max_attempts ?? 20,
                    delayMs: retry.delay_ms ?? 0,
                    nextRetryAtMs:
                      retry.next_retry_at_ms ?? Date.now() + (retry.delay_ms ?? 0),
                    errorName: retry.error_name ?? undefined,
                    message: retry.message,
                    messageId: retry.message_id ?? undefined,
                  }

            channel.state = {
              ...channel.state,
              status: retry.cancelled
                ? channel.state.status === "streaming"
                  ? "error"
                  : channel.state.status
                : "streaming",
              retry: nextRetry,
              lastSequence: event.sequence,
              updatedAtMs: event.timestampMs,
            }
            persistSequence(conversationId, channel.state.lastSequence, "stream")
            notify(channel)
            return
          }

          // Deduplicate before turn changes or terminal side effects. A
          // reconnect can overlap the snapshot high-water mark, and terminal
          // deltas are append-only in the terminal store.
          if (event.sequence <= channel.state.lastSequence) return

          if (event.sequence > channel.state.lastSequence + 1) {
            log.warn("runtime event gap detected", {
              conversationId,
              expected: channel.state.lastSequence + 1,
              received: event.sequence,
            })
            channel.forceSnapshot = true
            removePersistedSequence(conversationId, "stream")
            channel.state = {
              ...channel.state,
              connectionStatus: "reconnecting",
              error: i18n.t('Runtime event gap detected'),
            }
            notify(channel)
            reconnect(conversationId, 0)
            return
          }

          if (event.turnId !== channel.state.turnId) {
            applyTerminalTaskRuntimeEvent(
              conversationId,
              event.event,
              event.timestampMs,
            )
            channel.state = {
              ...channel.state,
              status: historical
                ? channel.state.status
                : resolveRuntimeStatusAfterEvent(channel.state.status, event.event),
              retry:
                event.event.type === "done" && event.event.stop_reason !== "error"
                  ? undefined
                  : channel.state.retry,
              turnId: event.turnId,
              lastSequence: event.sequence,
              events: [event],
              startedAtMs: event.timestampMs,
              updatedAtMs: event.timestampMs,
            }
            persistSequence(conversationId, channel.state.lastSequence, "stream")
            notify(channel)
            return
          }

          applyTerminalTaskRuntimeEvent(
            conversationId,
            event.event,
            event.timestampMs,
          )
          channel.state = {
            ...channel.state,
            status: historical
              ? channel.state.status
              : resolveRuntimeStatusAfterEvent(channel.state.status, event.event),
            retry:
              event.event.type === "done" && event.event.stop_reason !== "error"
                ? undefined
                : channel.state.retry,
            lastSequence: event.sequence,
            events: [...channel.state.events, event].slice(-MAX_EVENTS),
            updatedAtMs: event.timestampMs,
          }
          persistSequence(conversationId, channel.state.lastSequence, "stream")
        }

        notify(channel)
      },
      onError: (error) => {
        channel.state = {
          ...channel.state,
          connectionStatus: "reconnecting",
          error: error instanceof Error ? error.message : i18n.t('Runtime stream failed'),
        }
        notify(channel)
        reconnect(conversationId)
      },
      onComplete: () => {
        // The backend intentionally keeps this stream open across turns, so a
        // complete here means the transport ended and should be retried.
        if (channel.listeners.size > 0) {
          reconnect(conversationId)
        }
      },
    },
  )
}

function reconnect(conversationId: string, attempt?: number) {
  const channel = channels.get(conversationId)
  if (!channel) return
  log.debug("reconnect", { conversationId, attempt: channel.retryAttempt })

  channel.unsubscribe?.unsubscribe()
  channel.unsubscribe = undefined
  channel.retryAttempt = attempt ?? channel.retryAttempt + 1
  const delay = Math.min(1_000 * 2 ** channel.retryAttempt, MAX_RETRY_DELAY_MS)
  if (channel.reconnectTimer) clearTimeout(channel.reconnectTimer)
  channel.reconnectTimer = setTimeout(() => {
    channel.reconnectTimer = undefined
    if (channel.listeners.size > 0) connect(conversationId)
  }, delay)
}

function scheduleStop(conversationId: string) {
  const channel = channels.get(conversationId)
  if (!channel) return
  if (channel.stopTimer) clearTimeout(channel.stopTimer)
  channel.stopTimer = setTimeout(() => {
    channel.stopTimer = undefined
    if (channel.listeners.size > 0) return
    channel.unsubscribe?.unsubscribe()
    channel.unsubscribe = undefined
    if (channel.reconnectTimer) {
      clearTimeout(channel.reconnectTimer)
      channel.reconnectTimer = undefined
    }
    channel.state = {
      ...channel.state,
      connectionStatus: "stopped",
    }
    notify(channel)
    // Drop the channel after it has been idle to avoid unbounded growth
    // across many conversations in long-running sessions.
    channels.delete(conversationId)
  }, STOP_DELAY_MS)
}

export function clearConversationRetry(conversationId: string) {
  const channel = channels.get(conversationId)
  if (!channel || !channel.state.retry) return
  channel.state = {
    ...channel.state,
    retry: undefined,
    status: channel.state.status === "streaming" ? "error" : channel.state.status,
  }
  notify(channel)
}

export function subscribeConversationRuntime(
  conversationId: string,
  listener: Listener,
): () => void {
  let channel = channels.get(conversationId)
  if (!channel) {
    // Restore the backend stream cursor independently from local message
    // ordering so the first connection after a reload is incremental.
    const persistedSequence = readPersistedSequence(conversationId, "stream") ?? 0
    channel = {
      state: {
        conversationId,
        status: "idle",
        connectionStatus: "connecting",
        lastSequence: persistedSequence,
        events: [],
      },
      listeners: new Set(),
      retryAttempt: 0,
    }
    channels.set(conversationId, channel)
  }

  if (channel.stopTimer) {
    clearTimeout(channel.stopTimer)
    channel.stopTimer = undefined
  }
  channel.listeners.add(listener)
  listener(cloneState(channel))
  connect(conversationId)

  return () => {
    const current = channels.get(conversationId)
    if (!current) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) scheduleStop(conversationId)
  }
}

export function getConversationRuntimeState(
  conversationId: string,
): ConversationRuntimeState | undefined {
  return channels.get(conversationId)?.state
}

export function useConversationRuntime(
  conversationId: string | undefined,
  enabled = true,
): ConversationRuntimeState | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled || !conversationId) return () => {}
      return subscribeConversationRuntime(conversationId, onStoreChange)
    },
    [conversationId, enabled],
  )

  const getSnapshot = useCallback(() => {
    if (!enabled || !conversationId) return undefined
    return getConversationRuntimeState(conversationId)
  }, [conversationId, enabled])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}