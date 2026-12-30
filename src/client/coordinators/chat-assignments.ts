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
import { toError } from '@util/primitives'

export interface ChatAssignmentOptions {
    readonly logger: Logger
    readonly assignments?: WaChatAssignmentStore
    readonly contacts?: Pick<WaContactStore, 'getByJid'>
    readonly getAccount?: () => { readonly meJid?: string; readonly meDisplayName?: string } | null
    readonly emitAgent?: (event: WaAgentUpdate) => void
    readonly emitAssignment?: (event: WaChatAssignmentUpdate) => void
}

type Mutation = WaAppStateMutation | WaAppStateMutationInput

type AssignmentChange =
    | { readonly agent: WaStoredAgent | null; readonly id: string; readonly notify: boolean }
    | { readonly chat: string; readonly agentId: string; readonly notify: boolean }

/** What consumers were last told while a snapshot replaces the view. */
interface ReportedView {
    readonly agents: Map<string, WaStoredAgent>
    readonly chats: Map<string, string>
}

type Aliases = ReadonlyMap<string, readonly string[]>

/** Contact lookups shared by the batches of one sync. */
export type AssignmentAliases = Map<string, readonly string[]>

const ALIAS_LOOKUP_CONCURRENCY = 32

function parseChange(mutation: Mutation, emitSnapshots: boolean): AssignmentChange | null {
    const { Agent, ChatAssignment } = WA_APPSTATE_SCHEMAS
    if (
        mutation.collection !== Agent.collection ||
        (!mutation.index.includes(Agent.name) && !mutation.index.includes(ChatAssignment.name))
    )
        return null
    let parts: unknown
    try {
        parts = JSON.parse(mutation.index)
    } catch {
        return null
    }
    if (!Array.isArray(parts) || parts.length !== 2) return null
    const key: unknown = parts[1]
    if (typeof key !== 'string' || !key) return null
    const notify = emitSnapshots || !isSnapshotMutation(mutation)
    if (parts[0] === Agent.name) {
        if (mutation.operation === 'remove') return { id: key, agent: null, notify }
        const action = mutation.value?.agentAction
        if (!action) return null
        const agent = {
            id: key,
            name: action.name ?? '',
            deviceId: action.deviceId ?? -1,
            deleted: action.isDeleted ?? false
        }
        return { id: key, agent, notify }
    }
    if (parts[0] !== ChatAssignment.name || mutation.operation !== 'set') return null
    const action = mutation.value?.chatAssignment
    if (!action || !(isUserJid(key) || isLidJid(key) || isGroupOrBroadcastJid(key))) return null
    const agentId: unknown = action.deviceAgentId ?? ''
    if (typeof agentId !== 'string') return null
    return { chat: toUserJid(key), agentId, notify }
}

function isSnapshotMutation(mutation: Mutation): boolean {
    return 'source' in mutation && mutation.source === 'snapshot'
}

/** Applies authenticated regular mutations to the session's Business view. */
export class ChatAssignments {
    private readonly store: WaChatAssignmentStore
    private applying: Promise<void> = Promise.resolve()
    private loaded = false
    private epoch = 0
    private serialized?: string

    public constructor(private readonly options: ChatAssignmentOptions) {
        this.store = options.assignments ?? new WaChatAssignmentMemoryStore()
    }

    /** Preserve oldest-to-newest insertion order, including pending clears. */
    public serialize(): string {
        this.serialized ??= JSON.stringify({
            agents: [...this.store.agents.values()],
            chats: [...this.store.chats]
        })
        return this.serialized
    }

    public restore(data: string): void {
        const view = JSON.parse(data) as { agents: WaStoredAgent[]; chats: [string, string][] }
        this.serialized = undefined
        this.store.clear()
        for (const agent of view.agents) this.store.setAgent(agent.id, agent)
        for (const [jid, id] of view.chats) this.store.setAssignment(jid, id)
        this.loaded = true
    }

    /** Identifies the current session view. Batches from an earlier one are dropped. */
    public get generation(): number {
        return this.epoch
    }

    /** Discards batches still in progress, so they cannot refill a cleared view. */
    public reset(): void {
        this.epoch += 1
        this.serialized = undefined
        this.loaded = false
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

    /** The LID when the contact store knows it, matching how official clients index chats. */
    public async canonicalJid(jid: string): Promise<string> {
        return (await this.addresses(jid))[0]
    }

    /** Whether any mutation can change the view. Most regular patches cannot. */
    public affectedBy(mutations: readonly Mutation[]): boolean {
        return mutations.some((mutation) => parseChange(mutation, false) !== null)
    }

    private async lookupAliases(
        jids: Iterable<string>,
        aliases: AssignmentAliases = new Map()
    ): Promise<Aliases> {
        const pending = [...new Set(jids)].filter((jid) => !aliases.has(jid))
        for (let start = 0; start < pending.length; start += ALIAS_LOOKUP_CONCURRENCY) {
            const batch = pending.slice(start, start + ALIAS_LOOKUP_CONCURRENCY)
            const resolved = await Promise.all(batch.map((jid) => this.addresses(jid)))
            for (let index = 0; index < batch.length; index += 1)
                aliases.set(batch[index], resolved[index])
        }
        return aliases
    }

    /** Only PN keys need a lookup: LID and group keys are already canonical. */
    private storedPnJids(): readonly string[] {
        return [...this.store.chats.keys()].filter((jid) => isUserJid(jid))
    }

    public async agentFor(jid: string): Promise<WaBusinessAgent | null> {
        const id = this.latest(await this.addresses(jid))
        const agent = id && this.store.agents.get(id)
        return agent ? this.display(agent) : null
    }

    private resolvedChats(aliases: Aliases): Map<string, string> {
        const chats = new Map<string, string>()
        for (const [key, id] of this.store.chats) {
            const jid = aliases.get(key)?.[0] ?? key
            if (id) chats.set(jid, id)
            else chats.delete(jid)
        }
        return chats
    }

    private chatsOf(agentId: string, aliases: Aliases): readonly string[] {
        const chats: string[] = []
        for (const [jid, id] of this.resolvedChats(aliases)) if (agentId === id) chats.push(jid)
        return chats
    }

    public async chatsFor(agentId: string): Promise<readonly string[]> {
        const aliases = await this.lookupAliases(this.storedPnJids())
        return this.store.agents.has(agentId) ? this.chatsOf(agentId, aliases) : []
    }

    /** Waits for the batches in progress. */
    public settled(): Promise<void> {
        return this.applying
    }

    public applyBatch(
        mutations: readonly Mutation[],
        emitSnapshots: boolean,
        replaced = false,
        generation = this.epoch,
        aliases?: AssignmentAliases
    ): Promise<void> {
        const run = this.applying.then(() =>
            this.applyNow(mutations, emitSnapshots, replaced, generation, aliases)
        )
        this.applying = run.catch(() => undefined)
        return run
    }

    /** Lookups come first and the view changes in one step, so readers never see half of it. */
    private async applyNow(
        mutations: readonly Mutation[],
        emitSnapshots: boolean,
        replaced: boolean,
        generation: number,
        known?: AssignmentAliases
    ): Promise<void> {
        const changes: AssignmentChange[] = []
        for (const mutation of mutations) {
            const change = parseChange(mutation, emitSnapshots)
            if (change) changes.push(change)
        }
        if (!changes.length && !replaced) return
        const aliases = await this.lookupChangeAliases(changes, replaced, known)
        if (generation !== this.epoch) return
        this.serialized = undefined

        const events: (() => void)[] = []
        const reported = replaced ? this.reportedView(aliases) : undefined
        const hadView = this.loaded || this.store.agents.size > 0 || this.store.chats.size > 0
        if (replaced) this.store.clear()
        for (const change of changes) {
            if ('chat' in change) this.applyChat(change, aliases, events, reported)
            else this.applyAgent(change, aliases, events, reported)
        }
        if (reported) {
            if (hadView) this.reportDifferences(reported, aliases, events)
            this.loaded = true
        }
        for (const emit of events) {
            try {
                emit()
            } catch (error) {
                // The sync already advanced. A failing consumer must not cause an upload retry.
                this.options.logger.warn('chat assignment listener failed', {
                    message: toError(error).message
                })
            }
        }
    }

    private lookupChangeAliases(
        changes: readonly AssignmentChange[],
        replaced: boolean,
        known?: AssignmentAliases
    ): Promise<Aliases> {
        const stored = this.storedPnJids()
        const chats = changes.flatMap((change) => ('chat' in change ? [change.chat] : []))
        // A LID only needs its PN when a PN entry exists to be superseded.
        const jids =
            stored.length || chats.some((jid) => isUserJid(jid))
                ? chats
                : chats.filter((jid) => !isLidJid(jid))
        const needsStored = replaced || changes.some((change) => 'agent' in change)
        return this.lookupAliases(needsStored ? [...jids, ...stored] : jids, known)
    }

    private reportedView(aliases: Aliases): ReportedView {
        const chats = this.resolvedChats(aliases)
        for (const [jid, id] of chats) if (!this.store.agents.has(id)) chats.delete(jid)
        return { agents: new Map(this.store.agents), chats }
    }

    private pushAgent(id: string, events: (() => void)[], reported?: ReportedView): void {
        const agent = this.store.agents.get(id)
        if (agent) reported?.agents.set(id, agent)
        else reported?.agents.delete(id)
        const event = { agentId: id, agent: agent ? this.display(agent) : null }
        events.push(() => this.options.emitAgent?.(event))
    }

    private pushChat(
        chatJid: string,
        agentId: string | null,
        events: (() => void)[],
        reported?: ReportedView
    ): void {
        if (agentId) reported?.chats.set(chatJid, agentId)
        else reported?.chats.delete(chatJid)
        events.push(() => this.options.emitAssignment?.({ chatJid, agentId }))
    }

    private applyAgent(
        change: Extract<AssignmentChange, { id: string }>,
        aliases: Aliases,
        events: (() => void)[],
        reported?: ReportedView
    ): void {
        const { id, agent, notify } = change
        const known = this.store.agents.has(id)
        this.store.setAgent(id, agent)
        if (!notify) return
        this.pushAgent(id, events, reported)
        if (known === (agent !== null)) return
        const visible = agent ? id : null
        for (const jid of this.chatsOf(id, aliases)) {
            if (reported && (reported.chats.get(jid) ?? null) === visible) continue
            this.pushChat(jid, visible, events, reported)
        }
    }

    private applyChat(
        change: Extract<AssignmentChange, { chat: string }>,
        aliases: Aliases,
        events: (() => void)[],
        reported?: ReportedView
    ): void {
        const { agents } = this.store
        const visible = (id: string | undefined) => (id && agents.has(id) ? id : null)
        const addresses = aliases.get(change.chat) ?? [change.chat]
        const [jid, alias] = addresses
        const previous = reported
            ? (reported.chats.get(jid) ?? null)
            : visible(this.latest(addresses))
        if (alias) this.store.setAssignment(alias, null)
        this.store.setAssignment(jid, change.agentId)
        const current = visible(change.agentId)
        if (change.notify && previous !== current) this.pushChat(jid, current, events, reported)
    }

    /** Snapshot records are silent on their own, so a replacement reports its net effect. */
    private reportDifferences(
        reported: ReportedView,
        aliases: Aliases,
        events: (() => void)[]
    ): void {
        const { agents } = this.store
        for (const id of new Set([...reported.agents.keys(), ...agents.keys()])) {
            const before = reported.agents.get(id)
            const after = agents.get(id)
            if (
                before?.name !== after?.name ||
                before?.deviceId !== after?.deviceId ||
                before?.deleted !== after?.deleted
            )
                this.pushAgent(id, events)
        }
        const chats = this.resolvedChats(aliases)
        for (const jid of new Set([...reported.chats.keys(), ...chats.keys()])) {
            const id = chats.get(jid)
            const current = id && agents.has(id) ? id : null
            if ((reported.chats.get(jid) ?? null) !== current) this.pushChat(jid, current, events)
        }
    }
}
