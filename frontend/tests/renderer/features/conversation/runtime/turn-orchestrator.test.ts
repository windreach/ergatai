/**
 * Tests for Turn Orchestrator
 *
 * Tests cover:
 * - Send operation flow
 * - Interrupt support
 * - Queue management
 * - Session state transitions
 * - Error handling
 * - Adapter integration
 */

import { describe, it, expect, beforeEach, vi } from "vitest"

vi.mock("@/features/conversation/runtime/message-correlation-service", () => {
  const correlation = {
    externalMessageId: "msg_1000_000_0001",
    metadata: {
      externalMessageId: "msg_1000_000_0001",
      streamSource: "local-transport",
    },
    transportOverrides: { externalMessageId: "msg_1000_000_0001" },
  }
  const service = {
    allocateExternalMessageId: vi.fn(async () => correlation.externalMessageId),
    createCorrelation: vi.fn(async () => correlation),
    createOptimisticMessage: vi.fn(async (input: any) => ({
      id: input.externalMessageId ?? correlation.externalMessageId,
      role: input.role,
      parts: input.parts,
      metadata: {
        ...input.metadata,
        externalMessageId: input.externalMessageId ?? correlation.externalMessageId,
        streamSource: "local-transport",
      },
    })),
  }
  return {
    getMessageCorrelationService: vi.fn(() => service),
    resetMessageCorrelationService: vi.fn(),
  }
})

// Mock dependencies - these must be defined before imports
vi.mock("@/features/conversation/runtime/conversation-resolver", () => {
  const mockResolve = vi.fn((conv) => Promise.resolve(conv))
  return {
    getConversationResolver: vi.fn(() => ({
      resolve: mockResolve,
    })),
  }
})

vi.mock("@/features/conversation/runtime/agent-runtime-resolver", () => {
  const mockResolve = vi.fn(() =>
    Promise.resolve({
      canStart: true,
      shouldQueue: false,
      reason: null,
    })
  )
  return {
    getAgentRuntimeResolver: vi.fn(() => ({
      resolve: mockResolve,
    })),
  }
})

vi.mock("@/features/conversation/runtime/runtime-session-store", () => {
  const sessions = new Map()
  return {
    getRuntimeSessionStore: vi.fn(() => ({
      ensureSession: vi.fn((id) => {
        if (!sessions.has(id)) {
          sessions.set(id, {
            conversationId: id,
            status: "idle",
            queue: [],
            currentTurnId: null,
            streamingMessageId: null,
          })
        }
        return sessions.get(id)
      }),
      getSession: vi.fn((id) => sessions.get(id) || null),
      setStatus: vi.fn((id, status) => {
        const session = sessions.get(id)
        if (session) session.status = status
      }),
      setCurrentTurnId: vi.fn((id, turnId) => {
        const session = sessions.get(id)
        if (session) session.currentTurnId = turnId
      }),
      getCurrentTurnId: vi.fn((id) => {
        const session = sessions.get(id)
        return session?.currentTurnId || null
      }),
      setStreamingMessageId: vi.fn((id, messageId) => {
        const session = sessions.get(id)
        if (session) session.streamingMessageId = messageId
      }),
      addQueueItem: vi.fn((id, item) => {
        const session = sessions.get(id)
        if (session) session.queue.push(item)
      }),
      removeQueueItem: vi.fn((id, itemId) => {
        const session = sessions.get(id)
        if (session) {
          session.queue = session.queue.filter((i) => i.id !== itemId)
        }
      }),
      setError: vi.fn((id, error) => {
        const session = sessions.get(id)
        if (session) session.error = error
      }),
      subscribe: vi.fn(() => () => {}),
    })),
    resetRuntimeSessionStore: vi.fn(() => {
      sessions.clear()
    }),
  }
})

vi.mock("@/features/conversation/runtime/runtime-adapter", () => ({
  getAdapterRegistry: vi.fn(() => ({
    get: vi.fn(() => ({
      sendMessage: vi.fn(() => Promise.resolve()),
      subscribe: vi.fn(() => () => {}),
    })),
  })),
}))

import {
  getTurnOrchestrator,
  resetTurnOrchestrator,
} from "@/features/conversation/runtime/turn-orchestrator"
import {
  getRuntimeSessionStore,
  resetRuntimeSessionStore,
} from "@/features/conversation/runtime/runtime-session-store"
import { getAdapterRegistry } from "@/features/conversation/runtime/runtime-adapter"
import { getMessageCorrelationService } from "@/features/conversation/runtime/message-correlation-service"
import { loadingConversationsAtom } from "@/features/agents/atoms"
import { useStreamingStatusStore } from "@/features/agents/stores/streaming-status-store"
import { appStore } from "@/lib/jotai-store"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe("TurnOrchestrator", () => {
  beforeEach(() => {
    resetTurnOrchestrator()
    resetRuntimeSessionStore()
    useStreamingStatusStore.getState().clearAllStatuses()
    appStore.set(loadingConversationsAtom, new Map())
    vi.resetAllMocks()
  })

  describe("Singleton Pattern", () => {
    it("should return the same instance on multiple calls", () => {
      const orchestrator1 = getTurnOrchestrator()
      const orchestrator2 = getTurnOrchestrator()

      expect(orchestrator1).toBe(orchestrator2)
    })

    it("should create new instance after reset", () => {
      const orchestrator1 = getTurnOrchestrator()
      resetTurnOrchestrator()
      const orchestrator2 = getTurnOrchestrator()

      expect(orchestrator1).not.toBe(orchestrator2)
    })
  })

  describe("send()", () => {
    it("should resolve conversation", async () => {
      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      }

      await orchestrator.send(input)

      // Should not throw
      expect(orchestrator).toBeDefined()
    })

    it("should return a ticket", async () => {
      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      }

      const ticket = await orchestrator.send(input)

      expect(ticket).toBeDefined()
      expect(ticket.ticketId).toBeDefined()
      expect(ticket.conversationId).toBe("conv-1")
    })

    it("should handle interrupt flag", async () => {
      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Interrupt" }],
        interrupt: true,
      }

      const ticket = await orchestrator.send(input)

      // Should accept interrupt flag
      expect(ticket).toBeDefined()
    })

    it("publishes streaming before runtime resolution finishes", async () => {
      const runtime = deferred<{
        canStart: boolean
        shouldQueue: boolean
        reason: null
      }>()
      const { getAgentRuntimeResolver } = await import(
        "@/features/conversation/runtime/agent-runtime-resolver"
      )
      vi.mocked(getAgentRuntimeResolver).mockReturnValue({
        resolve: vi.fn(() => runtime.promise),
      } as any)

      const conversationId = "conv-runtime-wait"
      const sending = getTurnOrchestrator().send({
        conversation: { conversationId, chatId: "chat-runtime-wait" },
        parts: [{ type: "text", text: "Hello" }],
      })

      await vi.waitFor(() => {
        expect(getRuntimeSessionStore().getSession(conversationId)?.status).toBe(
          "streaming",
        )
      })
      expect(
        useStreamingStatusStore.getState().getStatus(conversationId),
      ).toBe("submitted")

      runtime.resolve({ canStart: true, shouldQueue: false, reason: null })
      await sending
    })

    it("ignores the adapter's stale ready state while message correlation is pending", async () => {
      const correlation = deferred<{
        externalMessageId: string
        metadata: Record<string, unknown>
        transportOverrides: { externalMessageId: string }
      }>()
      const correlationService = getMessageCorrelationService()
      vi.mocked(correlationService.createCorrelation).mockReturnValueOnce(
        correlation.promise,
      )
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({
          sendMessage: vi.fn(async () => undefined),
          subscribe: vi.fn((listener) => {
            listener({
              status: "ready",
              isStreaming: false,
              streamingMessageId: null,
            })
            return () => {}
          }),
        })),
      } as any)

      const conversationId = "conv-correlation-wait"
      const sending = getTurnOrchestrator().send({
        conversation: { conversationId, chatId: "chat-correlation-wait" },
        parts: [{ type: "text", text: "Hello" }],
      })

      await vi.waitFor(() => {
        expect(correlationService.createCorrelation).toHaveBeenCalledTimes(1)
      })
      const session = getRuntimeSessionStore().getSession(conversationId)
      expect(session?.status).toBe("streaming")
      expect(session?.currentTurnId).not.toBeNull()
      expect(
        useStreamingStatusStore.getState().getStatus(conversationId),
      ).toBe("submitted")

      correlation.resolve({
        externalMessageId: "msg_correlation_wait",
        metadata: { externalMessageId: "msg_correlation_wait" },
        transportOverrides: { externalMessageId: "msg_correlation_wait" },
      })
      await sending
    })

    it("keeps streaming while the adapter has not observed an active turn yet", async () => {
      const send = deferred<void>()
      let listener: ((state: {
        status: "ready" | "streaming"
        isStreaming: boolean
        streamingMessageId: string | null
      }) => void) | undefined
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({
          sendMessage: vi.fn(() => send.promise),
          subscribe: vi.fn((nextListener) => {
            listener = nextListener
            return () => {}
          }),
        })),
      } as any)

      const conversationId = "conv-adapter-preparing"
      const sending = getTurnOrchestrator().send({
        conversation: { conversationId, chatId: "chat-adapter-preparing" },
        parts: [{ type: "text", text: "Hello" }],
      })
      await sending
      await vi.waitFor(() => expect(listener).toBeDefined())

      // The adapter can still report its pre-send snapshot while it prepares
      // the optimistic message. That is not a terminal event for this turn.
      listener?.({
        status: "ready",
        isStreaming: false,
        streamingMessageId: null,
      })

      const session = getRuntimeSessionStore().getSession(conversationId)
      expect(session?.status).toBe("streaming")
      expect(session?.currentTurnId).not.toBeNull()

      send.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    it("accepts an adapter terminal state after the adapter has streamed", async () => {
      const send = deferred<void>()
      let listener: ((state: {
        status: "ready" | "streaming"
        isStreaming: boolean
        streamingMessageId: string | null
      }) => void) | undefined
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({
          sendMessage: vi.fn(() => send.promise),
          subscribe: vi.fn((nextListener) => {
            listener = nextListener
            return () => {}
          }),
        })),
      } as any)

      const conversationId = "conv-adapter-terminal"
      const sending = getTurnOrchestrator().send({
        conversation: { conversationId, chatId: "chat-adapter-terminal" },
        parts: [{ type: "text", text: "Hello" }],
      })
      await vi.waitFor(() => expect(listener).toBeDefined())

      listener?.({
        status: "streaming",
        isStreaming: true,
        streamingMessageId: "assistant-1",
      })
      listener?.({
        status: "ready",
        isStreaming: false,
        streamingMessageId: null,
      })

      const session = getRuntimeSessionStore().getSession(conversationId)
      expect(session?.status).toBe("ready")
      expect(session?.currentTurnId).toBeNull()

      send.resolve()
      await sending
    })

    it("keeps the sidebar loading marker until the adapter send settles", async () => {
      let resolveSend!: () => void
      const sendPromise = new Promise<void>((resolve) => {
        resolveSend = resolve
      })
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({
          sendMessage: vi.fn(() => sendPromise),
          subscribe: vi.fn(() => () => {}),
        })),
      } as any)

      const orchestrator = getTurnOrchestrator()
      await orchestrator.send({
        conversation: {
          conversationId: "conv-loading",
          chatId: "chat-loading",
        },
        parts: [{ type: "text", text: "Hello" }],
      })

      expect(appStore.get(loadingConversationsAtom).get("conv-loading")).toBe(
        "chat-loading",
      )

      resolveSend()
      await vi.waitFor(() => {
        expect(appStore.get(loadingConversationsAtom).has("conv-loading")).toBe(
          false,
        )
      })
    })

    it("ignores a stale adapter rejection after a newer turn starts", async () => {
      let rejectSend!: (error: Error) => void
      const sendPromise = new Promise<void>((_resolve, reject) => {
        rejectSend = reject
      })
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({
          sendMessage: vi.fn(() => sendPromise),
          subscribe: vi.fn(() => () => {}),
        })),
      } as any)

      const orchestrator = getTurnOrchestrator()
      const conversationId = "conv-stale-error"
      await orchestrator.send({
        conversation: { conversationId, chatId: "chat-stale-error" },
        parts: [{ type: "text", text: "Old turn" }],
      })

      const sessionStore = getRuntimeSessionStore()
      sessionStore.setCurrentTurnId(conversationId, "turn-new")
      sessionStore.setStatus(conversationId, "streaming")
      rejectSend(new Error("Old turn failed after it was superseded"))
      await new Promise((resolve) => setTimeout(resolve, 0))

      const session = sessionStore.getSession(conversationId)
      expect(session?.currentTurnId).toBe("turn-new")
      expect(session?.status).toBe("streaming")
      expect(session?.error).toBeUndefined()
      expect(appStore.get(loadingConversationsAtom).get(conversationId)).toBe(
        "chat-stale-error",
      )
    })

    it("should generate unique ticket IDs", async () => {
      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      }

      const ticket1 = await orchestrator.send(input)
      const ticket2 = await orchestrator.send(input)

      expect(ticket1.ticketId).not.toBe(ticket2.ticketId)
    })
  })

  describe("sendQueuedItem()", () => {
    it("should throw if session not found", async () => {
      const orchestrator = getTurnOrchestrator()

      await expect(
        orchestrator.sendQueuedItem("non-existent", "queue-1")
      ).rejects.toThrow("Session not found")
    })

    it("should throw if queue item not found", async () => {
      const orchestrator = getTurnOrchestrator()

      // First ensure session exists
      await orchestrator.send({
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      })

      await expect(
        orchestrator.sendQueuedItem("conv-1", "non-existent-queue-id")
      ).rejects.toThrow("Queue item not found")
    })
  })

  describe("Queue Management", () => {
    it("dispatches when the runtime check cannot confirm startability", async () => {
      const { getAgentRuntimeResolver } = await import(
        "@/features/conversation/runtime/agent-runtime-resolver"
      )
      vi.mocked(getAgentRuntimeResolver).mockReturnValue({
        resolve: vi.fn(() =>
          Promise.resolve({
            canStart: false,
            shouldQueue: true,
            reason: "Agent busy",
          })
        ),
      } as any)
      const sendMessage = vi.fn(async () => undefined)
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({ sendMessage, subscribe: vi.fn(() => () => {}) })),
      } as any)

      const ticket = await getTurnOrchestrator().send({
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      })

      expect(ticket.queued).toBe(false)
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it("dispatches a force-send when the runtime check cannot confirm startability", async () => {
      const { getAgentRuntimeResolver } = await import(
        "@/features/conversation/runtime/agent-runtime-resolver"
      )
      vi.mocked(getAgentRuntimeResolver).mockReturnValue({
        resolve: vi.fn(() =>
          Promise.resolve({
            canStart: false,
            shouldQueue: false,
            reason: "Agent busy",
          })
        ),
      } as any)
      const sendMessage = vi.fn(async () => undefined)
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => ({ sendMessage, subscribe: vi.fn(() => () => {}) })),
      } as any)

      const ticket = await getTurnOrchestrator().send({
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
        forceSend: true,
      })

      expect(ticket.queued).toBe(false)
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it("enqueues while another turn is streaming", async () => {
      const sessionStore = getRuntimeSessionStore()
      sessionStore.ensureSession("conv-1")
      sessionStore.setStatus("conv-1", "streaming")
      sessionStore.setCurrentTurnId("conv-1", "turn-existing")

      const ticket = await getTurnOrchestrator().send({
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Queued" }],
      })

      expect(ticket.queued).toBe(true)
      expect(ticket.queueItemId).toBeDefined()
      expect(sessionStore.getSession("conv-1")?.queue).toHaveLength(1)
    })
  })

  describe("Error Handling", () => {
    it("should handle adapter not found", async () => {
      const { getAdapterRegistry } = await import("@/features/conversation/runtime/runtime-adapter")
      vi.mocked(getAdapterRegistry).mockReturnValue({
        get: vi.fn(() => null),
      } as any)

      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      }

      await expect(orchestrator.send(input)).rejects.toThrow(
        "No runtime adapter registered"
      )
    })

    it("should handle conversation resolution failure", async () => {
      const { getConversationResolver } = await import(
        "@/features/conversation/runtime/conversation-resolver"
      )

      // Override mock for this test
      vi.mocked(getConversationResolver).mockReturnValue({
        resolve: vi.fn(() => Promise.reject(new Error("Resolution failed"))),
      } as any)

      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      }

      await expect(orchestrator.send(input)).rejects.toThrow(
        "Resolution failed"
      )
    })
  })

  describe("Orchestrator Interface", () => {
    it("should implement all required methods", () => {
      const orchestrator = getTurnOrchestrator()

      expect(typeof orchestrator.send).toBe("function")
      expect(typeof orchestrator.sendQueuedItem).toBe("function")
    })
  })

  describe("Ticket Generation", () => {
    it("should generate ticket with correct format", async () => {
      const orchestrator = getTurnOrchestrator()
      const input = {
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      }

      const ticket = await orchestrator.send(input)

      expect(ticket.ticketId).toMatch(/^ticket_/)
      expect(ticket.conversationId).toBe("conv-1")
    })

    it("should generate queue item with correct format when queued", async () => {
      const sessionStore = getRuntimeSessionStore()
      sessionStore.ensureSession("conv-1")
      sessionStore.setStatus("conv-1", "streaming")
      sessionStore.setCurrentTurnId("conv-1", "turn-existing")

      const ticket = await getTurnOrchestrator().send({
        conversation: { conversationId: "conv-1" },
        parts: [{ type: "text", text: "Hello" }],
      })

      expect(ticket.queueItemId).toMatch(/^queue_/)
    })
  })
})
