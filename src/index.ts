export { WaClient } from '@client'
export { defineWaClientPlugin } from '@client/plugins'
export type { WaClientDependencies } from '@client/WaClientFactory'
export type {
    WaClientEventMap,
    WaClientOptions,
    WaClientProxyOptions,
    WaDownloadMediaOptions,
    WaGroupHistoryBundleEvent,
    WaHistorySyncChunkEvent,
    WaHistorySyncChunkRef,
    WaHistorySyncItem,
    WaHistorySyncOptions,
    WaHistorySyncSink,
    WaWriteBehindOptions
} from '@client/types'
export type { WaClientPluginContext, WaClientPluginDefinition } from '@client/plugins'
export type {
    WaMediaUploadResult,
    WaMessageCoordinator,
    WaShareGroupHistoryInput,
    WaShareGroupHistoryResult,
    WaSyncSignalSessionOptions,
    WaUploadMediaOptions,
    WaUploadMediaType
} from '@client/coordinators/WaMessageCoordinator'
export type {
    WaAccountTakeoverNoticeEvent,
    WaAppStateMutationEvent,
    WaAppStateMutationSource,
    WaBusinessEvent,
    WaBusinessEventAction,
    WaBusinessProfileResult,
    WaCoexHistoryRequestedEvent,
    WaConnectionEvent,
    WaGroupEvent,
    WaGroupEventAction,
    WaGroupEventLinkedGroup,
    WaGroupEventMembershipRequest,
    WaGroupEventParticipant,
    WaGroupEventSubgroupSuggestion,
    WaHostedAuthChallengeMetadataEvent,
    WaHostedNotificationEvent,
    WaHostedOffboardingEvent,
    WaHostedOnboardingEvent,
    WaHostedOnboardingStatusEvent,
    WaHostedSyncEvent,
    WaIgnoreKey,
    WaIgnoreKeyContext,
    WaIgnoreKeyPredicate,
    WaIgnoreStanzaKind,
    WaIncomingAddonEvent,
    WaIncomingBaseEvent,
    WaIncomingBotChunkEvent,
    WaIncomingCallEvent,
    WaIncomingChatstateEvent,
    WaIncomingErrorStanzaEvent,
    WaIncomingFailureEvent,
    WaIncomingDecryptedPayloadEvent,
    WaIncomingMessageEvent,
    WaIncomingMessageKey,
    WaIncomingNewsletterEvent,
    WaIncomingNewsletterMessageUpdateEvent,
    WaIncomingNodeHandler,
    WaIncomingNodeHandlerRegistration,
    WaIncomingNotificationEvent,
    WaIncomingPresenceEvent,
    WaIncomingProtocolMessageEvent,
    WaIncomingReceiptEvent,
    WaIncomingStanzaFilter,
    WaIncomingUnavailableMessageEvent,
    WaIncomingUnhandledStanzaEvent,
    WaMexLidChangeEvent,
    WaMexMessageCappingEvent,
    WaMexMessageCappingStatus,
    WaMexNotificationEvent,
    WaMexNotificationGraphQlError,
    WaMexNotificationOperationName,
    WaMexNotificationUnknownEvent,
    WaMexOwnUsernameSyncEvent,
    WaMexTextStatusUpdateEvent,
    WaMexTextStatusUpdateHintEvent,
    WaMexUsernameDeleteEvent,
    WaMexUsernameSetEvent,
    WaMexUsernameUpdateHintEvent,
    WaOfflineResumeEvent,
    WaOfflineThreadMetadataEvent,
    WaOfflineThreadPreview,
    WaOfflineThreadReadWatermark,
    WaOutgoingMessageEvent,
    WaOwnUsernameNotificationEvent,
    WaPictureEvent,
    WaPictureEventAction,
    WaPrivacyTokenUpdateEvent,
    WaReceiptStatus,
    WaRegistrationCodeEvent,
    WaSendMessageOptions,
    WaUnavailableMessageKind,
    WaVerifiedNameResult,
    WaAddonKind,
    WaNewsletterEventAction,
    WaNewsletterMessageUpdate,
    WaNewsletterPollVoteEntry,
    WaNewsletterReactionEntry
} from '@client/types'
export type {
    WaAppStateMutationCoordinator,
    WaBroadcastListParticipant,
    WaSetBroadcastListInput,
    WaSetStatusPrivacyInput
} from '@client/coordinators/WaAppStateMutationCoordinator'
export type {
    WaBotCoordinator,
    WaBotInfo,
    WaBotPosingAsProfessional,
    WaBotProfileCommand,
    WaBotProfilePrompt,
    WaBotProfileResult,
    WaBotPromptOptions,
    WaGetBotProfileOptions
} from '@client/coordinators/WaBotCoordinator'
export type {
    WaBroadcastListCoordinator,
    WaSendBroadcastListMessageInput
} from '@client/coordinators/WaBroadcastListCoordinator'
export type {
    WaBusinessCoordinator,
    WaVerifiedNameBatchEntry
} from '@client/coordinators/WaBusinessCoordinator'
export { downloadMediaMessage } from '@client/media'
export type { WaDownloadMediaMessageOptions, WaUploadMediaSource } from '@client/media'
export { WaMediaCrypto } from '@media/crypto/WaMediaCrypto'
export { WaMediaTransferClient } from '@media/transfer/WaMediaTransferClient'
export type {
    MediaCryptoType,
    MediaKind,
    WaMediaConn,
    WaMediaDecryptReadableOptions,
    WaMediaDecryptionResult,
    WaMediaDerivedKeys,
    WaMediaEncryptionResult,
    WaMediaFileEncryptionResult,
    WaMediaReadableDecryptionResult,
    WaMediaReadableEncryptionResult,
    WaMediaTransferClientOptions
} from '@media/types'
export type { WaEditBusinessProfileInput } from '@transport/node/builders/business'
export type {
    WaEmailCoordinator,
    WaEmailStatus,
    WaEmailVerifyCodeResult
} from '@client/coordinators/WaEmailCoordinator'
export type {
    WaCommunityCreateOptions,
    WaCommunitySubGroup,
    WaCommunitySubGroupResult,
    WaCommunitySubGroupsResult,
    WaGroupCoordinator,
    WaGroupCreateOptions,
    WaGroupJoinViaLinkResult,
    WaGroupMetadata,
    WaGroupParticipant,
    WaLinkSubGroupsResult,
    WaMembershipRequest,
    WaUnlinkSubGroupsResult
} from '@client/coordinators/WaGroupCoordinator'
export type {
    WaCoexAuthChallenge,
    WaCoexConnectOptions,
    WaCoexGraphClient,
    WaCoexPlatformOptions,
    WaCoexPrekeyUploadRetry
} from '@client/coordinators/WaCoexEnrollment'
export { WaCoexSmbTokenError } from '@client/coordinators/WaSmbSessionCoordinator'
export type { WaCoexSmbTokenErrorCode } from '@client/coordinators/WaSmbSessionCoordinator'
export type {
    LinkCompanionResult,
    WaMobileCoordinator
} from '@client/coordinators/WaMobileCoordinator'
export { WaMetaGraphError } from '@client/graph/graph-client'
export type { WaMetaGraphErrorCode } from '@client/graph/graph-client'
export type {
    WaCoexGraphData,
    WaCoexLoggingContext,
    WaCoexPairingStatus,
    WaCoexPairingStatusCallbackInput,
    WaCoexProcessAuthChallengeInput,
    WaCoexProcessAuthChallengeResult
} from '@client/graph/coex-operations'
export {
    isCoexProviderQr,
    parseCoexPairingString,
    parseCoexProviderQr
} from '@auth/pairing/coex-qr'
export type { ParsedCoexPairingString, ParsedCoexProviderQr } from '@auth/pairing/coex-qr'
export { WaCoexError, type WaCoexErrorCode } from '@auth/pairing/hosted-pairing'
export { createFileCompanionHostPersistence } from '@client/persistence/companion-host'
export type {
    CoexPendingTransition,
    CoexProductState,
    CompanionHostEpochState,
    CompanionHostPersistence,
    CompanionRecord
} from '@client/persistence/companion-host'
export type { WaCoexHistorySource, WaCoexHistoryWindow } from '@client/messaging/coex-history'
export type {
    WaNewsletterAdminInfo,
    WaNewsletterAdminInviteInput,
    WaNewsletterAdminInviteResult,
    WaNewsletterAdminProfile,
    WaNewsletterCapabilityExposure,
    WaNewsletterCoordinator,
    WaNewsletterCreateInput,
    WaNewsletterDehydratedMetadata,
    WaNewsletterDirectoryCategoriesPreviewOptions,
    WaNewsletterDirectoryCategoryPreview,
    WaNewsletterDirectoryListOptions,
    WaNewsletterDirectoryResults,
    WaNewsletterDirectorySearchOptions,
    WaNewsletterDirectoryView,
    WaNewsletterFetchOptions,
    WaNewsletterFollower,
    WaNewsletterFollowersOptions,
    WaNewsletterFollowersPage,
    WaNewsletterInsightMetricRequest,
    WaNewsletterMetadata,
    WaNewsletterMuteInput,
    WaNewsletterPicture,
    WaNewsletterPollVoter,
    WaNewsletterReactInput,
    WaNewsletterReactionSenders,
    WaNewsletterRecommendedOptions,
    WaNewsletterRevokeInput,
    WaNewsletterSendOptions,
    WaNewsletterSendResult,
    WaNewsletterSendStatusOptions,
    WaNewsletterSendStatusResult,
    WaNewsletterStatusContent,
    WaNewsletterStatusMediaContent,
    WaNewsletterStatusTextContent,
    WaNewsletterUploadMediaInput,
    WaNewsletterUploadMediaResult,
    WaNewsletterSimilarOptions,
    WaNewsletterUpdateInput,
    WaNewsletterViewReceiptInput,
    WaNewsletterVotePollInput,
    WaPageInfo
} from '@client/coordinators/WaNewsletterCoordinator'
export { WaNewsletterSendStatusError } from '@client/coordinators/WaNewsletterCoordinator'
export type {
    WaPrivacyAccountSyncResult,
    WaPrivacyCoordinator,
    WaPrivacyDisallowedListInput,
    WaPrivacyDisallowedListUpdate
} from '@client/coordinators/WaPrivacyCoordinator'
export type {
    WaBlocklistResult,
    WaPrivacyDisallowedListResult,
    WaPrivacyListEntry,
    WaPrivacySettings
} from '@client/events/privacy'
export type {
    WaDisappearingModeResult,
    WaOwnUsernameResult,
    WaProfileCoordinator,
    WaProfileInfo,
    WaProfilePictureResult,
    WaProfileStatusResult,
    WaResolveUsernameInput,
    WaSetTextStatusInput,
    WaSetUsernameInput,
    WaTextStatusResult,
    WaUsernameLookupResult,
    WaUsernameResult
} from '@client/coordinators/WaProfileCoordinator'
export type { WaProfilePictureType } from '@transport/node/builders/profile'
export { listMexArgoWireTypeNames, registerMexArgoWireType } from '@transport/node/mex/argo-wire'
export type { WaArgoWire, WaArgoWireField } from '@transport/node/mex/argo-wire'
export { parseUsyncResultEnvelope } from '@transport/node/builders/usync'
export type { WaUsyncProtocolError, WaUsyncResultEnvelope } from '@transport/node/builders/usync'
export type {
    WaSendStatusInput,
    WaStatusCoordinator
} from '@client/coordinators/WaStatusCoordinator'
export type {
    WaCarouselCard,
    WaChargeItem,
    WaEncryptedMessageInput,
    WaListRow,
    WaListSection,
    WaMessageAckMetadata,
    WaMessageKey,
    WaMessagePublishOptions,
    WaMessagePublishResult,
    WaMessageRef,
    WaMessageTargetInput,
    WaNativeFlowButton,
    WaPixSettings,
    WaReplyButton,
    WaSendBusinessMessage,
    WaSendButtonsMessage,
    WaSendCarouselMessage,
    WaSendCatalogMessage,
    WaSendChargeMessage,
    WaSendEditKey,
    WaSendEventLocation,
    WaSendEventMessage,
    WaSendEventParent,
    WaSendEventResponseMessage,
    WaSendEventResponseType,
    WaSendInteractiveMessage,
    WaSendKeepMessage,
    WaSendListMessage,
    WaSendMediaMessage,
    WaSendMessageContent,
    WaSendNativeFormMessage,
    WaSendPaymentMessage,
    WaSendPinMessage,
    WaSendPollMessage,
    WaSendPollOptionInput,
    WaSendPollParent,
    WaSendPollVoteMessage,
    WaSendProductMessage,
    WaSendReactionMessage,
    WaSendReceiptEventOptions,
    WaSendReceiptInput,
    WaSendReceiptOptions,
    WaSendRevokeMessage,
    WaSendStickerPackMessage,
    WaSendStickerPackStickerInput,
    WaSendStickerPackTrayIcon,
    WaSendTextMessage,
    WaSendUnscheduleMessage
} from '@message/types'
export {
    getContentType,
    resolveEncMediaType,
    resolveMessageTarget,
    unwrapMessage
} from '@message/encode/content'
export { getContextInfo } from '@message/context-info'
export {
    parseNativeFlowResponse,
    parseNativeFormResponse,
    parseSelectedMessageResponse
} from '@message/kinds/interactive-response'
export type {
    WaNativeFlowResponse,
    WaNativeFormField,
    WaNativeFormResponse,
    WaSelectedMessageResponse
} from '@message/kinds/interactive-response'
export { decodeGroupHistoryBundle, encodeGroupHistoryBundle } from '@message/kinds/group-history'
export { resolveMediaPayload, resolvePlaintextMediaPayload } from '@message/encode/media-payload'
export { unpadPkcs7, writeRandomPadMax16 } from '@message/encode/padding'
export type { WaGroupHistoryBundleEncoding } from '@message/kinds/group-history'
export type {
    WaResolvedMediaPayload,
    WaResolvedPlaintextMediaPayload
} from '@message/encode/media-payload'
export type {
    WaMediaRetryRequest,
    WaMediaRetryResult,
    WaMediaRetryResultType
} from '@message/primitives/media-retry'
export type { WaSendContextInfo } from '@message/context-info'
export type {
    WaLinkPreviewFetcher,
    WaLinkPreviewOptions,
    WaLinkPreviewOverride,
    WaLinkPreviewResolved,
    WaLinkPreviewThumbnailBytes,
    WaLinkPreviewThumbnailInput,
    WaLinkPreviewThumbnailStream,
    WaLinkPreviewType
} from '@message/addons/link-preview/types'
export type {
    SignalLidSyncError,
    SignalLidSyncResult,
    SignalLidSyncStatus
} from '@signal/api/SignalDeviceSyncApi'
export type { WaAuthCredentials, WaVersionResolver } from '@auth/types'
export type { WaShortcakeAssertionSigner } from '@auth/pairing/WaShortcakeFlow'
export type { BinaryNode } from '@transport/types'
export { fetchLatestWaWebVersion, fetchLatestWaMobileVersion } from '@transport/wa-version-fetcher'
export type {
    WaFetchVersionOptions,
    WaFetchLatestWebVersionOptions,
    WaFetchLatestMobileVersionOptions,
    WaLatestWebVersion,
    WaLatestMobileVersion
} from '@transport/wa-version-fetcher'
export { ConsoleLogger } from '@infra/log/ConsoleLogger'
export { PinoLogger, createPinoLogger } from '@infra/log/PinoLogger'
export type { PinoLoggerOptions } from '@infra/log/PinoLogger'
export { createNoopLogger } from '@infra/log/types'
export type { Logger, LogLevel } from '@infra/log/types'
export { WA_VERSION } from '@version-spec'
export {
    resolveAbPropNameByCode,
    WA_ABPROPS,
    WA_ABPROPS_BY_CODE,
    WA_ABPROPS_SPECIAL_EARLY,
    WA_ABPROPS_USED_BEFORE_INIT,
    WA_GROUP_ABPROPS,
    WA_GROUP_ABPROPS_BY_CODE
} from '@abprops-spec'
export type {
    WaAbProp,
    WaAbPropName,
    WaAbPropType,
    WaAbPropValue,
    WaAbPropValueByName,
    WaGroupAbPropName,
    WaGroupAbPropValueByName
} from '@abprops-spec'
export { createStore, WaAuthMemoryStore } from '@store'
export type {
    WaAnyStoreBackend,
    WaAppStateCollectionStoreState,
    WaAppStateStore,
    WaAuthStore,
    WaCacheDomain,
    WaContactStore,
    WaCreateStoreOptions,
    WaCreateStoreOptionsStrict,
    WaCreateStoreOptionsStrictFor,
    WaDeviceListSnapshot,
    WaDeviceListStore,
    WaChatMetadataSnapshot,
    WaChatMetadataStore,
    WaGroupMetadataSnapshot,
    WaGroupMetadataStore,
    WaMessageStore,
    WaRetryStore,
    WaSenderKeyStore,
    WaSessionStore,
    WaSignalStore,
    WaIdentityStore,
    WaPqPreKeyStore,
    WaPreKeyStore,
    WaStoredContactRecord,
    WaStoredMessageRecord,
    WaStoredThreadRecord,
    WaStore,
    WaStoreBackend,
    WaStoreBackendMap,
    WaStoreDomain,
    WaStoreSession,
    WaThreadStore
} from '@store'
export { delay } from '@util/async'
export {
    buildDeviceJid,
    canonicalizeSignalJid,
    canonicalizeSignalServer,
    getLoginIdentity,
    getWaCompanionPlatformId,
    getWaMediaHkdfInfo,
    isBotJid,
    isBroadcastJid,
    isGroupJid,
    isGroupOrBroadcastJid,
    isHostedDeviceId,
    isHostedDeviceJid,
    isHostedServer,
    isLidJid,
    isNewsletterJid,
    isStatusBroadcastJid,
    isUserJid,
    normalizeDeviceJid,
    normalizeRecipientJid,
    parseJidFull,
    parsePhoneJid,
    parseSignalAddressFromJid,
    signalAddressKey,
    splitJid,
    toUserJid,
    WA_ACCOUNT_SYNC_PROTOCOLS,
    WA_APP_STATE_COLLECTIONS,
    WA_APP_STATE_COLLECTION_STATES,
    WA_APP_STATE_ERROR_CODES,
    WA_APP_STATE_KDF_INFO,
    WA_APP_STATE_KEY_TYPES,
    WA_APP_STATE_SYNC_DATA_TYPE,
    WA_BROWSERS,
    WA_BUSINESS_HOURS_DAYS,
    WA_BUSINESS_HOURS_MODES,
    WA_COEX_ENTRYPOINTS,
    WA_COEX_HISTORY_DEFAULTS,
    WA_COEX_PRODUCT_SURFACES,
    WA_COMPANION_PLATFORM_IDS,
    WA_DEFAULTS,
    WA_DIRTY_PROTOCOLS,
    WA_DIRTY_TYPES,
    WA_DISCONNECT_REASONS,
    WA_IQ_TYPES,
    WA_LOGOUT_REASONS,
    WA_MESSAGE_TAGS,
    WA_MESSAGE_TYPES,
    WA_MEDIA_HKDF_INFO,
    WA_NODE_TAGS,
    WA_PAIRING_KDF_INFO,
    WA_PREVIEW_MEDIA_HKDF_INFO,
    WA_READY_STATES,
    WA_RETRYABLE_ACK_CODES,
    WA_SIGNALING,
    WA_STREAM_SIGNALING,
    WA_SUPPORTED_DIRTY_TYPES,
    WA_PRIVACY_ACCOUNT_SYNC_DISALLOWED_LISTS,
    WA_PRIVACY_CATEGORIES,
    WA_PRIVACY_CATEGORY_TO_SETTING,
    WA_PRIVACY_DISALLOWED_LIST_CATEGORIES,
    WA_PRIVACY_SETTING_TO_CATEGORY,
    WA_PRIVACY_SETTING_VALUES,
    WA_PRIVACY_TAGS,
    WA_PRIVACY_VALUES,
    WA_XMLNS
} from '@protocol'
export type {
    ParsedJid,
    WaBusinessHoursDay,
    WaBusinessHoursMode,
    WaCoexEntrypoint,
    WaCoexProductSurface,
    WaConnectionCode,
    WaConnectionOpenReason,
    WaDisconnectReason,
    WaFailureReasonCode,
    WaLogoutReason,
    WaPrivacyCategory,
    WaPrivacySettingName,
    WaPrivacyValue,
    WaStreamErrorCode
} from '@protocol'
export { proto } from '@proto'
export type { Proto } from '@proto'

export { WA_CATALOG_ERROR_CODES, WaCatalogError } from '@client'
export type {
    WaCatalogErrorCode,
    WaCatalogImage,
    WaCatalogImageInput,
    WaCatalogVideo,
    WaCatalogProduct,
    WaCatalogProductEdit,
    WaCatalogProductInput,
    WaCatalogQueryOptions,
    WaCatalogPageOptions,
    WaCatalogPage
} from '@client'
