/**
 * Runtime Sequence Persistence
 *
 * Shared utility for persisting sequence numbers to localStorage.
 *
 * Message ordering and SSE stream resumption use independent counters. They
 * must not share a storage key: a local message sequence can move ahead of the
 * backend stream cursor and cause the next runtime snapshot to skip events.
 */

// ============================================================================
// CONSTANTS - Storage keys for persistence
// ============================================================================

export type RuntimeSequenceStorage = "messages" | "stream"

const SEQUENCE_STORAGE_PREFIXES: Record<RuntimeSequenceStorage, string> = {
  // Preserve the existing key for message-session compatibility.
  messages: "ergatai:runtime:sequence:",
  stream: "ergatai:runtime-stream:sequence:",
}

/**
 * Get localStorage key for a conversation's sequence counter.
 */
function getSequenceStorageKey(
  conversationId: string,
  storage: RuntimeSequenceStorage,
): string {
  return `${SEQUENCE_STORAGE_PREFIXES[storage]}${conversationId}`
}

// ============================================================================
// PERSISTENCE FUNCTIONS
// ============================================================================

/**
 * Safely read runtime sequence from localStorage.
 * Returns null if not found or on error.
 */
export function readPersistedSequence(
  conversationId: string,
  storage: RuntimeSequenceStorage = "messages",
): number | null {
  try {
    // Null guard for conversationId
    if (!conversationId || typeof conversationId !== "string") {
      console.warn("[RuntimeSequencePersistence] Invalid conversationId")
      return null
    }

    const key = getSequenceStorageKey(conversationId, storage)
    const value = localStorage.getItem(key)
    if (value === null || value.trim() === "") return null

    // Use Number() to validate numeric input; sequence numbers must be
    // non-negative integers.
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null
  } catch (error) {
    console.warn("[RuntimeSequencePersistence] Failed to read persisted sequence:", error)
    return null
  }
}

/**
 * Safely write runtime sequence to localStorage.
 */
export function persistSequence(
  conversationId: string,
  sequence: number,
  storage: RuntimeSequenceStorage = "messages",
): void {
  try {
    // Null guard for conversationId
    if (!conversationId || typeof conversationId !== "string") {
      console.warn("[RuntimeSequencePersistence] Invalid conversationId")
      return
    }

    // Integer validation for sequence
    if (!Number.isInteger(sequence) || sequence < 0) {
      console.warn("[RuntimeSequencePersistence] Invalid sequence number:", sequence)
      return
    }

    const key = getSequenceStorageKey(conversationId, storage)
    localStorage.setItem(key, String(sequence))
  } catch (error) {
    console.warn("[RuntimeSequencePersistence] Failed to persist sequence:", error)
  }
}

/**
 * Safely remove runtime sequence from localStorage.
 */
export function removePersistedSequence(
  conversationId: string,
  storage: RuntimeSequenceStorage = "messages",
): void {
  try {
    const key = getSequenceStorageKey(conversationId, storage)
    localStorage.removeItem(key)
  } catch (error) {
    console.warn("[RuntimeSequencePersistence] Failed to remove persisted sequence:", error)
  }
}
