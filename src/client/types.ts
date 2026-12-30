import type { AppStateCollectionName } from '@appstate/types'
import type {
    DataForKey,
    WaAppstateActionKey,
    WaAppstateIndexArgs,
    WaAppstateLegacyIndexArgs
} from '@appstate-spec'
import type { WaShortcakeAssertionSigner } from '@auth/pairing/WaShortcakeFlow'
import type {
    WaAuthClientOptions,
    WaAuthCredentials,
    WaAuthDangerousOptions,
    WaAuthSocketOptions
} from '@auth/types'
import type { WaCoexPlatformOptions } from '@client/coordinators/WaCoexEnrollment'
import type { WaPrivacyAccountSyncResult } from '@client/coordinators/WaPrivacyCoordinator'
import type { WaCallGroupParticipant, WaCallType } from '@client/events/call'
import type { IncomingPresenceType, PresenceLastSeen } from '@client/events/presence'
import type { WaBlocklistResult } from '@client/events/privacy'
import type { WaCoexHistorySource } from '@client/messaging/coex-history'
import type { CompanionHostPersistence } from '@client/persistence/companion-host'
import type { WaClientPluginDefinition } from '@client/plugins/types'
import type { WaMediaProcessor } from '@media/processor'
import type { WaLinkPreviewOptions } from '@message/addons/link-preview/types'
import type { WaQuoteRef, WaSendContextInfo } from '@message/context-info'
import type { WaDecodedAddon } from '@message/crypto/addon-crypto'
import type {
    WaMessageKey,
    WaMessagePublishOptions,
    WaMessageRef,
    WaSendEditKey
} from '@message/types'
import type { Proto } from '@proto'
import type { WaBotMsgEditType } from '@protocol/bot'
import type { WaBusinessHoursDay, WaBusinessHoursMode } from '@protocol/business'
import type { WaConnectionCode, WaConnectionOpenReason, WaDisconnectReason } from '@protocol/stream'
import type { WaStore } from '@store/types'
import type { ChatstateMedia, ChatstateState } from '@transport/node/builders/chatstate'
import type { WaNoiseRootCa } from '@transport/noise/WaNoiseCert'
import type { BinaryNode, WaProxyTransport } from '@transport/types'

export interface WaClientProxyOptions {
    readonly ws?: WaProxyTransport
    readonly mediaUpload?: WaProxyTransport
    readonly mediaDownload?: WaProxyTransport
    /**
     * Proxy for the Meta GraphQL requests: catalog reads and coexistence onboarding.
     * Defaults to the first of `ws`, `mediaUpload`, `mediaDownload`, so they never bypass
     * a configured proxy.
     */
    readonly graph?: WaProxyTransport
    /**
     * Proxy used by the default link preview fetcher when fetching the page
     * HTML and the og:image bytes. Must be a `WaProxyDispatcher` (e.g. an
     * undici `ProxyAgent`); the global `fetch` does not consume `http.Agent`.
     * HQ thumbnail upload reuses `mediaUpload`.
     */
    readonly linkPreview?: WaProxyTransport
}

/**
 * Per-domain control over what {@link WaClient.logout} wipes from the store.
 *
 * Defaults (when the domain is left `undefined`):
 * - `messages`, `threads`, `contacts` → **preserved** (mailbox archive
 *   survives logout; the user keeps their history when re-pairing).
 * - everything else → **cleared** (credentials, Signal state, app-state,
 *   caches, privacy tokens: all need a clean slate for the new pair).
 *
 * Explicit `true`/`false` always wins. To wipe the mailbox too, pass
 * `{ messages: true, threads: true, contacts: true }`.
 */
export interface WaLogoutStoreClearOptions {
    readonly auth?: boolean
    readonly signal?: boolean
    readonly preKey?: boolean
    readonly session?: boolean
    readonly identity?: boolean
    readonly senderKey?: boolean
    readonly appState?: boolean
    readonly retry?: boolean
    readonly groupMetadata?: boolean
    readonly chatMetadata?: boolean
    readonly deviceList?: boolean
    readonly messages?: boolean
    readonly messageSecret?: boolean
    readonly threads?: boolean
    readonly contacts?: boolean
    readonly privacyToken?: boolean
}

export interface WaClientOptions extends WaAuthClientOptions, WaAuthSocketOptions {
    /**
     * Store instance built by {@link createStore}. Holds every per-session
     * domain (auth, signal, app-state, ...). Required.
     */
    readonly store: WaStore
    /**
     * Logical session identifier – keys every domain inside `store`. Use a
     * stable string per device/account; changing it between runs orphans the
     * previous credentials.
     */
    readonly sessionId: string
    /**
     * Optional HTTP(S)/WS proxy configuration. You can target the WebSocket
     * (`ws`), media upload, media download, and link preview legs
     * independently – see {@link WaClientProxyOptions}.
     */
    readonly proxy?: WaClientProxyOptions
    /**
     * Override the WhatsApp chat WebSocket URL list. Defaults to the
     * production endpoints; useful for routing through a fake server in
     * tests or pinning a specific edge.
     */
    readonly chatSocketUrls?: readonly string[]
    /**
     * Companion-hosting config for a mobile-primary session (see
     * {@link WaClient.mobile}). `persistence` survives the ADV epoch, the coex
     * history consent and an account transition in flight across restarts (without
     * it, relinking breaks previously linked devices, the consent is forgotten and a
     * restart mid-transition cannot be resumed); `includePem` adds the
     * experimental `<pem>` node to the pair-device upload.
     *
     * @sensitive The persisted epoch carries the `coex_token` of a transition in flight: the
     * application protects it at rest, like the auth credentials.
     */
    readonly companionHost?: {
        readonly persistence?: CompanionHostPersistence
        readonly includePem?: boolean
        /**
         * Message source for the history a hosted (coex) companion asks for.
         * Defaults to the `messages`/`threads` store domains, which are empty
         * unless a mailbox provider is configured; supply this to read history
         * from your own database instead. Must yield 1:1 chats with ascending
         * messages; the window, ephemeral and view-once filters are applied on top.
         */
        readonly coexHistorySource?: WaCoexHistorySource
        /**
         * Replaces parts of the Business Platform enrollment run by
         * `client.mobile.connectBusinessPlatform`: the Meta Graph client (by default
         * the client's own, authenticated with the session's SMB token), the
         * decoder of the hosted pairing string, and the retry policy of the prekey
         * upload that follows an identity rotation. Meant for tests and custom backends.
         */
        readonly coex?: WaCoexPlatformOptions
    }
    /** Default timeout (ms) for IQ queries. Defaults to `WA_DEFAULTS.IQ_TIMEOUT_MS` (60s). */
    readonly iqTimeoutMs?: number
    /** Default timeout (ms) for raw node `query()` calls when none is passed. */
    readonly nodeQueryTimeoutMs?: number
    /** Interval (ms) between server ping IQs sent by the keep-alive loop. */
    readonly keepAliveIntervalMs?: number
    /**
     * How long (ms) the keep-alive may go without a server reply before the
     * socket is considered dead and a reconnect is triggered.
     */
    readonly deadSocketTimeoutMs?: number
    /** Default timeout (ms) for media upload/download requests. */
    readonly mediaTimeoutMs?: number
    /** Default timeout (ms) for app-state sync IQ rounds. */
    readonly appStateSyncTimeoutMs?: number
    /** Default timeout (ms) for Signal prekey-bundle fetches. */
    readonly signalFetchKeyBundlesTimeoutMs?: number
    /** How long (ms) `message.send` waits for the server `<ack>` per attempt. */
    readonly messageAckTimeoutMs?: number
    /** Max number of attempts for a single `message.send` before giving up. */
    readonly messageMaxAttempts?: number
    /** Delay (ms) between message-send retry attempts. */
    readonly messageRetryDelayMs?: number
    /**
     * Initial presence sent right after the post-connect passive task runs.
     * - `false` (default): announce as unavailable – matches wa-web when the
     *   tab is not focused (or the Windows app is minimized to tray) at login
     *   time, and keeps headless bots/automation invisible by default.
     * - `true`: announce the client as online – matches wa-web behavior when
     *   the browser tab has focus at login time.
     */
    readonly markOnlineOnConnect?: boolean
    /**
     * Automatically reconnect when the server rejects the noise handshake
     * with HTTP 405 / `failure_client_too_old`. On every 405 the client
     * logs a warning asking you to upgrade zapo, fetches the current
     * version, swaps it in for the next connect, and retries. Off by
     * default. Web sessions fetch the WA Web version via
     * `fetchLatestWaWebVersion()` (swapped in as the connect `version`);
     * mobile sessions fetch the Android app version via
     * `fetchLatestWaMobileVersion()` (swapped in as `deviceInfo.appVersion`).
     */
    readonly recoverFromClientTooOld?: boolean
    /**
     * Write-behind persistence tuning – how long to batch incoming messages
     * before flushing to `messages`/`threads`/`contacts` stores.
     */
    readonly writeBehind?: WaWriteBehindOptions
    /**
     * History-sync behavior. By default chunks pushed via
     * `historySyncNotification` (both the initial bootstrap and the
     * on-demand backfill triggered by `message.requestHistorySync`) are
     * downloaded, written to the stores and emitted as `history_sync_chunk`
     * events. `sink` streams the decoded content to your own callback, with
     * or without stores. Set `enabled: false` to drop the chunks;
     * `requireFullSync: true` asks the primary device for a full history
     * download instead of just recent; `groupBundles: true` opts into the
     * group-history bundle a member may share after somebody joins a group.
     */
    readonly history?: WaHistorySyncOptions
    /**
     * Chat-event emission tuning. `emitSnapshotMutations: true` re-emits
     * `app_state_mutation` events for every mutation seen during a snapshot
     * sync (off by default – those mutations represent historical state).
     * This client's own outbound app-state actions surface on `mutation_send`.
     */
    readonly chatEvents?: {
        readonly emitSnapshotMutations?: boolean
    }
    /**
     * Privacy-token (trusted-contact-token) cache tuning. Controls how often
     * tokens are re-issued and which JIDs they're scoped to.
     */
    readonly privacyToken?: WaPrivacyTokenOptions
    /**
     * Addon behavior. Encrypted addons (poll votes, reactions, ...) are
     * decrypted automatically and emitted as typed `message_addon` events
     * by default; set `autoDecrypt: false` to receive them encrypted and
     * decrypt yourself via `client.message.tryDecryptAddon(event)`.
     */
    readonly addons?: WaAddonOptions
    /**
     * Per-domain control of what {@link WaClient.logout} clears from the
     * store. By default the mailbox archive (`messages`, `threads`,
     * `contacts`) is **preserved** and every other domain is cleared. See
     * {@link WaLogoutStoreClearOptions} for the per-domain defaults.
     */
    readonly logoutStoreClear?: WaLogoutStoreClearOptions
    /**
     * Media handling tuning – optional {@link WaMediaProcessor} for
     * thumbnail/voice-note/sticker normalization plus generation flags.
     */
    readonly media?: WaMediaOptions
    /**
     * Link-preview fetcher configuration – provide a custom fetcher (e.g.
     * one that runs through your own scraping pipeline) or disable the
     * default auto-fetch globally.
     */
    readonly linkPreview?: WaLinkPreviewOptions
    /**
     * Optional client plugins – behavior hooks and/or coordinators exposed at
     * `client[exposeAs]`. See {@link defineWaClientPlugin}.
     */
    readonly plugins?: readonly WaClientPluginDefinition[]
    /**
     * Test-only overrides intended for running against a fake server.
     *
     * These hooks **do not** bypass any security checks – they only swap in
     * test fixtures (e.g. a different root CA) so the full verification code
     * path still runs end-to-end. If you actually need to skip a check, use
     * `dangerous` instead.
     */
    readonly testHooks?: WaClientTestHooks
    /**
     * Dangerous escape hatches. **Do not enable in production.** Each flag here
     * disables a security check the production code path enforces.
     */
    readonly dangerous?: WaClientDangerousOptions
    /**
     * External WebAuthn signer. Configuring it enables handling a server-forced
     * passkey ("Shortcake") prologue – e.g. when the server demands a passkey
     * right after a successful pairing-code `companion_finish`. Called with the
     * server's request options; returns the assertion + credential id. The
     * credential source (real/virtual authenticator) stays outside the library.
     */
    readonly signPasskeyAssertion?: WaShortcakeAssertionSigner
}

export interface WaClientDangerousOptions extends WaAuthDangerousOptions {
    /**
     * Skip the XEdDSA signature check on incoming group sender-key messages.
     * Ciphertexts will be decrypted even if the trailing signature does not
     * verify against the stored sender signing public key.
     */
    readonly disableSenderKeySignatureVerification?: boolean
    /**
     * Skip HMAC verification across the app-state sync pipeline: per-mutation
     * value and index MACs, snapshot MACs, and patch MACs. Tampered server
     * payloads will be accepted as long as the ciphertext decrypts cleanly.
     */
    readonly disableAppStateMacVerification?: boolean
    /**
     * Skip the truncated HMAC-SHA256 check on encrypted media payloads
     * during download. Tampered ciphertexts will still be decrypted.
     */
    readonly disableMediaMacVerification?: boolean
}

export interface WaClientTestHooks {
    /**
     * Override the noise certificate-chain root CA used to verify the
     * server's static key during the handshake.
     *
     * The default is the production WhatsApp root. Tests against a fake
     * server inject the fake server's ephemeral root here so that the lib
     * still runs the full certificate-verification code path against a
     * chain signed by a known key – no validation logic is bypassed.
     */
    readonly noiseRootCa?: WaNoiseRootCa
}

export interface WaMediaOptions {
    readonly processor?: WaMediaProcessor
    readonly generateThumbnail?: boolean
    readonly generateProbe?: boolean
    readonly generateWaveform?: boolean
    readonly generateStickerThumbnail?: boolean
    readonly normalizeVoiceNote?: boolean
}

export interface WaAddonOptions {
    /**
     * Decrypt incoming addon ciphertexts (poll votes, reactions, message
     * edits, ...) and emit them as typed `message_addon` events. On by
     * default - set to `false` to receive the encrypted payload and
     * decrypt yourself via `client.message.tryDecryptAddon(event)`. The
     * parent message secret is looked up in the `messageSecret` cache
     * first, then in the `messages` store; setting both to `'none'`
     * defeats addon decryption. Failures are logged at `warn` for
     * `secretEncryptedMessage` addons (whose parent can be any message
     * type) and at `debug` for the dedicated addon types (reactions,
     * poll votes, event responses, comments).
     */
    readonly autoDecrypt?: boolean
    /**
     * Persist the 32-byte message secret of every sent and received message,
     * not just the poll / event / bot-prompt messages the library knows will
     * get a follow-up. Off by default.
     *
     * Encrypted addons whose parent can be any message type - reactions,
     * comments, and `secretEncryptedMessage` edits - need the parent's secret
     * to decrypt. Without this, those parents stay decryptable after a restart
     * only when the full `messages` archive is persistent. Enable this to keep
     * them decryptable while storing only the secret, not the message body
     * (e.g. with `messages: 'none'`).
     *
     * Has no effect when the `messageSecret` cache is `'none'`: every write
     * lands in the noop store and is silently discarded. With the default
     * `'memory'` provider it works for the lifetime of the process but is lost
     * on restart and bounded by the cache's LRU and `messageSecretMs` TTL;
     * point `messageSecret` at a persistent backend to keep the secrets across
     * restarts.
     */
    readonly persistAllSecrets?: boolean
}

export interface WaPrivacyTokenOptions {
    readonly tcTokenDurationS?: number
    readonly tcTokenNumBuckets?: number
    readonly tcTokenSenderDurationS?: number
    readonly tcTokenSenderNumBuckets?: number
    readonly tcTokenMaxDurationS?: number
}

export interface WaWriteBehindOptions {
    readonly maxPendingKeys?: number
    readonly maxWriteConcurrency?: number
    readonly flushTimeoutMs?: number
}

export interface WaHistorySyncOptions {
    /**
     * Whether to process the `historySyncNotification` protocol messages
     * that WhatsApp pushes on first connect (initial bootstrap) and via
     * `message.requestHistorySync` (on-demand). On by default - set to
     * `false` to drop the chunks silently (and skip `sink`): the primary is
     * still acked, but nothing is downloaded or delivered.
     */
    readonly enabled?: boolean
    /**
     * Receives every field of the decoded history as it streams, awaited per item,
     * even with every store off; it alone receives the `INITIAL_STATUS_V3` chunk,
     * which is otherwise only acked and never emits `history_sync_chunk`. A slow
     * sink pauses the download: the media timeout ends at the headers.
     */
    readonly sink?: WaHistorySyncSink
    /**
     * When `true`, request a full history download from the primary device on
     * pairing instead of just recent messages. Takes precedence over the
     * top-level `requireFullSync`; has no effect on an already-paired session.
     */
    readonly requireFullSync?: boolean
    /**
     * Whether to download and process the group-history bundle a member may
     * share after somebody joins a group, emitting `group_history_bundle`.
     * **Off by default** - a bundle is media a third party pushes at this
     * account unprompted, so fetching it is opt-in. Bundles addressed to
     * other members are dropped either way.
     */
    readonly groupBundles?: boolean
}

export interface WaSignalMessagePublishInput {
    readonly to: string
    readonly plaintext: Uint8Array
    readonly expectedIdentity?: Uint8Array
    readonly id?: string
    readonly type?: string
    readonly category?: string
    readonly pushPriority?: string
    readonly participant?: string
    readonly deviceFanout?: string
    readonly metaNode?: BinaryNode
}

export interface WaSendMessageOptions extends WaMessagePublishOptions {
    /**
     * Override the auto-generated stanza id. Useful for retries with idempotent
     * ids or for clients that want to track messages by a known external id.
     */
    readonly id?: string
    /**
     * Identity key (33-byte serialized) the recipient is expected to be using.
     * Throws `identity mismatch` if the cached remote identity differs  -
     * forces an explicit recovery instead of silently sending to a new device.
     */
    readonly expectedIdentity?: Uint8Array
    /**
     * Optional context info to merge into the outgoing message – quoted message,
     * mentioned JIDs, forward score, link-preview override, etc. (see {@link WaSendContextInfo}).
     */
    readonly contextInfo?: WaSendContextInfo
    /**
     * Shorthand for replying to a message: pass the incoming event (or a
     * pre-built `WaQuoteRef`) and the coordinator fills the quote fields in
     * `contextInfo` for you.
     */
    readonly quote?: WaIncomingMessageEvent | WaQuoteRef | WaMessageKey
    /**
     * Mark as forwarded. `true` increments the forward score; `{ score }`
     * sets it explicitly (use the score from the source message's contextInfo
     * to propagate the "frequently forwarded" badge correctly).
     */
    readonly forward?: boolean | { readonly score?: number }
    /**
     * JIDs to mention (`@`-tag) in the message. Each must appear as `@<digits>`
     * in the text for WhatsApp to render the mention link.
     */
    readonly mentions?: readonly string[]
    /**
     * Disappearing-message expiration in seconds for this message. When set (any
     * value, including `0`), this is the winner: it overrides both
     * `contextInfo.expirationSeconds` and the automatic group-ephemeral inject
     * (the latter is short-circuited because the value is now defined). To send a
     * single message with NO expiration into a group with disappearing-mode on,
     * prefer `disableGroupEphemeralAutoInject: true` over `expirationSeconds: 0` —
     * the latter still writes `expiration=0` into the outgoing `contextInfo`.
     */
    readonly expirationSeconds?: number
    /**
     * Unix seconds when disappearing-mode was enabled, sent as
     * `contextInfo.ephemeralSettingTimestamp`. 1:1 only – groups never carry it.
     * Overrides the value the auto-inject resolves from the thread store; omit
     * it unless you have a reason, since a missing timestamp makes the peer warn
     * that the message will not disappear.
     */
    readonly ephemeralSettingTimestamp?: number
    /**
     * Overrides `contextInfo.disappearingMode.trigger`. The 1:1 auto-inject
     * already sets `CHAT_SETTING`.
     */
    readonly disappearingModeTrigger?: Proto.DisappearingMode.Trigger
    /**
     * Skip the automatic disappearing-message injection on **group** sends, which
     * would otherwise stamp `contextInfo.expiration` and `disappearingMode` from
     * the group metadata cache. Has no effect on 1:1 – see
     * {@link disableDirectEphemeralAutoInject}. Off by default.
     *
     * Relationship with {@link expirationSeconds}: a non-undefined
     * `expirationSeconds` already short-circuits the auto-inject, so this flag is
     * redundant in that case. Use this flag when you want to suppress the
     * auto-inject AND not set any expiration yourself.
     */
    readonly disableGroupEphemeralAutoInject?: boolean
    /**
     * Skip the automatic disappearing-message injection on **1:1** sends, which
     * would otherwise stamp `contextInfo.expiration`,
     * `ephemeralSettingTimestamp` and `disappearingMode` from the chat metadata
     * cache. Also skips the cache lookup itself. Has no effect on groups – see
     * {@link disableGroupEphemeralAutoInject}. Off by default.
     *
     * Same relationship with {@link expirationSeconds} as the group flag: a
     * non-undefined `expirationSeconds` already short-circuits the auto-inject.
     */
    readonly disableDirectEphemeralAutoInject?: boolean
    /** Raw child nodes appended to the `<message>` stanza. Escape hatch for protocol features the typed API doesn't cover. */
    readonly customNodes?: readonly BinaryNode[]
    /** Wrap the outgoing message as view-once. Only valid for image/video/audio content. */
    readonly viewOnce?: boolean
    /**
     * Edit a previously-sent message: the `content` argument becomes the new payload
     * and gets wrapped in a `MESSAGE_EDIT` protocolMessage targeting the message id.
     * Pass a received `message` event verbatim, its `key`, or an explicit
     * {@link WaSendEditKey} (`fromMe` is forced true, `remoteJid` is the recipient).
     */
    readonly editKey?: WaMessageKey | WaSendEditKey | WaMessageRef
    /**
     * Schedules the send: Unix time in **seconds** at which the server releases
     * the message. It leaves now, sealed, and is delivered at that time even if
     * this client is offline. Text, image and video only, in 1:1 and group chats.
     *
     * The limits are the server's and are not checked here: it needs a little
     * over a minute of lead time, WhatsApp apps offer 10 minutes to 14 days, and
     * a chat holds at most 30 pending messages (nack 419). WhatsApp does not offer
     * scheduling in community announcement groups or hosted chats. A mobile primary
     * whose own account is hosted (Cloud API coexistence) is refused here.
     *
     * Cancel with `{ type: 'unschedule', target, revealKeyId }`. To be able to
     * cancel even when this send throws after the server accepted it, pass your
     * own `id` and `revealKeyId` and store both first. An ack timeout publishes
     * the same stanza again, pass `maxAttempts: 1` to avoid that.
     */
    readonly scheduleAt?: number
    /** Overrides the generated reveal key id of a send with `scheduleAt`. */
    readonly revealKeyId?: string
    /**
     * Override the auto-generated `messageContextInfo.messageSecret` (32 bytes).
     * Use to share a known secret across follow-up addons or for deterministic tests.
     */
    readonly messageSecret?: Uint8Array
    /**
     * Extra attributes merged into the outgoing `<message>` stanza. Keys provided
     * here override protocol-managed ones (`to`, `type`, `id`, `edit`, `phash`,
     * `addressing_mode`) – use with care: bad overrides can break the send.
     */
    readonly additionalAttributes?: Readonly<Record<string, string>>
}

export interface WaClearChatOptions {
    readonly deleteStarred?: boolean
    readonly deleteMedia?: boolean
}

export interface WaDeleteChatOptions {
    readonly deleteMedia?: boolean
}

/**
 * Subset of `proto.IMessageKey` used in app-state events. Field names differ:
 * `chatJid` aliases `remoteJid`, `participantJid` aliases `participant`. Kept
 * separate from the proto type because callers want non-optional `id`/`fromMe`.
 */
export interface WaAppStateMessageKey {
    readonly chatJid: string
    readonly id: string
    readonly fromMe: boolean
    readonly participantJid?: string
}

export interface WaDeleteMessageForMeOptions {
    readonly deleteMedia?: boolean
    readonly messageTimestampMs?: number
}

export interface WaDownloadMediaOptions {
    readonly maxBytes?: number
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
}

export type WaIncomingNodeHandler = (node: BinaryNode) => Promise<boolean>

export interface WaIncomingNodeHandlerRegistration {
    readonly tag: string
    readonly subtype?: string
    readonly handler: WaIncomingNodeHandler
    readonly prepend?: boolean
}

/**
 * Predicate evaluated against every inbound stanza. Return `true` to drop the
 * stanza before any handler runs – the coordinator still sends the appropriate
 * ack for `message`/`receipt`/`notification`/`status` so the server stops
 * re-delivering. A dropped `<status>` is acked when it carries `id`, `from` and `type`.
 *
 * Stream-control nodes and the connection-critical `success`/`failure` tags
 * bypass filters to keep the auth flow intact.
 */
export type WaIncomingStanzaFilter = (node: BinaryNode) => boolean | Promise<boolean>

/** Stanza tags addressable through {@link WaIgnoreKey}; a `<status>` stanza counts as `message`. */
export type WaIgnoreStanzaKind =
    | 'message'
    | 'receipt'
    | 'notification'
    | 'presence'
    | 'chatstate'
    | 'call'

/**
 * Match descriptor for {@link WaClient.ignoreKey}. Fields AND; `remoteJid`
 * array ORs. `remoteJid` and `participant` also match the `sender_pn` /
 * `sender_lid` / `participant_pn` / `participant_lid` alt attrs on `<message>`
 * (and `sender_lid` on `<call>`), so one JID form catches the other for those
 * tags. At least one of `remoteJid` / `fromMe` / `id` / `participant` required.
 */
export interface WaIgnoreKey {
    readonly remoteJid?: string | readonly string[]
    readonly fromMe?: boolean
    readonly id?: string
    readonly participant?: string
    /** Restrict to specific kinds. Default: all six. */
    readonly only?: readonly WaIgnoreStanzaKind[]
}

/**
 * Parsed view of an inbound stanza passed to {@link WaIgnoreKeyPredicate}.
 * Lib derives `kind` from the stanza tag and resolves `fromMe` by comparing
 * every from-candidate (`from`, `sender_pn`, `sender_lid`) against `meJid`.
 *
 * `remoteJid` and `participant` are the `from` / `participant` attrs with the
 * `:device` segment stripped (bare `user@server`), matching the JID form used
 * by message events and keys. A value that does not parse as a JID (e.g. a
 * userless server `from` like `s.whatsapp.net`) is passed through unchanged.
 * They do NOT include the descriptor-style
 * alt-attr lookups (`sender_pn` / `sender_lid` / `participant_pn` /
 * `participant_lid`) or PN↔LID normalization, so they stay in whichever
 * addressing mode the stanza arrived in. To match by user identity regardless
 * of addressing mode, use the descriptor form, which handles it.
 */
export interface WaIgnoreKeyContext {
    readonly kind: WaIgnoreStanzaKind
    /** `from` attr without `:device` (group JID for groups, PN or LID user JID for 1:1). */
    readonly remoteJid: string | null
    readonly fromMe: boolean
    readonly id: string | undefined
    /** `participant` attr without `:device`; `null` for non-group stanzas. */
    readonly participant: string | null
}

/**
 * Predicate form of {@link WaClient.ignoreKey}. Return `true` to drop the
 * stanza, `false` to let it through. Receives a {@link WaIgnoreKeyContext}
 * with the device-stripped `from`/`participant` (see the context's JSDoc for
 * the addressing-mode caveat) plus lib-resolved `kind` and `fromMe`.
 */
export type WaIgnoreKeyPredicate = (ctx: WaIgnoreKeyContext) => boolean

export interface WaIncomingBaseEvent {
    /** The raw decoded stanza, kept for forward-compat parsing of fields the typed event does not expose. */
    readonly rawNode: BinaryNode
    readonly stanzaId?: string
    /** Resolved from the stanza's `from` attr. */
    readonly chatJid?: string
    /** Inner-payload discriminator (notification subtype, message kind, ...). */
    readonly stanzaType?: string
    /** `true` when the stanza arrived as part of an offline catch-up batch rather than live. */
    readonly offline?: boolean
}

/**
 * A received message's key. Extends the proto {@link WaMessageKey}
 * (`remoteJid`/`id`/`fromMe`/`participant`) with the message's addressing and
 * sender metadata. It stays assignable to `Proto.IMessageKey` (the extra fields
 * are ignored there) and can be passed verbatim to reply / edit / react /
 * revoke / pin / quote.
 */
export interface WaIncomingMessageKey extends WaMessageKey {
    readonly isGroup: boolean
    readonly isBroadcast: boolean
    readonly isNewsletter: boolean
    /** The `remoteJid`'s alternate addressing — the pn when addressed by lid, or vice-versa (1:1 chats). */
    readonly remoteJidAlt?: string
    /** The `participant`'s alternate addressing — the pn when addressed by lid, or vice-versa (group chats). */
    readonly participantAlt?: string
    /** Sender's device id — `0` when the source JID has no `:device` segment. */
    readonly senderDevice: number
    /**
     * Author's handle, without the `@`. Absent on self-authored 1:1 stanzas,
     * where the counterpart's is {@link recipientUsername} instead.
     */
    readonly senderUsername?: string
    readonly recipientJid?: string
    readonly recipientAlt?: string
    /** Recipient's handle, without the `@`. */
    readonly recipientUsername?: string
    /** Server-assigned message id (newsletters / channel messages). */
    readonly serverId?: number
}

export interface WaIncomingMessageEvent extends Omit<WaIncomingBaseEvent, 'chatJid' | 'stanzaId'> {
    /**
     * The message key: the proto fields (`remoteJid` = chat, `id` = stanza id,
     * `fromMe`, `participant` = author) plus chat/sender addressing metadata
     * (`isGroup`, `participantAlt`, ...). Pass it (or the whole event) verbatim to
     * reply / edit / react / revoke / pin / quote. `remoteJid`/`id` supersede the
     * old top-level `chatJid`/`stanzaId`.
     */
    readonly key: WaIncomingMessageKey
    /** Stanza `t` attr (seconds since epoch). */
    readonly timestampSeconds?: number
    /**
     * Disappearing-message TTL the sender attached to this message, in seconds.
     * Read from the first submessage carrying `contextInfo.expiration`
     * (`extendedTextMessage`, `imageMessage`, …). Undefined when the message is
     * not ephemeral.
     */
    readonly expirationSeconds?: number
    /** Sender's display name from the stanza's `notify` attr. */
    readonly pushName?: string
    readonly message?: Proto.IMessage
}

/**
 * An outbound message this client sent, surfaced with its decrypted
 * {@link Proto.IMessage} – the symmetric counterpart to
 * {@link WaIncomingMessageEvent}. Fires from {@link WaMessageCoordinator.send}
 * as the stanza is built, so plugins/loggers can observe outgoing content
 * (forwards, reactions, polls, media) that the encrypted `<message>` on the
 * wire does not reveal.
 */
export interface WaOutgoingMessageEvent {
    /** Destination jid (chat / group / status). */
    readonly to: string
    /** Outgoing stanza id, when assigned. */
    readonly id?: string
    /** The decrypted message proto being sent. */
    readonly message: Proto.IMessage
}

export interface WaIncomingProtocolMessageEvent extends WaIncomingMessageEvent {
    readonly protocolMessage: Proto.Message.IProtocolMessage
}

export type WaReceiptStatus = 'delivered' | 'read' | 'played' | 'inactive'

export interface WaIncomingReceiptEvent extends WaIncomingBaseEvent {
    readonly status: WaReceiptStatus
    /** True when the receipt came from another device of the current user (multi-device sync). */
    readonly fromSelfDevice: boolean
    readonly participantJid?: string
    /** The participant's handle, without the `@`. */
    readonly participantUsername?: string
    readonly recipientJid?: string
    /**
     * All message ids this receipt acknowledges. For batch read/delivery
     * receipts this is the `<list><item>` ids plus the top-level `stanzaId`;
     * for single receipts it is just `[stanzaId]`. Mirrors WhatsApp Web's
     * `externalIds`.
     */
    readonly messageIds: readonly string[]
}

/** `username` is populated only for `kind: 'set'`. */
export interface WaOwnUsernameNotificationEvent extends WaIncomingBaseEvent {
    readonly kind: 'set' | 'delete' | 'modify'
    readonly username: string | null
}

export interface WaIncomingPresenceEvent extends WaIncomingBaseEvent {
    readonly type: IncomingPresenceType
    /** Only populated for 1:1 chats when `type === 'unavailable'` and the peer ships a `last` attr. */
    readonly lastSeen?: PresenceLastSeen
    /** Only populated for group JIDs. Falls back to `0` when the server marks the group `unavailable`. */
    readonly groupOnlineCount?: number
}

export interface WaIncomingChatstateEvent extends WaIncomingBaseEvent {
    readonly state: ChatstateState
    readonly media?: ChatstateMedia
    readonly participantJid?: string
}

export interface WaIncomingCallEvent extends WaIncomingBaseEvent {
    /** Discriminator from the inner child tag (e.g. `offer`, `accept`, `terminate`). `unknown` when the child tag is missing or not recognized. */
    readonly type: WaCallType
    /** Original inner child tag, useful when `type === 'unknown'`. */
    readonly payloadTag?: string
    /** WhatsApp call identifier (from inner child `call-id`). */
    readonly callId?: string
    /** JID of the device that initiated the call. */
    readonly callCreatorJid?: string
    /** `sender_lid` attr from the outer `<call>` stanza – distinct from `callCreatorJid` which lives on the inner payload. */
    readonly senderLidJid?: string
    /** Phone-number JID of the caller, when present. */
    readonly callerPnJid?: string
    /** Group JID for group calls. */
    readonly groupJid?: string
    /** True when the call payload has a `<video/>` marker. */
    readonly isVideo: boolean
    readonly callerUsername?: string
    readonly callerCountryCode?: string
    readonly callerPushName?: string
    /** Peer platform string from the outer call stanza. */
    readonly peerPlatform?: string
    /** Peer app version string from the outer call stanza. */
    readonly peerAppVersion?: string
    /** Stanza timestamp (`t` attr, seconds since epoch). */
    readonly timestampSeconds?: number
    /** Stanza end-of-validity timestamp (`e` attr, seconds since epoch). */
    readonly endTimestampSeconds?: number
    /** Optional silence reason (e.g. `vc_wave_all`). */
    readonly silenceReason?: string
    /** Group participant snapshot, when the stanza includes `<group_info>`. */
    readonly groupInfo?: readonly WaCallGroupParticipant[]
}

export interface WaIncomingNotificationEvent extends WaIncomingBaseEvent {
    readonly notificationType?: string
    /**
     * Routing bucket the lib chose: `'core'` (a typed handler exists – this debug event
     * mirrors it), `'out_of_scope'` (recognized server type intentionally not modeled),
     * `'unknown'` (server type the lib has not seen), or `'info_bulletin'` (the dedicated
     * `info_bulletin` notification type).
     */
    readonly classification?: 'core' | 'out_of_scope' | 'unknown' | 'info_bulletin'
    /** Decoded payload bag for notifications without a dedicated typed event. */
    readonly details?: Readonly<Record<string, unknown>>
}

export interface WaMexNotificationGraphQlError {
    readonly message?: string
    readonly path?: readonly string[]
    readonly extensions?: {
        readonly error_code?: number
        readonly severity?: string
        readonly is_summary?: boolean
    }
}

export type WaMexNotificationOperationName =
    | 'UsernameSetNotification'
    | 'UsernameDeleteNotification'
    | 'UsernameUpdateNotification'
    | 'AccountSyncUsernameNotification'
    | 'TextStatusUpdateNotification'
    | 'TextStatusUpdateNotificationSideSub'
    | 'LidChangeNotification'
    | 'MessageCappingInfoNotification'
    | 'NotificationCommunityOwnerUpdate'
    | 'NotificationUserBrigadingUpdate'
    | 'NotificationUserReachoutTimelockUpdate'
    | 'NotificationIntegrityChallengeRequest'
    | 'NotificationScheduledMessagePost'
    | 'NotificationScheduledMessageReveal'
    | 'NotificationGroupPropertyUpdate'
    | 'NotificationGroupHiddenPropertyUpdate'
    | 'NotificationGroupSafetyCheckPropertyUpdate'
    | 'NotificationGroupMemberLinkPropertyUpdate'
    | 'NotificationGroupMemberShareGroupHistoryModePropertyUpdate'
    | 'NotificationGroupAppealStatusUpdate'
    | 'NotificationGroupLimitSharingPropertyUpdate'
    | 'NotificationNewsletterUserSettingChange'
    | 'NotificationNewsletterJoin'
    | 'NotificationNewsletterLeave'
    | 'NotificationNewsletterStateChange'
    | 'NotificationNewsletterAdminProfileUpdate'
    | 'NotificationNewsletterAdminMetadataUpdate'
    | 'NotificationNewsletterOwnerUpdate'
    | 'NotificationNewsletterUpdate'
    | 'NotificationNewsletterAdminPromote'
    | 'NotificationNewsletterAdminDemote'
    | 'NotificationNewsletterAdminInviteRevoke'
    | 'NotificationNewsletterWamoSubStatusChange'
    | 'NewsletterResponseStateUpdate'
    | 'NotificationNewsletterBlockUser'
    | 'NotificationNewsletterPaidPartnershipUpdate'
    | 'NotificationNewsletterMilestone'
    | 'MexNotificationEvent'
    | (string & {})

interface WaMexNotificationBaseFields extends WaIncomingBaseEvent {
    readonly operationName: WaMexNotificationOperationName
    readonly errors: readonly WaMexNotificationGraphQlError[]
}

export interface WaMexUsernameSetEvent extends WaMexNotificationBaseFields {
    readonly kind: 'username_set'
    readonly operationName: 'UsernameSetNotification'
    readonly lidJid: string
    readonly username: string
}

export interface WaMexUsernameDeleteEvent extends WaMexNotificationBaseFields {
    readonly kind: 'username_delete'
    readonly operationName: 'UsernameDeleteNotification'
    readonly lidJid: string
    /** `null` when the server omits the fallback display name (treat as cleared). */
    readonly displayName: string | null
}

export interface WaMexUsernameUpdateHintEvent extends WaMexNotificationBaseFields {
    readonly kind: 'username_update_hint'
    readonly operationName: 'UsernameUpdateNotification'
    readonly contactHash: string
}

export interface WaMexOwnUsernameSyncEvent extends WaMexNotificationBaseFields {
    readonly kind: 'own_username_sync'
    readonly operationName: 'AccountSyncUsernameNotification'
    readonly ownLidJid: string
    /** `null` means the username was removed. */
    readonly username: string | null
    readonly state: string | null
    readonly pin: string | null
}

export interface WaMexTextStatusUpdateEvent extends WaMexNotificationBaseFields {
    readonly kind: 'text_status_update'
    readonly operationName: 'TextStatusUpdateNotification'
    readonly jid: string
    /** `null` clears the status. */
    readonly text: string | null
    /** `null` clears the emoji. */
    readonly emoji: string | null
    readonly ephemeralDurationSec: number | null
    readonly lastUpdateTime: number | null
}

export interface WaMexTextStatusUpdateHintEvent extends WaMexNotificationBaseFields {
    readonly kind: 'text_status_update_hint'
    readonly operationName: 'TextStatusUpdateNotificationSideSub'
    readonly contactHash: string
}

export interface WaMexLidChangeEvent extends WaMexNotificationBaseFields {
    readonly kind: 'lid_change'
    readonly operationName: 'LidChangeNotification'
    readonly oldLidJid: string
    readonly newLidJid: string
}

export type WaMexMessageCappingStatus =
    | 'NONE'
    | 'FIRST_WARNING'
    | 'SECOND_WARNING'
    | 'CAPPED'
    | (string & {})

export interface WaMexMessageCappingEvent extends WaMexNotificationBaseFields {
    readonly kind: 'message_capping'
    readonly operationName: 'MessageCappingInfoNotification'
    readonly cappingStatus: WaMexMessageCappingStatus
    readonly oteStatus: string | null
    readonly mvStatus: string | null
    readonly totalQuota: number | null
    readonly usedQuota: number | null
    readonly cycleStartTimestamp: number | null
    readonly cycleEndTimestamp: number | null
    readonly serverSentTimestamp: number | null
}

export interface WaMexNotificationUnknownEvent extends WaMexNotificationBaseFields {
    /** Catch-all bucket for any `operationName` without a typed variant. */
    readonly kind: 'unknown'
    readonly data: unknown
}

export type WaMexNotificationEvent =
    | WaMexUsernameSetEvent
    | WaMexUsernameDeleteEvent
    | WaMexUsernameUpdateHintEvent
    | WaMexOwnUsernameSyncEvent
    | WaMexTextStatusUpdateEvent
    | WaMexTextStatusUpdateHintEvent
    | WaMexLidChangeEvent
    | WaMexMessageCappingEvent
    | WaMexNotificationUnknownEvent

export interface WaRegistrationCodeEvent extends WaIncomingBaseEvent {
    readonly code: string
    /** Expiry deadline (ms since epoch). */
    readonly expiryTimestampMs: number
    readonly fromDeviceId: string
}

export interface WaAccountTakeoverNoticeEvent extends WaIncomingBaseEvent {
    /** Opaque token to feed back into the takeover-decision API. */
    readonly serverToken: string
    /** Ms since epoch. */
    readonly attemptTimestampMs: number
    readonly newDeviceName?: string
    readonly newDevicePlatform?: string
    readonly newDeviceAppVersion?: string
}

/** Fields every `<notification type="hosted">` child event carries; `rawNode` holds the full stanza. */
interface WaHostedNotificationBaseFields extends WaIncomingBaseEvent {
    /** Product surface the change is about (e.g. `business_platform`, `ai_from_meta`). */
    readonly productSurface: string
}

/** A provider asked to onboard a hosted (coex) companion; carries the pairing nonce. */
export interface WaHostedOnboardingEvent extends WaHostedNotificationBaseFields {
    readonly kind: 'onboarding'
    /** When the nonce was issued (ms since epoch). */
    readonly creationTimestampMs: number
    /** How long the nonce stays valid after {@link creationTimestampMs}. */
    readonly validForMs: number
    readonly requestId: string
    readonly version: number
    readonly nonce: string
    readonly providerLogoUrl: string
    readonly providerName: string
}

/** The provider was disconnected from the account; its coex history state is cleared. */
export interface WaHostedOffboardingEvent extends WaHostedNotificationBaseFields {
    readonly kind: 'offboarding'
}

/** Onboarding progress for a product (`status` is `completed` once the hosted device is paired). */
export interface WaHostedOnboardingStatusEvent extends WaHostedNotificationBaseFields {
    readonly kind: 'onboarding_status'
    readonly status: string
    /** Id of the provider the status is about, when the stanza names it in `<provider_info>`. */
    readonly providerId?: string
}

/** Server-signed metadata for an authentication challenge raised by a provider. */
export interface WaHostedAuthChallengeMetadataEvent extends WaHostedNotificationBaseFields {
    readonly kind: 'auth_challenge_metadata'
    /** Challenge expiry (ms since epoch). */
    readonly expirationTimestampMs: number
    readonly serverSignedData: string
    readonly sessionId: string
    readonly providerId: string
    readonly providerName: string
}

/**
 * The server sent an empty `<sync/>` child. It carries no fields and no product surface;
 * the event only tells the application that it arrived.
 */
export interface WaHostedSyncEvent extends WaIncomingBaseEvent {
    readonly kind: 'sync'
    readonly productSurface?: undefined
}

export type WaHostedNotificationEvent =
    | WaHostedOnboardingEvent
    | WaHostedOffboardingEvent
    | WaHostedOnboardingStatusEvent
    | WaHostedAuthChallengeMetadataEvent
    | WaHostedSyncEvent

/** A hosted (coex) companion asked the primary for its full history. */
export interface WaCoexHistoryRequestedEvent {
    readonly requestId: string
    /** Business product the request named, when it did. */
    readonly businessProduct?: string
    /** Own device that sent the request. */
    readonly requesterJid: string
    /** Code answered to the requester; `REQUEST_SUCCESS` means the history chunks follow. */
    readonly responseCode: Proto.Message.PeerDataOperationRequestResponseMessage.PeerDataOperationResult.FullHistorySyncOnDemandResponseCode
}

export type WaAddonKind =
    | 'reaction'
    | 'poll_vote'
    | 'event_response'
    | 'comment'
    | 'message_edit'
    | 'event_edit'
    | 'poll_edit'
    | 'poll_add_option'

export interface WaIncomingAddonEvent extends Omit<WaIncomingBaseEvent, 'chatJid' | 'stanzaId'> {
    /**
     * The addon message's key (proto fields + addressing metadata). The sender is
     * `key.participant ?? key.remoteJid`. Supersedes the old `chatJid` / `stanzaId`
     * / `senderJid`.
     */
    readonly key: WaIncomingMessageKey
    readonly kind: WaAddonKind
    /** Stanza id of the parent message this addon attaches to. */
    readonly targetMessageId: string
    /** Decoded addon payload (shape varies per `kind`). */
    readonly decrypted: WaDecodedAddon
    /** Parent proto message the addon was extracted from. */
    readonly raw: Proto.IMessage
}

export interface WaIncomingBotChunkEvent extends Omit<WaIncomingBaseEvent, 'chatJid' | 'stanzaId'> {
    /**
     * The chunk message's key (proto fields + addressing metadata). The sender is
     * `key.participant ?? key.remoteJid`. Supersedes the old `chatJid` / `stanzaId`
     * / `senderJid`.
     */
    readonly key: WaIncomingMessageKey
    /** Stanza id of the parent bot reply the chunks reassemble into. */
    readonly targetMessageId: string
    readonly editType: WaBotMsgEditType
    readonly editTargetId?: string
    readonly saltId: string
    /** Decrypted bytes for this chunk – concat in arrival order until `editType` is `'full'` or `'last'`. */
    readonly plaintext: Uint8Array
    readonly message: Proto.IMessage
    readonly raw: Proto.IMessage
}

export interface WaIncomingFailureEvent extends WaIncomingBaseEvent {
    /** Server-side reason number (`reason` attr). Drives the client's logout/disconnect behavior – specific values trigger credential wipe. */
    readonly failureReason?: number
    readonly failureCode?: number
    readonly failureMessage?: string
    readonly failureUrl?: string
}

export interface WaIncomingUnhandledStanzaEvent extends WaIncomingBaseEvent {
    /** Short reason describing why the dispatcher did not match a typed handler. */
    readonly reason: string
}

/**
 * One decrypted `<enc>` payload, surfaced before the library decodes it.
 *
 * A payload that decrypts but does not decode is otherwise lost: decoding
 * throws, the stanza is reported through `debug_unhandled_stanza`, and the
 * bytes go with it – while the decryption has already advanced the ratchet, so
 * the same ciphertext will never decrypt again. Fires whether or not decoding
 * then succeeds, which is what makes the failing case observable at all.
 */
export interface WaIncomingDecryptedPayloadEvent extends WaIncomingBaseEvent {
    /**
     * Which `<enc>` of the stanza produced these bytes, counting from zero.
     *
     * A message addressed to several devices carries several, and their
     * ciphertexts are unrelated: attributing a payload to the wrong `<enc>`
     * attributes it to the wrong sender.
     */
    readonly encIndex: number
    /** The `<enc>` node's `type` attribute: `msg`, `pkmsg`, `skmsg`, … */
    readonly encType: string
    /** The plaintext, unpadded. A copy, so mutating it cannot alter the message the library delivers. */
    readonly plaintext: Uint8Array
}

/**
 * Why an incoming message arrived as a content-less placeholder. `view_once`: a
 * view-once already consumed elsewhere. `sender_drop`: a restricted chat whose
 * message can only be shown on the primary phone. `hosted`: a hosted account
 * whose message could not be fanned out. `bot`: a bot message whose fanout never
 * ran. `other`: a plain fanout placeholder – the only kind the primary device
 * resends.
 */
export type WaUnavailableMessageKind = 'view_once' | 'sender_drop' | 'hosted' | 'bot' | 'other'

export interface WaIncomingUnavailableMessageEvent extends Omit<
    WaIncomingBaseEvent,
    'chatJid' | 'stanzaId'
> {
    /** Which flavour of content the server signalled as unavailable. */
    readonly kind: WaUnavailableMessageKind
    /**
     * `true` when a resend was queued for the primary device; the payload then
     * arrives as a `message` event with the same key. Best-effort, like wa-web:
     * the request is not persisted, so a failed peer message is not retried.
     * `false` for the unrecoverable flavours, messages past the server age
     * window, and mobile-primary sessions.
     */
    readonly resendRequested: boolean
    /**
     * The message key (chat, stanza id, author, addressing metadata) – same
     * shape the `message` event carries, so it can be stored or correlated.
     */
    readonly key: WaIncomingMessageKey
    /** Stanza `t` attr (seconds since epoch). */
    readonly timestampSeconds?: number
    /** Sender's display name from the stanza's `notify` attr. */
    readonly pushName?: string
}

export interface WaIncomingErrorStanzaEvent extends WaIncomingBaseEvent {
    readonly code?: number
    readonly text?: string
}

export interface WaNewsletterPollVoteEntry {
    /** Hash to match against `pollCreation.options[].optionHash`. */
    readonly optionHash: Uint8Array
    readonly count?: number
}

export interface WaNewsletterReactionEntry {
    readonly code?: string
    readonly count?: number
}

export type WaNewsletterMessageUpdate =
    | {
          readonly kind: 'reaction'
          readonly isSender: boolean
          readonly revoked: boolean
          readonly reactions: ReadonlyArray<WaNewsletterReactionEntry>
      }
    | { readonly kind: 'revoke' }
    | { readonly kind: 'edit'; readonly plaintext: Uint8Array; readonly message: Proto.IMessage }
    | {
          readonly kind: 'poll_vote'
          readonly isSender: boolean
          readonly votes: ReadonlyArray<WaNewsletterPollVoteEntry>
      }
    | {
          readonly kind: 'counters'
          readonly views?: number
          readonly forwards?: number
          readonly responses?: number
      }

export interface WaIncomingNewsletterMessageUpdateEvent extends WaIncomingBaseEvent {
    readonly timestampSeconds?: number
    readonly parentMessageServerId?: number
    readonly update: WaNewsletterMessageUpdate
}

export type WaNewsletterEventAction =
    | 'subscribers_count_change'
    | 'live_updates'
    | 'membership_revoke'
    | 'admin_metadata_update'
    | 'unknown'

export interface WaIncomingNewsletterEvent extends WaIncomingBaseEvent {
    readonly newsletterJid: string
    readonly action: WaNewsletterEventAction
    readonly subType?: string
    /** Decoded payload bag for actions without dedicated fields. */
    readonly details?: Readonly<Record<string, unknown>>
}

export type WaGroupEventAction =
    | 'create'
    | 'add'
    | 'delete'
    | 'remove'
    | 'promote'
    | 'demote'
    | 'linked_group_promote'
    | 'linked_group_demote'
    | 'modify'
    | 'subject'
    | 'description'
    | 'restrict'
    | 'announce'
    | 'no_frequently_forwarded'
    | 'invite'
    | 'ephemeral'
    | 'revoke_invite'
    | 'suspend'
    | 'growth_locked'
    | 'growth_unlocked'
    | 'link'
    | 'unlink'
    | 'membership_approval_mode'
    | 'membership_approval_request'
    | 'created_membership_requests'
    | 'revoked_membership_requests'
    | 'allow_non_admin_sub_group_creation'
    | 'allow_admin_reports'
    | 'admin_reports'
    | 'created_sub_group_suggestion'
    | 'revoked_sub_group_suggestions'
    | 'change_number'
    | 'member_add_mode'
    | 'auto_add_disabled'
    | 'is_capi_hosted_group'
    | 'group_safety_check'
    | 'limit_sharing_enabled'
    | 'missing_participant_identification'

export interface WaGroupEventParticipant {
    /** Primary participant addressing as carried in the stanza – LID or PN. */
    readonly jid?: string
    /** Role label from the participant's `type` attr (`'admin'`, `'superadmin'`, or absent for plain members). */
    readonly role?: string
    readonly lidJid?: string
    readonly phoneJid?: string
    readonly displayName?: string
    readonly username?: string
    /** Ephemeral TTL the participant joined under, in seconds (set on `add`). */
    readonly expirationSeconds?: number
}

export interface WaGroupEventLinkedGroup {
    readonly jid?: string
    readonly subject?: string
    readonly subjectTimestampSeconds?: number
    /** `true` when the linked subgroup stanza carries a `<hidden_group/>` marker. */
    readonly hiddenSubgroup?: boolean
}

export interface WaGroupEventMembershipRequest {
    readonly jid?: string
    readonly username?: string
    readonly phoneJid?: string
}

export interface WaGroupEventSubgroupSuggestion {
    readonly groupJid?: string
    readonly ownerJid?: string
    readonly subject?: string
    readonly description?: string
    readonly timestampSeconds?: number
    /** `true` when the suggestion points at an existing group; `false` when it would create one. */
    readonly isExistingGroup?: boolean
    readonly participantCount?: number
    readonly reason?: string
}

export type WaBusinessEventAction =
    | 'verified_name_update'
    | 'verified_name_stale'
    | 'business_removed'
    | 'profile_update'
    | 'product_update'
    | 'collection_update'
    | 'subscriptions_update'

export interface WaBusinessCategory {
    readonly id: string
    readonly name: string
}

export interface WaBusinessHoursEntry {
    readonly dayOfWeek: WaBusinessHoursDay
    readonly mode: WaBusinessHoursMode
    readonly openTime?: number
    readonly closeTime?: number
}

export interface WaBusinessHours {
    readonly timezone?: string
    readonly config: readonly WaBusinessHoursEntry[]
}

export interface WaBusinessWebsite {
    readonly url: string
}

export interface WaBusinessProfileResult {
    readonly jid: string
    readonly tag?: string
    readonly description?: string
    readonly address?: string
    readonly email?: string
    readonly websites?: readonly WaBusinessWebsite[]
    readonly categories?: readonly WaBusinessCategory[]
    readonly businessHours?: WaBusinessHours
    readonly latitude?: number
    readonly longitude?: number
    readonly profileOptions?: Readonly<Record<string, string>>
}

export interface WaVerifiedNamePrivacyMode {
    readonly actualActors: number
    readonly hostStorage: number
    readonly privacyModeTs: number
}

export interface WaVerifiedNameResult {
    readonly name?: string
    readonly level?: string
    readonly serial?: string
    readonly isApi: boolean
    readonly isSmb: boolean
    readonly privacyMode?: WaVerifiedNamePrivacyMode
}

export interface WaBusinessCollectionUpdate {
    readonly id: string
    readonly reviewStatus?: string
    readonly rejectReason?: string
    readonly commerceUrl?: string
}

export interface WaBusinessSubscription {
    readonly id: string
    readonly status: string
    readonly tier?: number
    readonly source?: string
    readonly startTime?: number
    readonly creationTime?: number
    readonly expirationDate?: number
}

export interface WaBusinessFeatureFlag {
    readonly name: string
    readonly enabled: boolean
    readonly expirationTime?: number
    readonly limit?: number
}

export interface WaBusinessEvent extends WaIncomingBaseEvent {
    readonly action: WaBusinessEventAction
    readonly timestampSeconds?: number
    /** Set on `verified_name_update`, `business_removed` (when the stanza identifies the business by JID), and `profile_update` (falls back to the stanza's `from` attr). */
    readonly bizJid?: string
    /** Certificate / payload hash on `verified_name_stale`, `business_removed` (when identified by hash), and `profile_update` (when the server signals just an unchanged hash). */
    readonly bizHash?: string
    /** Set on `verified_name_update`. */
    readonly verifiedName?: WaVerifiedNameResult
    /** Set on `product_update`. */
    readonly productIds?: readonly string[]
    /** Set on `collection_update`. */
    readonly collections?: readonly WaBusinessCollectionUpdate[]
    /** Set on `subscriptions_update`. Empty array when the stanza only carries feature flags. */
    readonly subscriptions?: readonly WaBusinessSubscription[]
    /** Set on `subscriptions_update`. Empty array when the stanza only carries subscriptions. */
    readonly featureFlags?: readonly WaBusinessFeatureFlag[]
}

export type WaPictureEventAction = 'set' | 'delete' | 'request' | 'set_avatar'

export interface WaPictureEvent extends WaIncomingBaseEvent {
    readonly action: WaPictureEventAction
    /** Entity whose picture changed (contact, group, community). */
    readonly targetJid?: string
    /** Actor that performed the change, when distinct from `targetJid`. */
    readonly authorJid?: string
    readonly timestampSeconds?: number
    /** Only populated on `action === 'set'`. Pass to the picture-fetch API to download the new bytes. */
    readonly pictureId?: number
    readonly contactHash?: string
}

export interface WaGroupEvent extends WaIncomingBaseEvent {
    /** Inner action node, kept for forward-compat parsing of fields the typed event does not expose. */
    readonly rawActionNode: BinaryNode
    /** Same value as `chatJid` – exposed under the group-specific name for clarity. */
    readonly groupJid?: string
    /** Actor that triggered the action (`participant` attr on the notification). */
    readonly authorJid?: string
    readonly timestampSeconds?: number
    readonly action: WaGroupEventAction
    /** Set on add / remove / promote / demote / invite. */
    readonly participants?: readonly WaGroupEventParticipant[]
    /** Set on `linked_group_*` / `link` / `unlink`. */
    readonly linkedGroups?: readonly WaGroupEventLinkedGroup[]
    /** Set on `created_membership_requests` / `revoked_membership_requests`. */
    readonly membershipRequests?: readonly WaGroupEventMembershipRequest[]
    /** Set on `created_sub_group_suggestion` / `revoked_sub_group_suggestions`. */
    readonly subgroupSuggestions?: readonly WaGroupEventSubgroupSuggestion[]
    readonly contextGroupJid?: string
    readonly requestMethod?: string
    /** Set on `subject`. */
    readonly subject?: string
    readonly subjectOwnerJid?: string
    /** Set on `description`. */
    readonly description?: string
    readonly descriptionId?: string
    /** Set on `invite` / `revoke_invite`. */
    readonly code?: string
    /** Set on `ephemeral`. */
    readonly expirationSeconds?: number
    readonly mode?: string
    readonly enabled?: boolean
    readonly reason?: string
    /** Decoded payload bag for actions without dedicated fields above. */
    readonly details?: Readonly<Record<string, unknown>>
}

/** Identifies one history-sync chunk; chunks can be processed concurrently. */
export interface WaHistorySyncChunkRef {
    /** Id of the protocol message that carried the notification. */
    readonly id: string
    /** Numeric value of `proto.Message.HistorySyncType` (`RECENT`, `ON_DEMAND`, …). */
    readonly syncType: number
}

type WaHistorySyncElement<T> = T extends readonly (infer E)[] ? E : T
type WaHistorySyncKey = Exclude<
    keyof Proto.IHistorySync,
    'syncType' | 'conversations' | '$unknowns'
>

/**
 * One decoded record of a history-sync chunk. `kind` is the `HistorySync` field it
 * came from, one element per item for repeated fields; `syncType` rides on the chunk ref.
 * Conversation messages precede their metadata on the wire, so they stream out first as
 * `conversations.messages` and the conversation arrives at its close, without `messages`.
 */
export type WaHistorySyncItem =
    | {
          [K in WaHistorySyncKey]-?: {
              readonly kind: K
              readonly value: NonNullable<WaHistorySyncElement<NonNullable<Proto.IHistorySync[K]>>>
          }
      }[WaHistorySyncKey]
    | { readonly kind: 'conversations'; readonly value: Omit<Proto.IConversation, 'messages'> }
    | {
          readonly kind: 'conversations.messages'
          readonly conversationId: string
          /** Includes stubs and records without content, which the stores skip. */
          readonly value: Proto.IHistorySyncMsg
      }

export interface WaHistorySyncSink {
    /**
     * Called per record in wire order. A returned promise pauses the stream until
     * it settles; a throw or rejection aborts the chunk. Items arrive before the
     * chunk MAC is verified.
     */
    item(item: WaHistorySyncItem, chunk: WaHistorySyncChunkRef): void | Promise<void>
    /** Called once the chunk verified and applied; the receipt goes out after it resolves. */
    commit?(chunk: WaHistorySyncChunkEvent): void | Promise<void>
    /**
     * Called when the chunk fails after items may have been delivered. The primary
     * resends it, so items repeat: dedupe by `key.id`.
     */
    abort?(chunk: WaHistorySyncChunkRef, error: Error): void | Promise<void>
}

export interface WaHistorySyncChunkEvent extends WaHistorySyncChunkRef {
    readonly messagesCount: number
    readonly conversationsCount: number
    readonly pushnamesCount: number
    readonly inlineContactsCount: number
    readonly chunkOrder?: number
    /** Server-reported progress, 0–100. */
    readonly progress?: number
}

/**
 * A group-history bundle shared with this account after it joined a group,
 * already downloaded, filtered and persisted. Emitted once per bundle, only
 * when `history.groupBundles` is enabled.
 */
export interface WaGroupHistoryBundleEvent {
    readonly groupJid: string
    /** Member who shared the history. */
    readonly senderJid?: string
    /** Stanza id of the message that carried the bundle. */
    readonly bundleMessageId?: string
    /** Messages persisted from this bundle, after filtering. */
    readonly messagesCount: number
    /** Pinned messages older than the shared window, exempt from the age cutoff. */
    readonly outOfWindowPinsCount: number
    /** Entries skipped as stubs, foreign-chat, ephemeral-expired or too old. */
    readonly droppedCount: number
    /** Oldest persisted message timestamp, in ms. */
    readonly oldestTimestampMs?: number
    /**
     * Members the sender addressed the bundle to (PN or LID form). Copied out
     * of the decoded payload, so mutating it cannot corrupt the message proto
     * the `message` event handed to the same listener.
     */
    readonly historyReceivers: readonly string[]
}

/** WhatsApp Business agent as displayed for this linked device. */
export interface WaBusinessAgent {
    readonly id: string
    readonly name: string
    /** The primary device is 0. Missing device IDs are -1. */
    readonly deviceId: number
    readonly deleted: boolean
    readonly currentDevice: boolean
}

/** A removed roster entry has a null agent. Soft-deleted entries retain their data. */
export interface WaAgentUpdate {
    readonly agentId: string
    readonly agent: WaBusinessAgent | null
}

/** A null agent ID clears the assignment. Reassignment replaces the previous ID. */
export interface WaChatAssignmentUpdate {
    readonly chatJid: string
    readonly agentId: string | null
}

export type WaAppStateMutationSource = 'snapshot' | 'patch' | 'local'

type MutationEventBase = {
    readonly source: WaAppStateMutationSource
    readonly collection: AppStateCollectionName
    readonly version: number
    readonly timestamp: number
    readonly _raw: {
        readonly index: string
        readonly indexParts: readonly string[]
        readonly value: Proto.ISyncActionValue | null
    }
}

export type WaAppStateMutationEvent = {
    readonly [K in WaAppstateActionKey]:
        | ({ readonly schema: K; readonly operation: 'set' } & MutationEventBase &
              WaAppstateIndexArgs<K> &
              WaAppstateLegacyIndexArgs<K> &
              Partial<DataForKey<K>>)
        | ({ readonly schema: K; readonly operation: 'remove' } & MutationEventBase &
              WaAppstateIndexArgs<K> &
              WaAppstateLegacyIndexArgs<K>)
}[WaAppstateActionKey]

/**
 * Listener shared by the inbound `mutation` and outbound `mutation_send`
 * events. A single named alias so the (large) `WaAppStateMutationEvent` union
 * is referenced once by the event map rather than expanded per event.
 */
type WaAppStateMutationListener = (event: WaAppStateMutationEvent) => void

export type WaConnectionEvent =
    | {
          readonly status: 'open'
          readonly reason: WaConnectionOpenReason
          readonly code: null
          readonly isLogout: false
          /** `true` for the first session after a fresh pair, `false` on resume. */
          readonly isNewLogin: boolean
      }
    | {
          readonly status: 'close'
          readonly reason: WaDisconnectReason
          /** `null` for client-initiated closes; populated when the server / transport emits one. */
          readonly code: WaConnectionCode | null
          /** `true` means the device was unlinked – do not reconnect, re-pair. */
          readonly isLogout: boolean
          readonly isNewLogin: false
      }

/**
 * Type-safe event map for {@link WaClient}. Subscribe with
 * `client.on('event_name', (event) => ...)` and the payload is inferred.
 *
 * Events fall into a few groups: **auth** (`auth_*` – pairing flow),
 * **connection** (`connection`, `offline_resume`, `stream_failure`),
 * **messaging** (`message`, `message_addon`, `message_bot_chunk`,
 * `message_protocol`, `receipt`), **chat/presence**, per-feature
 * (`newsletter*`, `group`, `business`, `picture`, `mutation`,
 * `history_sync_chunk`, `mex_notification`, `call`), **mobile-only**
 * (`mobile_*`), and **debug_** (raw stanzas/frames – opt-in observability).
 */
export interface WaClientEventMap {
    /**
     * Pairing QR refresh – emitted while {@link WaClient.connect} runs and the
     * device has not been linked yet. `qr` is the string the phone scans;
     * `ttlMs` is the time until the next refresh (a new event will fire then).
     */
    readonly auth_qr: (event: { readonly qr: string; readonly ttlMs: number }) => void
    /** 8-character pairing code (link-code flow) – emitted after `requestPairingCode` returns. */
    readonly auth_pairing_code: (event: { readonly code: string }) => void
    /**
     * The server is ready to receive pairing input. `forceManual: true` means
     * the QR refresh budget was exhausted, or a pending pairing code could not
     * be registered again after a reconnect, and the user must request a fresh
     * one (e.g. via the link-code flow).
     */
    readonly auth_pairing_required: (event: { readonly forceManual: boolean }) => void
    /**
     * Pairing succeeded – `credentials.meJid` is now populated. The client
     * persists the credentials before this event fires; `connect()` resolves
     * shortly after.
     */
    readonly auth_paired: (event: { readonly credentials: WaAuthCredentials }) => void
    /**
     * The server is forcing a passkey (Shortcake) to link this device – emitted
     * when the server pushes the prologue request. `hasSigner` is `true` when a
     * `signPasskeyAssertion` is configured (the handshake proceeds) and `false`
     * when none is set (the request is acked but the link cannot complete
     * headless, so the user should be told a passkey is required).
     */
    readonly auth_passkey_required: (event: { readonly hasSigner: boolean }) => void
    /**
     * Connection-state transitions: `'open'` (handshake + auth complete),
     * `'connecting'`, or `'close'` (with a `reason` and optional `code`). The
     * client does **not** auto-reconnect on close – call {@link WaClient.connect} again.
     */
    readonly connection: (event: WaConnectionEvent) => void
    /**
     * An inbound `<message>` stanza was decrypted. The payload includes the
     * raw stanza, the decrypted {@link Proto.IMessage}, and resolved sender/
     * chat JIDs. Reply with {@link WaMessageCoordinator.send} (use
     * `options.quote` for threads).
     */
    readonly message: (event: WaIncomingMessageEvent) => void
    /**
     * An outbound message this client is sending, with its decrypted
     * {@link Proto.IMessage} – the symmetric counterpart to `message`. Lets
     * plugins/loggers observe outgoing content (forwards, reactions, polls,
     * media) the encrypted wire stanza hides.
     */
    readonly message_send: (event: WaOutgoingMessageEvent) => void
    /**
     * A decrypted addon (poll vote, reaction, edit, comment, ...) attached to
     * a previous message. Fires unless `addons.autoDecrypt` is explicitly
     * set to `false`, and the parent message secret is available in the
     * `messageSecret` cache or the `messages` store.
     */
    readonly message_addon: (event: WaIncomingAddonEvent) => void
    /**
     * A streaming bot chunk (Meta-AI reply piece). Fires per chunk – concat
     * the `plaintext` in arrival order until you see the `editType === 'full'`
     * or `'last'` terminator.
     */
    readonly message_bot_chunk: (event: WaIncomingBotChunkEvent) => void
    /**
     * A decoded `protocolMessage` (revoke, ephemeral-setting change, history
     * sync notification, etc.) extracted from an incoming message. The plain
     * `message` event also fires for the same stanza; this one gives you the
     * typed protocol payload directly.
     */
    readonly message_protocol: (event: WaIncomingProtocolMessageEvent) => void
    /**
     * A message the server delivered as a content-less placeholder. The lib acks
     * it and emits this instead of a `message` event for the same stanza. A plain
     * fanout placeholder is asked back from the primary device and arrives later
     * as a `message` event (see `event.resendRequested`); a consumed view-once, a
     * restricted-chat (`sender_drop`) message, or a hosted/bot message that could
     * not be fanned out is never resent.
     */
    readonly message_unavailable: (event: WaIncomingUnavailableMessageEvent) => void
    /**
     * Inbound `<receipt>` for an outgoing message – delivery, read, played,
     * server, etc. Use this to track message ACK progression.
     */
    readonly receipt: (event: WaIncomingReceiptEvent) => void
    /** A newsletter (channel) event – create/update/follow/etc. or admin actions. */
    readonly newsletter: (event: WaIncomingNewsletterEvent) => void
    /** Newsletter message update – edit, react, view-count, poll-vote changes. */
    readonly newsletter_message_update: (event: WaIncomingNewsletterMessageUpdateEvent) => void
    /**
     * Peer presence (online / offline / last-seen). Only delivered for JIDs
     * the client previously subscribed via {@link WaPresenceCoordinator.subscribe}.
     */
    readonly presence: (event: WaIncomingPresenceEvent) => void
    /** Peer chatstate (typing / recording / paused) – also requires an active presence subscription. */
    readonly chatstate: (event: WaIncomingChatstateEvent) => void
    /** Incoming call signaling (offer / accept / reject / terminate). Read-only – this client doesn't place calls. */
    readonly call: (event: WaIncomingCallEvent) => void
    /**
     * MEX (GraphQL-over-noise) push notification – typed shape varies per
     * operation. Use the discriminator (`event.operationName`) or fall back
     * to the unknown variant for forward-compat.
     */
    readonly mex_notification: (event: WaMexNotificationEvent) => void
    /** Group lifecycle event – create, subject/description change, participant add/remove/promote/demote, leave, etc. */
    readonly group: (event: WaGroupEvent) => void
    /** Business profile change – verified name, profile updates, cover photo changes. */
    readonly business: (event: WaBusinessEvent) => void
    /** Profile/group/community picture change notification – the new picture must still be fetched explicitly. */
    readonly picture: (event: WaPictureEvent) => void
    /**
     * The account's privacy, refetched after the primary or another companion
     * changed it: the full category set plus any disallowed list the server
     * reported. The two halves are read by separate queries, so a change
     * landing mid-refresh can leave them describing slightly different server
     * states - the payload is exactly what
     * {@link WaPrivacyCoordinator.refreshFromAccountSync} returns.
     *
     * Two paths trigger it: the live `account_sync` notification (debounced,
     * so a burst of changes on the phone collapses into one refresh) and the
     * `account_sync` dirty bit that catches a session up after being offline.
     * Neither is trusted for its payload - the values always come from a
     * fresh read. Categories the library does not model are dropped.
     */
    readonly privacy: (event: WaPrivacyAccountSyncResult) => void
    /**
     * The account blocklist after a block/unblock made on another device -
     * same refetch path as `privacy`, from its own account-sync protocol. The
     * payload is the full list ({@link WaPrivacyCoordinator.getBlocklist}'s
     * shape), never a delta.
     */
    readonly blocklist: (event: WaBlocklistResult) => void
    /**
     * The account's own username changed on another device. `'modify'` is a
     * payload-less hint - refetch with
     * {@link WaProfileCoordinator.getOwnUsername}. Accounts on the MEX
     * account-sync path get a `mex_notification` instead, not both.
     */
    readonly own_username: (event: WaOwnUsernameNotificationEvent) => void
    /**
     * A parsed app-state mutation arriving from a sync – chat mute/star/read/
     * pin/archive/contact/label/etc. changed on another device. Inbound only;
     * this client's own outbound actions surface on `mutation_send`. Use the
     * discriminator (`event.schema`) to branch on the mutation kind.
     */
    readonly mutation: WaAppStateMutationListener
    /**
     * An app-state action this client is sending (mute/star/read/pin/archive/
     * clear/delete/…) surfaced at action time – the outbound counterpart to
     * `mutation`, symmetric to how `message_send` pairs with `message`.
     * `event.source` is always `'local'`. Optimistic: emitted as the mutation
     * is enqueued, before the server flush confirms it.
     */
    readonly mutation_send: WaAppStateMutationListener
    /**
     * One chunk of history-sync data, fired both during the initial
     * bootstrap that the primary device pushes after pairing and for any
     * on-demand backfill triggered by `message.requestHistorySync`.
     * Multiple chunks per sync; track `event.progress` for completion.
     * Skipped only when `history.enabled` is explicitly `false`.
     */
    readonly history_sync_chunk: (event: WaHistorySyncChunkEvent) => void
    /**
     * A group-history bundle another member shared with this account after it
     * joined a group, already downloaded and persisted. Requires
     * `history.groupBundles: true` - the download is opt-in because a third
     * party triggers it.
     */
    readonly group_history_bundle: (event: WaGroupHistoryBundleEvent) => void
    /**
     * Offline-message queue progress after a reconnect (`'resuming'` ticks
     * with `remainingStanzas`, then `'complete'`). Useful to defer UI updates
     * until the catch-up finishes.
     */
    readonly offline_resume: (event: WaOfflineResumeEvent) => void
    /**
     * Preview manifest of the offline queue, sent just before the flush. Not
     * guaranteed to arrive - use `offline_resume` for progress, never this.
     */
    readonly offline_thread_metadata: (event: WaOfflineThreadMetadataEvent) => void
    /**
     * Fatal stream-level error from the server (e.g. logged out from another
     * device, stream conflict). The connection will close right after.
     */
    readonly stream_failure: (event: WaIncomingFailureEvent) => void
    /**
     * Server-sent error on a specific outgoing stanza – id mismatch, bad
     * request, throttling. The matching pending operation will already have
     * rejected; this event surfaces context for diagnostics.
     */
    readonly stanza_error: (event: WaIncomingErrorStanzaEvent) => void

    /**
     * SMS/voice verification code prompt during mobile-flow registration  -
     * only fires when using `mobileTransport`. Read the code from the
     * phone and feed it back via the registration API.
     */
    readonly mobile_registration_code: (event: WaRegistrationCodeEvent) => void
    /**
     * Account-takeover warning sent during mobile-flow registration when the
     * number is already linked to another device. Only relevant under
     * `mobileTransport`.
     */
    readonly mobile_account_takeover_notice: (event: WaAccountTakeoverNoticeEvent) => void

    /** A companion device was linked from this mobile-primary account. */
    readonly companion_host_linked: (result: {
        readonly deviceJid: string
        readonly keyIndex: number
        /** `true` when the linked device is the hosted (Cloud API) one. */
        readonly hosted?: boolean
    }) => void
    /** A hosted companion device was revoked / unlinked. */
    readonly companion_host_revoked: (payload: { readonly deviceJid: string }) => void
    /** A companion-host link or provisioning operation failed. */
    readonly companion_host_error: (error: Error) => void
    /**
     * `<notification type="hosted">` child: a coex provider was onboarded,
     * offboarded, changed onboarding status, raised an auth challenge, or the
     * server sent an empty `sync`. For `offboarding` and a completed
     * `onboarding_status` the primary's history consent state is already
     * updated when this fires (a failed update is only logged as a warning).
     */
    readonly hosted_notification: (event: WaHostedNotificationEvent) => void
    /**
     * A hosted (coex) companion asked for its full history and the primary
     * answered; `responseCode` is the `FullHistorySyncOnDemandResponseCode` sent
     * back. On `0` the history chunks follow.
     */
    readonly coex_history_requested: (event: WaCoexHistoryRequestedEvent) => void

    /** **debug** – the success node closing the noise handshake; emitted before `connection: { status: 'open' }`. */
    readonly debug_connection_success: (event: { readonly node: BinaryNode }) => void
    /** **debug** – every inbound `<notification>` stanza, regardless of whether a typed handler matched. */
    readonly debug_notification: (event: WaIncomingNotificationEvent) => void
    /** **debug** – trusted-contact-token cache updates (issue / refresh / clear). */
    readonly debug_privacy_token: (event: WaPrivacyTokenUpdateEvent) => void
    /** **debug** – any error surfaced through the client error pipeline (already logged). */
    readonly debug_client_error: (event: { readonly error: Error }) => void
    /**
     * **debug** – incoming stanzas with no registered handler (lets you spot protocol features
     * the lib doesn't model yet). An unhandled `<status>` is acked before this fires, provided it
     * carries `id`, `from` and `type`.
     */
    readonly debug_unhandled_stanza: (event: WaIncomingUnhandledStanzaEvent) => void
    /** **debug** – each decrypted `<enc>` payload, before the library decodes it (fires even when decoding then fails). */
    readonly debug_decrypted_payload: (event: WaIncomingDecryptedPayloadEvent) => void
    /** **debug** – raw inbound noise frame bytes (before binary-node decode). */
    readonly debug_transport_frame_in: (event: { readonly frame: Uint8Array }) => void
    /** **debug** – raw outbound noise frame bytes (after binary-node encode). */
    readonly debug_transport_frame_out: (event: { readonly frame: Uint8Array }) => void
    /** **debug** – decoded inbound {@link BinaryNode} plus its source frame. */
    readonly debug_transport_node_in: (event: {
        readonly node: BinaryNode
        readonly frame: Uint8Array
    }) => void
    /** **debug** – outbound {@link BinaryNode} plus the encoded frame about to ship. */
    readonly debug_transport_node_out: (event: {
        readonly node: BinaryNode
        readonly frame: Uint8Array
    }) => void
    /** **debug** – a frame that failed binary-node decoding (corrupted/unsupported). */
    readonly debug_transport_decode_error: (event: {
        readonly error: Error
        readonly frame: Uint8Array
    }) => void
}

export interface WaOfflineResumeEvent {
    readonly status: 'resuming' | 'complete'
    readonly totalStanzas: number
    /**
     * Stanzas still outstanding against `totalStanzas`, counted down from the
     * server's preview figure. That figure is an estimate, so a clean finish
     * can still report a small non-zero remainder. Read it together with
     * `forced`: a remainder alongside `forced: true` is the case where the
     * flush was cut short and the rest stays queued for the next connection.
     */
    readonly remainingStanzas: number
    /**
     * `true` when the resume was closed by the client because the server went
     * quiet for 60s instead of by the server's terminal `offline` bulletin.
     * Pair with `remainingStanzas` to tell a clean finish from a cut-short one.
     */
    readonly forced: boolean
}

export interface WaOfflineThreadPreview {
    /** User (`@lid`/`@s.whatsapp.net`) or group (`@g.us`) jid. */
    readonly jid: string
    /** Unix seconds of the most recent queued stanza for this thread. */
    readonly timestampSeconds: number
}

export interface WaOfflineThreadReadWatermark {
    readonly jid: string
    /** Unix seconds up to which the peer has already read this thread. */
    readonly readTimestampSeconds: number
}

/**
 * Which threads have queued traffic, announced right before the offline flush.
 * Informational only - every listed thread still delivers its stanzas
 * normally. All fields but `threads` depend on server gating and are commonly
 * absent.
 */
export interface WaOfflineThreadMetadataEvent {
    readonly threads: readonly WaOfflineThreadPreview[]
    readonly readWatermarks?: readonly WaOfflineThreadReadWatermark[]
    /** Status-update backlog still queued behind this flush. */
    readonly pendingStatusMessages?: {
        readonly count: number
        readonly jids: readonly string[]
    }
    /** Notification backlog still queued behind this flush. */
    readonly pendingNotifications?: {
        readonly count: number
    }
}

export interface WaPrivacyTokenUpdateEvent {
    /** Peer whose trusted-contact-token (TC token) changed. */
    readonly jid: string
    readonly timestampS: number
    readonly type: string
    /** Live `'notification'` vs. backfill via `'history_sync'`. */
    readonly source: 'notification' | 'history_sync'
}

/** Includes Business events while preserving the original required event map. */
export interface WaClientEventsWithAssignments extends WaClientEventMap {
    /** WhatsApp Business roster upsert or removal. */
    readonly agent_update: (event: WaAgentUpdate) => void
    /** WhatsApp Business chat assigned, reassigned or unassigned. */
    readonly chat_assignment_update: (event: WaChatAssignmentUpdate) => void
}
