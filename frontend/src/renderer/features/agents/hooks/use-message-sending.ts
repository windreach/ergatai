import i18n from "@/lib/i18n"
 
import { useEffect, useCallback, useRef } from "react"
import { trpc, trpcClient } from "../../../lib/trpc"
import { toast } from "sonner"
import { useAgentConversationStore } from "../stores/conversation-store"
import { getQueryClient } from "../../../contexts/TRPCProvider"
import { MENTION_PREFIXES } from "../../mentions"
import { utf8ToBase64 } from "../utils/base64"
import { extractAgentMentions } from "../collaboration/implicit-collaboration"
import { getCoreAgentProfileName } from "../lib/agent-contract-api"
import type { CoreAgentOption, SelectedTextContext, DiffTextContext, PastedTextFile, UploadedImage } from "../types"
import type { PendingUserQuestion } from "../atoms"
import type { GroupAgentRuntimeStatuses } from "../collaboration/group-agent-runtime"
import type { Message, MessagePart } from "../stores/message-store"
import type { AgentQueueItem, QueuedFile } from "../lib/queue-utils"
import type { CollaborationSessionDetail, CollaborationContextEvent, SubmitCollaborationInteractionInput, CollaborationInteractionResult } from "../collaboration/collaboration-session-runtime"
import {
  createQueueItem,
  generateQueueId,
  toQueuedImage,
  toQueuedTextContext,
  toQueuedDiffTextContext,
  toQueuedPastedText,
} from "../lib/queue-utils"
import { waitForStreamingReady } from "../utils/stream-utils"
import { buildQuoteMentionToken, buildDiffMentionToken, buildPastedMentionToken } from "../mentions/mentions-utils"
import { clearLoading, loadingConversationsAtom, setLoading } from "../atoms"
import { appStore } from "../../../lib/jotai-store"

const ACKNOWLEDGMENT_TEXT = i18n.t("acknowledgment")

// Collaboration session runtime type (from useCollaborationSession hook)
interface CollaborationSessionRuntime {
  session: CollaborationSessionDetail | null
  events: CollaborationContextEvent[]
  error: string | null
  isSubmitting: boolean
  ensureSession: () => Promise<CollaborationSessionDetail>
  refreshSession: () => Promise<CollaborationSessionDetail | null>
  submitInteraction: (input: SubmitCollaborationInteractionInput) => Promise<CollaborationInteractionResult>
}

interface UseMessageSendingOptions {
  // 会话信息
  conversation: {
    id: string
    parentChatId: string | null
    mode: string
    isArchived: boolean
  }

  // 工作区配置
  workspace: {
    sandboxSetupStatus: string
    isGroupMode: boolean
    teamId: string | null
    projectPath: string | null
    workspaceId: string | null
    provider: string
  }

  // 协作功能
  collaboration: {
    session: CollaborationSessionRuntime | null
    enabled: boolean
    groupAgents: CoreAgentOption[]
  }

  // 输入和附件 refs
  inputRefs: {
    editor: React.RefObject<unknown>
    images: React.RefObject<UploadedImage[]>
    files: React.RefObject<QueuedFile[]>
    textContexts: React.RefObject<SelectedTextContext[]>
    diffTextContexts: React.RefObject<DiffTextContext[]>
    pastedTexts: React.RefObject<PastedTextFile[]>
    fileContents: React.RefObject<Map<string, string>>
    isStreaming: React.RefObject<boolean>
  }

  // 回调函数
  actions: {
    scrollToBottom: () => void
    onRestoreWorkspace?: () => void
    clearAll: () => void
    clearTextContexts: () => void
    clearDiffTextContexts: () => void
    clearPastedTexts: () => void
    clearFileContents: () => void
    clearConversationDraft: (parentChatId: string, conversationId: string) => void
  }

  // 队列管理
  queue: {
    addToQueue: (conversationId: string, item: AgentQueueItem) => void
    popItemFromQueue: (conversationId: string, itemId: string) => Promise<void> | AgentQueueItem | undefined
    removeFromQueue: (conversationId: string, itemId: string) => void
  }

  // 消息处理
  messaging: {
    handleStop: () => Promise<void>
    sendMessageRef: React.RefObject<(message: Message) => Promise<void>>
    setMessages: (messages: Message[] | ((current: Message[]) => Message[])) => void
    setExpiredQuestionsMap: (updater: (current: Map<string, PendingUserQuestion>) => Map<string, PendingUserQuestion>) => void
    setGroupAgentRuntimeStatuses: (chatId: string, statuses: GroupAgentRuntimeStatuses) => void
    trackMessageSent: (data: { workspaceId: string; messageLength: number; mode: string }) => void
    submitImplicitInteraction: (text: string) => void
  }

  // Phase 17: Service-based sending (unified queue system)
  service: {
    send: (parts: MessagePart[]) => Promise<void>
    enqueue: (item: AgentQueueItem) => Promise<void>
    sendQueuedItem: (itemId: string) => Promise<void>
  }
}

export function useMessageSending({
  conversation,
  workspace,
  collaboration,
  inputRefs,
  actions,
  queue,
  messaging,
  service,
}: UseMessageSendingOptions) {
  // Get tRPC utils for optimistic updates
  const utils = trpc.useUtils()
  const utilsRef = useRef(utils)
  // react-doctor-disable-next-line no-ref-current-in-render
  utilsRef.current = utils

  // Refs for handleSend to avoid recreating callback on every messages change
  const conversationModeRef = useRef(conversation.mode)
  // react-doctor-disable-next-line no-ref-current-in-render
  conversationModeRef.current = conversation.mode
  const imagesRefLocal = useRef(inputRefs.images.current)
  // react-doctor-disable-next-line no-ref-current-in-render
  imagesRefLocal.current = inputRefs.images.current
  const filesRefLocal = useRef(inputRefs.files.current)
  // react-doctor-disable-next-line no-ref-current-in-render
  filesRefLocal.current = inputRefs.files.current

  // Refs for callback groups to avoid stale closures and dependency array bloat
  const actionsRef = useRef(actions)
  const messagingRef = useRef(messaging)
  const queueRef = useRef(queue)
  const inputRefsRef = useRef(inputRefs)
  const workspaceRef = useRef(workspace)
  const conversationRef = useRef(conversation)
  const collaborationRef = useRef(collaboration)
  const serviceRef = useRef(service)

  // Sync refs on every render (not in useEffect) so callbacks always have latest values
  // This is the recommended pattern for "latest value" refs
  // react-doctor-disable-next-line no-ref-current-in-render
  actionsRef.current = actions
  // react-doctor-disable-next-line no-ref-current-in-render
  messagingRef.current = messaging
  // react-doctor-disable-next-line no-ref-current-in-render
  queueRef.current = queue
  // react-doctor-disable-next-line no-ref-current-in-render
  inputRefsRef.current = inputRefs
  // react-doctor-disable-next-line no-ref-current-in-render
  workspaceRef.current = workspace
  // react-doctor-disable-next-line no-ref-current-in-render
  conversationRef.current = conversation
  // react-doctor-disable-next-line no-ref-current-in-render
  collaborationRef.current = collaboration
  // react-doctor-disable-next-line no-ref-current-in-render
  serviceRef.current = service

  const handleSend = useCallback(async () => {
    // Block sending while sandbox is still being set up
    if (workspaceRef.current.sandboxSetupStatus !== "ready") {
      console.warn("[ChatSend] Blocked: sandbox is not ready", {
        conversationId: conversationRef.current.id,
        sandboxSetupStatus: workspaceRef.current.sandboxSetupStatus,
      })
      return
    }

    // Clear unknown expired questions when user sends a new message
    messagingRef.current.setExpiredQuestionsMap((current) => {
      if (current.has(conversationRef.current.id)) {
        const newMap = new Map(current)
        newMap.delete(conversationRef.current.id)
        return newMap
      }
      return current
    })

    // Get value from uncontrolled editor
    const inputValue = (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.getValue?.() || ""
    const hasText = inputValue.trim().length > 0
    const currentImages = imagesRefLocal.current
    const currentFiles = filesRefLocal.current
    const currentTextContexts = inputRefsRef.current.textContexts.current
    const currentDiffTextContexts = inputRefsRef.current.diffTextContexts.current
    const currentPastedTexts = inputRefsRef.current.pastedTexts.current
    const hasImages =
      currentImages.filter((img) => !img.isLoading && img.url).length > 0
    const hasFiles =
      currentFiles.filter((file) => !file.isLoading && file.url).length > 0
    const hasTextContexts = currentTextContexts.length > 0
    const hasDiffTextContexts = currentDiffTextContexts.length > 0
    const hasPastedTexts = currentPastedTexts.length > 0

    if (!hasText && !hasImages && !hasFiles && !hasTextContexts && !hasDiffTextContexts && !hasPastedTexts) return

    // If streaming, add to queue instead of sending directly
    if (inputRefsRef.current.isStreaming.current) {
      const queuedImages = currentImages
        .filter((img) => !img.isLoading && img.url)
        .map(toQueuedImage)
      const queuedFiles = currentFiles
        .filter((f) => !f.isLoading && f.url)
      const queuedTextContexts = currentTextContexts.map(toQueuedTextContext)
      const queuedDiffTextContexts = currentDiffTextContexts.map(toQueuedDiffTextContext)
      const queuedPastedTexts = currentPastedTexts.map(toQueuedPastedText)

      const item = createQueueItem(
        generateQueueId(),
        inputValue.trim(),
        queuedImages.length > 0 ? queuedImages : undefined,
        queuedFiles.length > 0 ? queuedFiles : undefined,
        queuedTextContexts.length > 0 ? queuedTextContexts : undefined,
        queuedDiffTextContexts.length > 0 ? queuedDiffTextContexts : undefined,
        queuedPastedTexts.length > 0 ? queuedPastedTexts : undefined,
      )

      // Enqueue via service
      if (serviceRef.current?.enqueue) {
        await serviceRef.current.enqueue(item)
      } else {
        console.error('[MessageSending] Service enqueue is not available')
        toast.error('Message queue service is not available')
        return
      }

      // Clear input and attachments
      (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.clear?.()
      if (conversationRef.current.parentChatId) {
        actionsRef.current.clearConversationDraft(conversationRef.current.parentChatId, conversationRef.current.id)
      }
      actionsRef.current.clearAll()
      actionsRef.current.clearTextContexts()
      actionsRef.current.clearDiffTextContexts()
      actionsRef.current.clearPastedTexts()
      return
    }

    // Auto-restore archived workspace when sending a message
    if (conversationRef.current.isArchived && actionsRef.current.onRestoreWorkspace) {
      actionsRef.current.onRestoreWorkspace()
    }

    const editorValue = ((inputRefsRef.current.editor.current as { getValue?: () => string } | null)?.getValue?.() || "") as string
    let text = ""
    if (typeof editorValue === "string") {
      text = editorValue.trim()
    }

    // Clear editor and draft from localStorage
    (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.clear?.()
    if (conversationRef.current.parentChatId) {
      actionsRef.current.clearConversationDraft(conversationRef.current.parentChatId, conversationRef.current.id)
    }

    // Track message sent
    messagingRef.current.trackMessageSent({
      workspaceId: conversationRef.current.id,
      messageLength: text.length,
      mode: conversationModeRef.current,
    })

    // Build message parts: images first, then files, then text
    // Include base64Data for API transmission
    const parts: MessagePart[] = [
      ...currentImages
        .filter((img) => !img.isLoading && img.url)
        .map((img) => ({
          type: "data-image" as const,
          data: {
            url: img.url,
            mediaType: img.mediaType,
            filename: img.filename,
            base64Data: img.base64Data, // Include base64 data for Claude API
          },
        })),
      ...currentFiles
        .filter((f) => !f.isLoading && f.url && f.base64Data)
        .map((f) => ({
          type: "data-file" as const,
          data: {
            url: f.url,
            mediaType: f.mediaType,
            filename: f.filename,
            size: f.size,
            base64Data: f.base64Data,
          },
        })),
    ]

    // Path-only files (no base64) are sent as path references instead of
    // embedding their contents, so large files do not bloat the message.
    const pathOnlyFiles = currentFiles.filter((f) => !f.isLoading && f.url && f.path && !f.base64Data)
    if (pathOnlyFiles.length > 0) {
      parts.push({
        type: "text" as const,
        text: pathOnlyFiles.map((f) => f.path).join("\\n"),
      })
    }

    // Add text contexts as mention tokens
    let mentionPrefix = ""

    if (currentTextContexts.length > 0 || currentDiffTextContexts.length > 0 || currentPastedTexts.length > 0) {
      const quoteMentions = currentTextContexts.map((tc) => {
        const preview = tc.preview.replace(/[:\[\]]/g, "") // Sanitize preview
        const encodedText = utf8ToBase64(tc.text) // Base64 encode full text
        return buildQuoteMentionToken(preview, encodedText)
      })

      const diffMentions = currentDiffTextContexts.map((dtc) => {
        const preview = dtc.preview.replace(/[:\[\]]/g, "") // Sanitize preview
        const encodedText = utf8ToBase64(dtc.text) // Base64 encode full text
        const lineNum = dtc.lineNumber || 0
        return buildDiffMentionToken(dtc.filePath, lineNum, preview, encodedText)
      })

      // Add pasted text / chat history as mentions (format: prefix:size:preview|filepath)
      // Using | as separator since filepath can contain colons
      const pastedTextMentions = currentPastedTexts.map((pt) => {
        const sanitizedPreview = pt.preview.replace(/[:\[\]|]/g, "")
        const prefix = pt.kind === "chatHistory" ? MENTION_PREFIXES.CHAT_HISTORY : MENTION_PREFIXES.PASTED
        return buildPastedMentionToken(prefix, pt.size, sanitizedPreview, pt.filePath)
      })

      mentionPrefix = [...quoteMentions, ...diffMentions, ...pastedTextMentions].join(" ") + " "
    }

    if (text || mentionPrefix) {
      parts.push({ type: "text", text: mentionPrefix + (text || "") })
    }

    // Add cached file contents as hidden parts (sent to agent but not displayed in UI)
    // These are from dropped text files - content is embedded so agent sees it immediately
    if (inputRefsRef.current.fileContents.current.size > 0) {
      for (const [mentionId, content] of inputRefsRef.current.fileContents.current.entries()) {
        // Extract file path from mentionId (file:local:path or file:external:path)
        const filePath = mentionId.replace(/^file:(local|external):/, "")
        parts.push({
          type: "file-content",
          filePath,
          content,
        })
      }
    }

    if (workspaceRef.current.isGroupMode) {
      const parentChatId = conversationRef.current.parentChatId
      if (!parentChatId) {
        console.warn("[GroupChat] Cannot send message: parentChatId is not set")
        toast.error(i18n.t('Group chat is not initialized'))
        return
      }
      const agentMentionPattern = /@\[agent:([^\]]+)\]/g
      const mentionedAgents = Array.from(
        new Set(
          Array.from<RegExpMatchArray>(text.matchAll(agentMentionPattern)).map(
            (match) => match[1],
          ),
        ),
      )

      if (mentionedAgents.length > 0) {
        const targets = mentionedAgents
          .map(
            (mentionedName) =>
              collaborationRef.current.groupAgents.find(
                (agent) =>
                  agent.name.toLowerCase() === mentionedName.toLowerCase() ||
                  agent.id === mentionedName ||
                  getCoreAgentProfileName(agent) === mentionedName,
              ),
          )
          .filter((agent): agent is CoreAgentOption => Boolean(agent))

        if (targets.length !== mentionedAgents.length) {
          toast.error(i18n.t('One or more mentioned agents are not in this group'))
          return
        }

        const message = text
          .replace(/@\[agent:([^\]]+)\]/g, "")
          .replace(mentionPrefix, "")
          .trim()
        const imageParts = parts.filter(
          (part) => part.type === "data-image" && (part.data as { base64Data?: string } | undefined)?.base64Data,
        )
        const images = imageParts.map((part) => {
          const data = part.data as
            | { base64Data?: string; mediaType?: string; filename?: string }
            | undefined
          return {
            base64Data: data?.base64Data ?? "",
            mediaType: data?.mediaType ?? "",
            filename: data?.filename,
          }
        })
        const groupParts = [
          ...imageParts,
          ...(message ? [{ type: "text", text: message }] : []),
        ]
        const messageId = `group-user-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`
        const acknowledgedMessages: Message[] = targets.map((target, index) => ({
          id: `${messageId}-ack-${target.id}-${index}`,
          role: "assistant",
          metadata: {
            agentId: target.id,
            agentName: target.name,
          },
          parts: [{ type: "text", text: ACKNOWLEDGMENT_TEXT }],
        }))

        messagingRef.current.setGroupAgentRuntimeStatuses(
          parentChatId,
          Object.fromEntries(
            targets.map((target) => [target.id, "running"]),
          ) as GroupAgentRuntimeStatuses,
        )
        messagingRef.current.setMessages((current: Message[]) => [
          ...current,
          { id: messageId, role: "user", parts: groupParts } as Message,
          ...acknowledgedMessages,
        ])
        actionsRef.current.scrollToBottom()

        if (collaborationRef.current.enabled && collaborationRef.current.session) {
          try {
            const sessionResult = await collaborationRef.current.session.submitInteraction({
              text: message,
              kind: "message",
              mentionedAgentIds: targets.map((target) => target.id),
              selectedAgentIds: targets.map((target) => target.id),
              metadata: {
                targetNames: targets.map((target) => target.name),
              },
            })

            if (sessionResult.route === "collaboration") {
              return
            }
          } catch (error) {
            console.warn(
              "[CollaborationSession] Group submission failed; using direct dispatch",
              error,
            )
          }
        }

        messagingRef.current.submitImplicitInteraction(text)

        const correlationId = `group-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`
        const results = await Promise.allSettled(
          targets.map(async (target) => {
            await trpcClient.groupChat.addMember.mutate({
              chatId: parentChatId,
              agentCommand: getCoreAgentProfileName(target),
              agentName: target.name,
              workspaceId: workspaceRef.current.projectPath || undefined,
            })
            await trpcClient.groupChat.sendToAgent.mutate({
              chatId: parentChatId,
              agentCommand: getCoreAgentProfileName(target),
              message,
              correlationId,
              images,
            })
          })
        )
        const failedIndices = results
          .map((r, i) => (r.status === 'rejected' ? i : -1))
          .filter((i) => i !== -1)
        if (failedIndices.length > 0) {
          const failedStatuses = Object.fromEntries(
            failedIndices.map((i) => [targets[i].id, 'failed' as const])
          )
          messagingRef.current.setGroupAgentRuntimeStatuses(parentChatId, failedStatuses as GroupAgentRuntimeStatuses)
          toast.error(i18n.t("Failed to send to {{count}} agent(s)", { count: failedIndices.length }))
        }

        return
      }

      toast.error(i18n.t('Group chat messages must mention an agent'))
      return
    }

    actionsRef.current.clearAll()
    actionsRef.current.clearTextContexts()
    actionsRef.current.clearDiffTextContexts()
    actionsRef.current.clearPastedTexts()
    actionsRef.current.clearFileContents()

    // Optimistic update: immediately update chat's updated_at and resort array for instant sidebar resorting
    // NOTE: agents.getAgentChats procedure was removed; desktop app uses chats.list below instead.

    // Desktop app: Optimistic update for chats.list to update sidebar immediately
    const queryClient = getQueryClient()
    if (queryClient) {
      const now = new Date()
      const queries = queryClient.getQueryCache().getAll()
      const chatsListQuery = queries.find(q =>
        Array.isArray(q.queryKey) &&
        Array.isArray(q.queryKey[0]) &&
        q.queryKey[0][0] === 'chats' &&
        q.queryKey[0][1] === 'list'
      )
      if (chatsListQuery) {
        queryClient.setQueryData(chatsListQuery.queryKey, (old: Array<{ id: string; updatedAt?: string | Date }> | undefined) => {
          if (!old) return old
          // Update the timestamp and sort by updatedAt descending
          const updated = old.map((c) =>
            c.id === conversationRef.current.parentChatId ? { ...c, updatedAt: now } : c,
          )
          return updated.sort(
            (a, b) =>
              new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime(),
          )
        })
      }
    }

    // Optimistically update conversation timestamp to move it to top
    useAgentConversationStore.getState().updateConversationTimestamp(conversationRef.current.id)

    // Enable auto-scroll and immediately scroll to bottom
    actionsRef.current.scrollToBottom()

    console.log("[ChatSend] Sending message", {
      conversationId: conversationRef.current.id,
      textLength: text.length,
      partCount: parts.length,
    })

    if (collaborationRef.current.enabled && collaborationRef.current.session) {
      try {
        const sessionResult = await collaborationRef.current.session.submitInteraction({
          text,
          kind: "message",
          mentionedAgentIds: extractAgentMentions(text),
          metadata: {
            provider: workspaceRef.current.provider,
          },
        })

        if (sessionResult.route === "collaboration") {
          messagingRef.current.setMessages((current: Message[]) => [
            ...current,
            {
              id: `collaboration-user-${Date.now()}-${Math.random()
                .toString(36)
                .slice(2, 8)}`,
              role: "user",
              parts,
            },
          ])
          actionsRef.current.scrollToBottom()
          return
        }
      } catch (error) {
        console.warn(
          "[CollaborationSession] Supervisor submission failed; using lightweight chat",
          error,
        )
      }
    }

    messagingRef.current.submitImplicitInteraction(text)

    // Mark the sidebar as loading immediately. The turn orchestrator also
    // tracks this, but doing it here makes the indicator appear even before
    // the send resolves its adapter/session.
    const sendingConversationId = conversationRef.current.id
    const sendingParentChatId = conversationRef.current.parentChatId
    const setLoadingMarker = (fn: (prev: Map<string, string>) => Map<string, string>) => {
      appStore.set(loadingConversationsAtom, fn(appStore.get(loadingConversationsAtom)))
    }
    if (sendingParentChatId) {
      setLoading(setLoadingMarker, sendingConversationId, sendingParentChatId)
    }

    // Send via service
    try {
      await serviceRef.current!.send(parts)
    } catch (error) {
      if (sendingParentChatId) {
        clearLoading(setLoadingMarker, sendingConversationId)
      }
      (console as any).warn("[ChatSend] Failed to send message:", error)
      (toast as any).error(error instanceof Error ? error.message : i18n.t('Failed to send message'))
      // Restore editor content so the user can retry
      (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.setValue?.(
        mentionPrefix + (text || ""),
      )
    }
  }, [])

  // Queue handlers for sending queued messages
  const handleSendFromQueue = useCallback(async (itemId: string) => {
    try {
      // Stop current stream if streaming
      if (inputRefsRef.current.isStreaming.current) {
        await messagingRef.current.handleStop()
        await waitForStreamingReady(conversationRef.current.id)
      }

      // Send queued item via service
      await serviceRef.current!.sendQueuedItem!(itemId)

      // Track message sent
      messagingRef.current.trackMessageSent({
        workspaceId: conversationRef.current.id,
        messageLength: 0,
        mode: conversationModeRef.current,
      })

      // Update timestamps
      useAgentConversationStore.getState().updateConversationTimestamp(conversationRef.current.id)

      // Enable auto-scroll and immediately scroll to bottom
      actionsRef.current.scrollToBottom()
    } catch (error) {
      console.error("[handleSendFromQueue] Error sending queued message:", error)
    }
  }, [])

  const handleRemoveFromQueue = useCallback((itemId: string) => {
    queueRef.current.removeFromQueue(conversationRef.current.id, itemId)
  }, [])

  // Force send - stop stream and send immediately, bypassing queue (Opt+Enter)
  const handleForceSend = useCallback(async () => {
    // Block sending while sandbox is still being set up
    if (workspaceRef.current.sandboxSetupStatus !== "ready") {
      return
    }

    // Get value from uncontrolled editor
    const inputValue = (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.getValue?.() || ""
    const hasText = inputValue.trim().length > 0
    const currentImages = imagesRefLocal.current
    const currentFiles = filesRefLocal.current
    const hasImages =
      currentImages.filter((img) => !img.isLoading && img.url).length > 0
    const hasFiles =
      currentFiles.filter((file) => !file.isLoading && file.url).length > 0

    if (!hasText && !hasImages && !hasFiles) return

    // Stop current stream if streaming and wait for status to become ready.
    // The server-side save block sets sessionId=null on abort, so the next
    // message starts fresh without needing an explicit cancel mutation.
    if (inputRefsRef.current.isStreaming.current) {
      await messagingRef.current.handleStop()
      await waitForStreamingReady(conversationRef.current.id)
    }

    // Auto-restore archived workspace when sending a message
    if (conversationRef.current.isArchived && actionsRef.current.onRestoreWorkspace) {
      actionsRef.current.onRestoreWorkspace()
    }

    const editorValue = ((inputRefsRef.current.editor.current as { getValue?: () => string } | null)?.getValue?.() || "") as string
    let text = ""
    if (typeof editorValue === "string") {
      text = editorValue.trim()
    }

    // Clear editor and draft from localStorage
    (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.clear?.()
    if (conversationRef.current.parentChatId) {
      actionsRef.current.clearConversationDraft(conversationRef.current.parentChatId, conversationRef.current.id)
    }

    // Track message sent
    messagingRef.current.trackMessageSent({
      workspaceId: conversationRef.current.id,
      messageLength: text.length,
      mode: conversationModeRef.current,
    })

    // Build message parts
    const parts: MessagePart[] = [
      ...currentImages
        .filter((img) => !img.isLoading && img.url)
        .map((img) => ({
          type: "data-image" as const,
          data: {
            url: img.url,
            mediaType: img.mediaType,
            filename: img.filename,
            base64Data: img.base64Data,
          },
        })),
      ...currentFiles
        .filter((f) => !f.isLoading && f.url)
        .map((f) => ({
          type: "data-file" as const,
          data: {
            url: f.url,
            mediaType: f.type,
            filename: f.filename,
            base64Data: f.base64Data,
            size: f.size,
          },
        })),
    ]

    if (text) {
      parts.push({ type: "text", text: text })
    }

    // Clear attachments
    actionsRef.current.clearAll()

    // Update timestamps
    useAgentConversationStore.getState().updateConversationTimestamp(conversationRef.current.id)

    // Force scroll to bottom
    actionsRef.current.scrollToBottom()

    try {
      // Phase 17: Use service.send if provided (unified send)
      if (serviceRef.current) {
        await serviceRef.current.send(parts)
      } else {
        await messagingRef.current.sendMessageRef.current({ id: `msg-${Date.now()}`, role: "user", parts })
      }
    } catch (error) {
      (console as any).warn("[handleForceSend] Error sending message:", error)
      // Restore editor content so the user can retry
      (inputRefsRef.current.editor.current as { getValue?: () => string; clear?: () => void; setValue?: (value: string) => void } | null)?.setValue?.(text)
    }
  }, [])

  return {
    handleSend,
    handleSendFromQueue,
    handleRemoveFromQueue,
    handleForceSend,
  }
}
