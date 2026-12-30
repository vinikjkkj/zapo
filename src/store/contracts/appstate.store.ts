import type {
    AppStateCollectionName,
    WaAppStateStoreData,
    WaAppStateSyncKey
} from '@appstate/types'

export interface WaAppStateCollectionStoreState {
    /** Serialized Business view for the same regular cursor, absent on legacy stores. */
    readonly assignmentData?: string
    readonly initialized: boolean
    readonly version: number
    readonly hash: Uint8Array
    readonly indexValueMap: ReadonlyMap<string, Uint8Array>
}

export interface WaAppStateCollectionStateUpdate {
    /** Serialized Business view for the same regular cursor, absent on legacy stores. */
    readonly assignmentData?: string
    readonly collection: AppStateCollectionName
    readonly version: number
    readonly hash: Uint8Array
    readonly indexValueMap: ReadonlyMap<string, Uint8Array>
}

export interface WaAppStateStore {
    /** Optional session view. createStore supplies a bounded default for existing providers. */
    readonly assignments?: WaChatAssignmentStore
    exportData(): Promise<WaAppStateStoreData>
    upsertSyncKeys(keys: readonly WaAppStateSyncKey[]): Promise<number>
    getSyncKeysBatch(keyIds: readonly Uint8Array[]): Promise<readonly (WaAppStateSyncKey | null)[]>
    getSyncKeyData(keyId: Uint8Array): Promise<Uint8Array | null>
    getSyncKeyDataBatch(keyIds: readonly Uint8Array[]): Promise<readonly (Uint8Array | null)[]>
    getActiveSyncKey(): Promise<WaAppStateSyncKey | null>
    getCollectionState(collection: AppStateCollectionName): Promise<WaAppStateCollectionStoreState>
    getCollectionStates(
        collections: readonly AppStateCollectionName[]
    ): Promise<readonly WaAppStateCollectionStoreState[]>
    setCollectionStates(updates: readonly WaAppStateCollectionStateUpdate[]): Promise<void>
    clear(): Promise<void>
}

/** Raw device roster entry, before applying the local device and business name. */
export interface WaStoredAgent {
    readonly id: string
    readonly name: string
    readonly deviceId: number
    readonly deleted: boolean
}

/** Session-local view of regular app state. Unknown agent IDs are retained until resolved. */
export interface WaChatAssignmentStore {
    readonly agents: ReadonlyMap<string, WaStoredAgent>
    /** Ordered oldest to newest. An empty ID retains a clear until contact sync. */
    readonly chats: ReadonlyMap<string, string>
    setAgent(id: string, agent: WaStoredAgent | null): void
    setAssignment(chatJid: string, agentId: string | null): void
    clear(): void
}
