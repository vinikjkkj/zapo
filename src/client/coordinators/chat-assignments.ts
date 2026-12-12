import type { WaAppStateMutation, WaAppStateMutationInput } from '@appstate/types'
import { WA_APPSTATE_SCHEMAS } from '@appstate-spec'
import type { WaAgentUpdate, WaBusinessAgent, WaChatAssignmentUpdate } from '@client/types'
import type { Logger } from '@infra/log/types'
import {
    isGroupOrBroadcastJid,
    isLidJid,
    isUserJid,
    parseSignalAddressFromJid,
    toUserJid
} from '@protocol/jid'
import type { WaChatAssignmentStore, WaStoredAgent } from '@store/contracts/appstate.store'
import type { WaContactStore } from '@store/contracts/contact.store'
import { WaChatAssignmentMemoryStore } from '@store/memory/appstate.store'

export interface ChatAssignmentOptions {
    readonly logger: Logger
    readonly assignments?: WaChatAssignmentStore
    readonly contacts?: Pick<WaContactStore, 'getByJid'>
    readonly getAccount?: () => { readonly meJid?: string; readonly meDisplayName?: string } | null
    readonly emitAgent?: (event: WaAgentUpdate) => void
    readonly emitAssignment?: (event: WaChatAssignmentUpdate) => void
}

/** Applies authenticated regular mutations to the session's Business view. */
export class ChatAssignments {
    private readonly store: WaChatAssignmentStore
    private applying: Promise<void> = Promise.resolve()

    public constructor(private readonly options: ChatAssignmentOptions) {
        this.store = options.assignments ?? new WaChatAssignmentMemoryStore()
    }

    /** Preserve oldest-to-newest insertion order, including pending clears. */
    public serialize(): string {
        return JSON.stringify({
            agents: [...this.store.agents.values()],
            chats: [...this.store.chats]
        })
    }

    public restore(data: string): void {
        const view = JSON.parse(data) as { agents: WaStoredAgent[]; chats: [string, string][] }
        this.store.clear()
        for (const agent of view.agents) this.store.setAgent(agent.id, agent)
        for (const [jid, id] of view.chats) this.store.setAssignment(jid, id)
    }

    /** Pending pages must not change visible data before the provider accepts the cursor. */
    public stage(): ChatAssignments {
        const copy = new ChatAssignments({
            logger: this.options.logger,
            contacts: this.options.contacts,
            // The provider sets its own limit, which the saved view must not undercut.
            assignments: new WaChatAssignmentMemoryStore(Number.MAX_SAFE_INTEGER)
        })
        copy.restore(this.serialize())
        return copy
    }

    private display(agent: WaStoredAgent): WaBusinessAgent {
        const account = this.options.getAccount?.()
        const device = account?.meJid ? parseSignalAddressFromJid(account.meJid).device : undefined
        return {
            ...agent,
            name: agent.deviceId === 0 ? account?.meDisplayName || agent.name : agent.name,
            currentDevice: device === agent.deviceId
        }
    }

    public agents(): readonly WaBusinessAgent[] {
        return Array.from(this.store.agents.values(), (agent) => this.display(agent))
    }

    private async addresses(jid: string): Promise<readonly string[]> {
        if (isGroupOrBroadcastJid(jid)) return [jid]
        try {
            const contact = await this.options.contacts?.getByJid(jid)
            const lid = contact?.lid ?? contact?.jid
            const pn =
                contact?.phoneNumber ?? (contact && isUserJid(contact.jid) ? contact.jid : jid)
            if (lid && isLidJid(lid) && isUserJid(pn)) return [toUserJid(lid), toUserJid(pn)]
        } catch {
            this.options.logger.debug('chat assignment alias lookup failed, using the supplied JID')
        }
        return [jid]
    }

    private latest([jid, alias]: readonly string[]): string | undefined {
        const chats = this.store.chats
        if (!alias || !chats.has(alias)) return chats.get(jid)
        if (!chats.has(jid)) return chats.get(alias)
        // Both addresses were written independently before contact sync.
        for (const key of chats.keys()) {
            if (key === jid) return chats.get(alias)
            if (key === alias) return chats.get(jid)
        }
        return undefined
    }

    public async agentFor(jid: string): Promise<WaBusinessAgent | null> {
        const id = this.latest(await this.addresses(jid))
        const agent = id && this.store.agents.get(id)
        return agent ? this.display(agent) : null
    }

    private async resolvedChats(): Promise<Map<string, string>> {
        const chats = new Map<string, string>()
        for (const [key, id] of this.store.chats) {
            const [jid] = await this.addresses(key)
            if (id) chats.set(jid, id)
            else chats.delete(jid)
        }
        return chats
    }

    public async chatsFor(agentId: string): Promise<readonly string[]> {
        if (!this.store.agents.has(agentId)) return []
        const chats: string[] = []
        for (const [jid, id] of await this.resolvedChats()) {
            if (agentId === id) chats.push(jid)
        }
        return chats
    }

    /** Waits for batches in progress, so reads never see a half-rebuilt view. */
    public settled(): Promise<void> {
        return this.applying
    }

    public applyBatch(
        mutations: readonly (WaAppStateMutation | WaAppStateMutationInput)[],
        emitSnapshots: boolean,
        replaced = false
    ): Promise<void> {
        const run = this.applying.then(() => this.applyNow(mutations, emitSnapshots, replaced))
        this.applying = run.catch(() => undefined)
        return run
    }

    private logFailure(error: unknown): void {
        // The sync already advanced. A failing consumer must not cause an upload retry.
        this.options.logger.warn('chat assignment update failed', {
            errorType: error instanceof Error ? error.name : 'unknown'
        })
    }

    private async applyNow(
        mutations: readonly (WaAppStateMutation | WaAppStateMutationInput)[],
        emitSnapshots: boolean,
        replaced: boolean
    ): Promise<void> {
        const previous = replaced
            ? { agents: new Set(this.store.agents.keys()), chats: await this.resolvedChats() }
            : undefined
        if (previous) this.store.clear()
        const { Agent, ChatAssignment } = WA_APPSTATE_SCHEMAS
        for (const mutation of mutations) {
            if (
                mutation.collection !== Agent.collection ||
                (!mutation.index.includes(Agent.name) &&
                    !mutation.index.includes(ChatAssignment.name))
            )
                continue
            try {
                await this.apply(
                    mutation,
                    emitSnapshots || !('source' in mutation) || mutation.source !== 'snapshot',
                    previous
                )
            } catch (error) {
                this.logFailure(error)
            }
        }
        if (previous) {
            for (const agentId of previous.agents) {
                if (this.store.agents.has(agentId)) continue
                try {
                    this.options.emitAgent?.({ agentId, agent: null })
                } catch (error) {
                    this.logFailure(error)
                }
            }
            const current = await this.resolvedChats()
            for (const [chatJid, old] of previous.chats) {
                const id = current.get(chatJid)
                if (id === old) continue
                try {
                    this.options.emitAssignment?.({
                        chatJid,
                        agentId: id && this.store.agents.has(id) ? id : null
                    })
                } catch (error) {
                    this.logFailure(error)
                }
            }
        }
    }

    private async apply(
        mutation: WaAppStateMutation | WaAppStateMutationInput,
        notify: boolean,
        missing?: { agents: Set<string>; chats: Map<string, string> }
    ): Promise<void> {
        const { Agent, ChatAssignment } = WA_APPSTATE_SCHEMAS
        let parts: unknown
        try {
            parts = JSON.parse(mutation.index)
        } catch {
            return
        }
        if (
            !Array.isArray(parts) ||
            parts.length !== 2 ||
            typeof parts[1] !== 'string' ||
            !parts[1]
        )
            return
        const key: string = parts[1]
        if (parts[0] === Agent.name) {
            if (mutation.operation === 'remove') {
                this.store.setAgent(key, null)
                if (notify) {
                    missing?.agents.delete(key)
                    this.options.emitAgent?.({ agentId: key, agent: null })
                }
                return
            }
            const action = mutation.value?.agentAction
            if (!action) return
            const first = !this.store.agents.has(key)
            const agent = {
                id: key,
                name: action.name ?? '',
                deviceId: action.deviceId ?? -1,
                deleted: action.isDeleted ?? false
            }
            this.store.setAgent(key, agent)
            if (notify) {
                this.options.emitAgent?.({ agentId: key, agent: this.display(agent) })
                if (first && this.options.emitAssignment) {
                    for (const chatJid of await this.chatsFor(key)) {
                        missing?.chats.delete(chatJid)
                        this.options.emitAssignment({ chatJid, agentId: key })
                    }
                }
            }
            return
        }
        if (parts[0] !== ChatAssignment.name || mutation.operation !== 'set') return
        const action = mutation.value?.chatAssignment
        if (!action || !(isUserJid(key) || isLidJid(key) || isGroupOrBroadcastJid(key))) return
        if (
            action.deviceAgentId !== null &&
            action.deviceAgentId !== undefined &&
            typeof action.deviceAgentId !== 'string'
        )
            return
        const agentId = action.deviceAgentId || null
        const [chatJid, alias] = await this.addresses(toUserJid(key))
        const previous = this.latest(alias ? [chatJid, alias] : [chatJid]) || null
        if (alias) this.store.setAssignment(alias, null)
        this.store.setAssignment(chatJid, agentId ?? '')
        if (notify && previous !== agentId && (!agentId || this.store.agents.has(agentId))) {
            missing?.chats.delete(chatJid)
            this.options.emitAssignment?.({ chatJid, agentId })
        }
    }
}
