import type { Proto } from '@proto'
import type { WA_APP_STATE_COLLECTION_STATES, WA_APP_STATE_COLLECTIONS } from '@protocol/constants'

export type AppStateCollectionName =
    (typeof WA_APP_STATE_COLLECTIONS)[keyof typeof WA_APP_STATE_COLLECTIONS]

export type AppStateCollectionState =
    (typeof WA_APP_STATE_COLLECTION_STATES)[keyof typeof WA_APP_STATE_COLLECTION_STATES]

export interface WaAppStateSyncKey {
    readonly keyId: Uint8Array
    readonly keyData: Uint8Array
    readonly timestamp: number
    readonly fingerprint?: Proto.Message.IAppStateSyncKeyFingerprint
}

export interface WaAppStateCollectionVersion {
    /** Serialized Business view for the same regular cursor, absent on legacy stores. */
    readonly assignmentData?: string
    readonly version: number
    readonly hash: Uint8Array
    readonly indexValueMap: Readonly<Record<string, Uint8Array>>
}

export interface WaAppStateStoreData {
    readonly keys: readonly WaAppStateSyncKey[]
    readonly collections: Partial<Record<AppStateCollectionName, WaAppStateCollectionVersion>>
}

export type WaAppStateMutationInput =
    | {
          readonly collection: AppStateCollectionName
          readonly operation: 'set'
          readonly index: string
          readonly value: Proto.ISyncActionValue
          readonly version: number
          readonly timestamp: number
      }
    | {
          readonly collection: AppStateCollectionName
          readonly operation: 'remove'
          readonly index: string
          readonly version: number
          readonly timestamp: number
      }

export interface WaAppStateMutation {
    readonly collection: AppStateCollectionName
    readonly operation: 'set' | 'remove'
    readonly source: 'snapshot' | 'patch' | 'local'
    readonly index: string
    readonly value: Proto.ISyncActionValue | null
    readonly version: number
    readonly indexMac: Uint8Array
    readonly valueMac: Uint8Array
    readonly keyId: Uint8Array
    readonly timestamp: number
}

export interface WaAppStateCollectionSyncResult {
    /** This result starts with an accepted snapshot, possibly empty. */
    readonly replaced?: boolean
    /** Pending mutations were held back for a snapshot, so the server has not accepted them. */
    readonly uploadDeferred?: boolean
    readonly collection: AppStateCollectionName
    readonly state: AppStateCollectionState
    readonly version?: number
    readonly mutations?: readonly WaAppStateMutation[]
}

export interface WaAppStateSyncResult {
    readonly collections: readonly WaAppStateCollectionSyncResult[]
}

export interface WaAppStateMissingKeysEvent {
    readonly keyIds: readonly Uint8Array[]
    readonly collections: readonly AppStateCollectionName[]
}

export interface WaAppStateSyncOptions {
    /** Request a verified replacement for a legacy regular cursor without modifying it first. */
    readonly refreshAssignments?: boolean
    /** Stage a matching Business checkpoint before committing each regular page. */
    readonly assignmentCheckpoint?: (
        page: WaAppStateCollectionSyncResult
    ) => Promise<string | undefined>
    /** Receives already persisted pages when a later round throws. */
    readonly onPartialSync?: (result: WaAppStateSyncResult) => Promise<void>
    readonly collections?: readonly AppStateCollectionName[]
    readonly pendingMutations?: readonly WaAppStateMutationInput[]
    readonly downloadExternalBlob?: (
        collection: AppStateCollectionName,
        kind: 'snapshot' | 'patch',
        reference: Proto.IExternalBlobReference
    ) => Promise<Uint8Array>
    readonly timeoutMs?: number
    readonly onMissingKeys?: (event: WaAppStateMissingKeysEvent) => Promise<void>
}
