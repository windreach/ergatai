import i18n from "@/lib/i18n"
"use client"

import { useCallback, useMemo, useState } from "react"
import { useAtom } from "jotai"
import { Bot, KeyRound, Loader2, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { trpc } from "@/lib/trpc"
import {
  type AgentProfileWithStatus,
  type AgentRegistration,
  getAgentProfileName,
  getCoreAgentDisplayName,
} from "../lib/agent-contract-api"
import { registeredAgentsAtom } from "../atoms"
import { AddAgentDialog } from "./add-agent-dialog"
import { AgentAvatar } from "./agent-avatar"

interface ManageAgentsAgentSectionProps {
  /** Installed backend profiles; the source of truth for agents in chats. */
  profiles: AgentProfileWithStatus[]
  isLoading: boolean
  /** Switch to the Providers section focused on this profile. */
  onManageProviders: (profileName: string) => void
}

/**
 * One card in the Agent section.
 *
 * `backendProfileIds` carries every backend row that shares this profile name.
 * Legacy databases can contain duplicate registrations for the same name, and
 * deleting the card must remove all of them instead of leaving a clone behind.
 */
interface AgentCard {
  key: string
  backendProfileIds: string[]
  profileName: string
  name: string
  runtimeId: string
  startupCommand: string
  avatarUrl?: string
}

export function ManageAgentsAgentSection({
  profiles = [],
  isLoading,
  onManageProviders,
}: ManageAgentsAgentSectionProps) {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [registeredAgents, setRegisteredAgents] = useAtom(registeredAgentsAtom)
  const utils = trpc.useUtils()

  const agentCards = useMemo(() => {
    // Local registrations only provide display overrides (name / avatar /
    // runtime). The backend profile list decides which agents exist.
    const registrationsByName = new Map<string, AgentRegistration>()
    for (const registration of registeredAgents) {
      const profileName = getAgentProfileName(registration)
      if (!registrationsByName.has(profileName)) {
        registrationsByName.set(profileName, registration)
      }
    }

    const cards: AgentCard[] = []
    const cardsByName = new Map<string, AgentCard>()

    for (const profile of profiles) {
      if (!profile.installed) continue
      const registration = registrationsByName.get(profile.name)
      const existing = cardsByName.get(profile.name)
      if (existing) {
        existing.backendProfileIds.push(profile.id)
        continue
      }

      const card: AgentCard = {
        key: profile.name,
        backendProfileIds: [profile.id],
        profileName: profile.name,
        name:
          registration?.name ||
          getCoreAgentDisplayName(profile.name) ||
          profile.name,
        runtimeId: registration?.runtimeId || profile.name,
        startupCommand: profile.command,
        avatarUrl: registration?.avatarUrl ?? profile.avatar_url ?? undefined,
      }
      cardsByName.set(profile.name, card)
      cards.push(card)
    }

    // Keep local-only registrations visible (for example a profile the backend
    // has not reported yet) instead of silently dropping them.
    for (const registration of registeredAgents) {
      const profileName = getAgentProfileName(registration)
      if (cardsByName.has(profileName)) continue

      const card: AgentCard = {
        key: profileName,
        backendProfileIds: [],
        profileName,
        name:
          registration.name ||
          getCoreAgentDisplayName(profileName) ||
          profileName,
        runtimeId: registration.runtimeId || profileName,
        startupCommand: registration.startupCommand,
        avatarUrl: registration.avatarUrl,
      }
      cardsByName.set(profileName, card)
      cards.push(card)
    }

    return cards
  }, [profiles, registeredAgents])

  const handleCreateAgent = useCallback(
    (agent: AgentRegistration) => {
      setRegisteredAgents((current) => [...current, agent])
      void utils.ergatai.listProfilesWithStatus.invalidate()
      toast.success(i18n.t("{{name}} registered", { name: agent.name }))
    },
    [setRegisteredAgents, utils.ergatai.listProfilesWithStatus],
  )

  const deleteProfileMutation = trpc.ergatai.deleteProfile.useMutation({
    onError: (error) => {
      toast.error(i18n.t("Failed to delete from backend"), {
        description: error.message,
      })
    },
    onSettled: () => {
      void utils.ergatai.listProfilesWithStatus.invalidate()
    },
  })

  const handleDeleteRegistration = useCallback(
    async (card: AgentCard) => {
      try {
        // Remove every backend row for this profile name so legacy duplicate
        // registrations cannot resurface the card.
        for (const id of card.backendProfileIds) {
          await deleteProfileMutation.mutateAsync({ id })
        }
        setRegisteredAgents((current) =>
          current.filter(
            (registration) =>
              getAgentProfileName(registration) !== card.profileName,
          ),
        )
        toast.success(
          i18n.t("{{name}} registration removed", { name: card.name }),
        )
      } catch {
        toast.error(i18n.t("Failed to delete {{name}}", { name: card.name }), {
          description: i18n.t(
            "The registration was not removed. Please try again.",
          ),
        })
      }
    },
    [deleteProfileMutation, setRegisteredAgents],
  )

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">
            {i18n.t("Registered agents")}
          </h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {i18n.t(
              "Agents available in chats. Add a custom runtime or manage provider connections.",
            )}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={() => setDialogOpen(true)}
        >
          <Plus className="mr-1 h-3.5 w-3.5" />
          {i18n.t("Add Agent")}
        </Button>
      </div>

      {isLoading && agentCards.length === 0 ? (
        <div className="flex items-center justify-center py-10">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          <span className="ml-2 text-sm text-muted-foreground">
            {i18n.t("Loading agents...")}
          </span>
        </div>
      ) : agentCards.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border px-6 py-12 text-center">
          <Bot className="h-6 w-6 text-muted-foreground/60" />
          <p className="text-sm font-medium text-foreground">
            {i18n.t("No agents registered yet")}
          </p>
          <p className="max-w-sm text-xs leading-5 text-muted-foreground">
            {i18n.t(
              "Install an agent from the Install Agent section, or add a custom runtime.",
            )}
          </p>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {agentCards.map((agent) => {
            const displayName =
              getCoreAgentDisplayName(agent.runtimeId) ?? agent.runtimeId

            return (
              <article
                key={agent.key}
                className="flex min-h-[132px] flex-col justify-between rounded-xl border border-border/60 bg-muted/10 p-3.5 transition-shadow duration-150 hover:shadow-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <AgentAvatar
                    runtimeId={agent.runtimeId}
                    avatarUrl={agent.avatarUrl}
                  />
                  <div className="flex items-center gap-1">
                    <Badge variant="outline" className="text-[10px] font-medium">
                      {displayName}
                    </Badge>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 text-muted-foreground hover:text-foreground"
                      onClick={() => onManageProviders(agent.profileName)}
                      title={i18n.t("Manage providers")}
                      aria-label={i18n.t(
                        "Manage providers for {{name}}",
                        { name: agent.name },
                      )}
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 text-muted-foreground hover:text-destructive"
                      disabled={deleteProfileMutation.isPending}
                      onClick={() => void handleDeleteRegistration(agent)}
                      title={i18n.t(
                        "Delete registration only; the runtime binary remains installed",
                      )}
                      aria-label={i18n.t(
                        "Delete registration for {{name}}",
                        { name: agent.name },
                      )}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="mt-3 min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {agent.name}
                  </p>
                  <p
                    className="truncate font-mono text-[11px] text-muted-foreground"
                    title={agent.startupCommand}
                  >
                    {agent.startupCommand}
                  </p>
                </div>
              </article>
            )
          })}
        </div>
      )}

      <AddAgentDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onCreateAgent={handleCreateAgent}
      />
    </div>
  )
}
