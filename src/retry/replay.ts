import type { WaAuthCredentials } from '@auth/types'
import type { Logger } from '@infra/log/types'
import { type IcdcMeta, injectDeviceListMetadata } from '@message/crypto/icdc'
import { isLiveLocationMessage } from '@message/encode/content'
import { wrapDeviceSentMessage } from '@message/encode/device-sent'
import { unpadPkcs7, writeRandomPadMax16 } from '@message/encode/padding'
import type { WaEncryptedMessageInput, WaPeerRecipient } from '@message/types'
import type { WaMessageClient } from '@message/WaMessageClient'
import { proto, type Proto } from '@proto'
import { WA_ADDRESSING_MODES, WA_DEFAULTS, WA_NODE_TAGS } from '@protocol/constants'
import {
    CANONICAL_USER_JID_OPTIONS,
    isGroupOrBroadcastJid,
    isHostedDeviceJid,
    isLidJid,
    isOwnAccountJid,
    isStatusBroadcastJid,
    isUserJid,
    normalizeDeviceJid,
    parseJidFull,
    type parseSignalAddressFromJid,
    toSignalSessionAddress,
    toUserJid
} from '@protocol/jid'
import { decodeRetryReplayPayload } from '@retry/codec'
import type {
    WaRetryEncryptedReplayPayload,
    WaRetryOpaqueNodeReplayPayload,
    WaRetryOutboundMessageRecord,
    WaRetryPlaintextReplayPayload
} from '@retry/types'
import { type SignalPqPolicy, toPqSessionAddress } from '@signal/session/pq-scope'
import type { SignalSessionResolver } from '@signal/session/resolver'
import type { SignalProtocol } from '@signal/session/SignalProtocol'
import type { SignalAddress } from '@signal/types'
import type { WaSessionStore } from '@store/contracts/session.store'
import { decodeBinaryNode } from '@transport/binary'
import { buildGroupRetryMessageNode, buildMetaNode } from '@transport/node/builders/message'
import { findNodeChild } from '@transport/node/helpers'
import type { BinaryNode } from '@transport/types'
import { toError } from '@util/primitives'

export interface WaRetryReplayServiceOptions {
    readonly logger: Logger
    readonly messageClient: WaMessageClient
    readonly signalProtocol: SignalProtocol
    readonly sessionResolver: SignalSessionResolver
    readonly getCurrentCredentials: () => WaAuthCredentials | null
    readonly isMobilePrimary?: () => boolean
    /** `true` when this session is a mobile primary whose account is flagged hosted. */
    readonly isHostedPrimary?: () => boolean
    readonly resolveUserIcdc?: (userJid: string) => Promise<IcdcMeta | null>
    /**
     * Resolves the trusted-contact (privacy) token node for a recipient user
     * jid. A resend without it is nacked with error 463 by privacy-gated
     * recipients.
     */
    readonly resolvePrivacyTokenNode?: (recipientJid: string) => Promise<BinaryNode | null>
    /** Resolves the `peer_recipient_*` attributes for the LID a resent message was sent to. */
    readonly resolvePeerRecipient?: (lidUserJid: string) => Promise<WaPeerRecipient>
    /**
     * With both set, a direct resend goes through the requester's post-quantum
     * session when one exists, except for our own account's devices.
     */
    readonly sessionStore?: Pick<WaSessionStore, 'hasSession'>
    readonly pqPolicy?: SignalPqPolicy
}

export type WaRetryResendResult = 'resent' | 'ineligible'

/**
 * Replays a previously-sent outbound message in response to an incoming
 * retry receipt. Dispatches to plaintext/encrypted/opaque-node handlers
 * based on the stored payload shape.
 */
export class WaRetryReplayService {
    private readonly options: WaRetryReplayServiceOptions

    public constructor(options: WaRetryReplayServiceOptions) {
        this.options = options
    }

    /**
     * Resends `outbound` to `requesterJid`. Returns `'resent'` on a fresh
     * send or `'ineligible'` when the cached payload cannot satisfy the
     * request (e.g. requester not in the original device list).
     * `requestRecipientJid` is the chat peer one of our own devices named in its
     * retry receipt; the resend repeats it so that device files the copy under
     * the right chat.
     */
    public async resendOutboundMessage(
        outbound: WaRetryOutboundMessageRecord,
        requesterJid: string,
        retryCount: number,
        requestRecipientJid?: string
    ): Promise<WaRetryResendResult> {
        const payload =
            outbound.replayPayload instanceof Uint8Array
                ? decodeRetryReplayPayload(outbound.replayPayload)
                : outbound.replayPayload
        const requesterParsed = parseJidFull(requesterJid)
        const requesterAddress = requesterParsed.address
        const normalizedRequesterJid = requesterParsed.normalizedJid
        if (payload.mode === 'plaintext') {
            const credentials = this.options.getCurrentCredentials()
            return this.resendPlaintextPayload(
                outbound,
                payload,
                requesterJid,
                requesterAddress,
                toSignalSessionAddress(requesterJid, credentials?.meJid, credentials?.meLid),
                retryCount,
                requestRecipientJid
            )
        }
        if (payload.mode === 'encrypted') {
            return this.resendEncryptedPayload(
                outbound,
                payload,
                requesterJid,
                normalizedRequesterJid,
                retryCount
            )
        }
        return this.resendOpaquePayload(outbound, payload, normalizedRequesterJid)
    }

    private async resendPlaintextPayload(
        outbound: WaRetryOutboundMessageRecord,
        payload: WaRetryPlaintextReplayPayload,
        requesterJid: string,
        requesterAddress: ReturnType<typeof parseSignalAddressFromJid>,
        sessionAddress: SignalAddress,
        retryCount: number,
        requestRecipientJid: string | undefined
    ): Promise<WaRetryResendResult> {
        const isGroupChat = isGroupOrBroadcastJid(payload.to)
        const hostedPrimary = this.options.isHostedPrimary?.() === true
        // A hosted primary never fanned out to its own hosted device for these,
        // so a retry from it is not from an original recipient.
        if (
            hostedPrimary &&
            isHostedDeviceJid(requesterJid) &&
            this.isRequesterCurrentAccount(requesterJid) &&
            (isGroupChat || this.isLiveLocationPayload(payload))
        ) {
            return 'ineligible'
        }
        if (isGroupChat) {
            return this.resendGroupPlaintextPayload(
                outbound,
                payload,
                requesterJid,
                requesterAddress,
                sessionAddress,
                retryCount
            )
        }
        let payloadUserJid: string
        let requesterUserJid: string
        try {
            payloadUserJid = toUserJid(payload.to, CANONICAL_USER_JID_OPTIONS)
            requesterUserJid = toUserJid(requesterJid, CANONICAL_USER_JID_OPTIONS)
        } catch {
            return 'ineligible'
        }
        const requesterIsSelf = this.isRequesterCurrentAccount(requesterJid)
        if (payloadUserJid !== requesterUserJid && !requesterIsSelf) {
            return 'ineligible'
        }

        const plaintext =
            (await this.refreshRetryPlaintext(payload, {
                wrapAsDeviceSent: requesterIsSelf,
                includeRecipientIcdc: true,
                logContext: 'direct'
            })) ?? payload.plaintext

        const pqSessionAddress = requesterIsSelf
            ? null
            : await this.findPqSessionAddress(sessionAddress)
        const encrypted = await this.encryptDirect(
            requesterJid,
            sessionAddress,
            pqSessionAddress,
            plaintext
        )
        const deviceIdentity =
            encrypted.type === 'pkmsg' ? this.resolveSignedDeviceIdentity('direct') : undefined
        // A hosted primary repeats the mark of the original send, as the app re-serializes the
        // stored message; any other session tags a resend to a hosted device.
        const tagHostedIntent = hostedPrimary
            ? payload.senderIntentHosted === true
            : isHostedDeviceJid(requesterJid)
        const metaNode = tagHostedIntent ? buildMetaNode({ sender_intent: 'hosted' }) : undefined
        const privacyTokenNode = requesterIsSelf
            ? undefined
            : await this.resolvePrivacyToken(requesterJid)
        const recipientAttrs = requesterIsSelf
            ? await this.resolveRecipientAttrs(requestRecipientJid, payloadUserJid)
            : undefined
        await this.options.messageClient.sendEncrypted({
            to: requesterJid,
            ...recipientAttrs,
            encType: encrypted.type,
            ciphertext: encrypted.ciphertext,
            encCount: retryCount,
            id: outbound.messageId,
            type: payload.type,
            deviceIdentity,
            metaNode,
            privacyTokenNode
        })
        return 'resent'
    }

    /**
     * `recipient` and its cross-references for a resend to one of our own
     * devices. The LID of a phone-number recipient is the one the message was
     * sent to, when it was sent to a LID.
     */
    private async resolveRecipientAttrs(
        requestRecipientJid: string | undefined,
        payloadUserJid: string
    ): Promise<
        | Pick<
              WaEncryptedMessageInput,
              'recipient' | 'peerRecipientPn' | 'peerRecipientLid' | 'peerRecipientUsername'
          >
        | undefined
    > {
        const recipient = this.safeUserJid(requestRecipientJid)
        if (!recipient) return undefined
        if (isLidJid(recipient)) {
            return { recipient, ...(await this.options.resolvePeerRecipient?.(recipient)) }
        }
        return isUserJid(recipient) && isLidJid(payloadUserJid)
            ? { recipient, peerRecipientLid: payloadUserJid }
            : { recipient }
    }

    private isLiveLocationPayload(payload: WaRetryPlaintextReplayPayload): boolean {
        try {
            return isLiveLocationMessage(proto.Message.decode(unpadPkcs7(payload.plaintext)))
        } catch (error) {
            this.options.logger.debug('retry request could not inspect the replayed message', {
                to: payload.to,
                message: toError(error).message
            })
            return false
        }
    }

    /**
     * Encrypts on the selected post-quantum session while it exists, else on the
     * classic one. A concurrent retry for another message can drop the twin between
     * selection and encryption; any failure that leaves the twin in place is rethrown.
     */
    private async encryptDirect(
        requesterJid: string,
        sessionAddress: SignalAddress,
        pqSessionAddress: SignalAddress | null,
        plaintext: Uint8Array
    ): ReturnType<SignalProtocol['encryptMessage']> {
        if (pqSessionAddress) {
            try {
                return await this.options.signalProtocol.encryptMessage(pqSessionAddress, plaintext)
            } catch (error) {
                if (await this.options.sessionStore?.hasSession(pqSessionAddress)) {
                    throw error
                }
                this.options.logger.debug('retry resend post-quantum session gone, using classic', {
                    to: requesterJid,
                    message: toError(error).message
                })
            }
        }
        await this.options.sessionResolver.ensureSession(sessionAddress, requesterJid)
        return this.options.signalProtocol.encryptMessage(sessionAddress, plaintext)
    }

    private async findPqSessionAddress(address: SignalAddress): Promise<SignalAddress | null> {
        const { sessionStore, pqPolicy } = this.options
        if (!sessionStore || !pqPolicy?.isOneToOneEnabled()) {
            return null
        }
        const twin = toPqSessionAddress(address)
        return twin && (await sessionStore.hasSession(twin)) ? twin : null
    }

    private resolveSignedDeviceIdentity(context: string): Uint8Array | undefined {
        const signedIdentity = this.options.getCurrentCredentials()?.signedIdentity
        if (!signedIdentity) {
            if (!this.options.isMobilePrimary?.()) {
                this.options.logger.warn(
                    'retry request missing signed identity for pkmsg envelope',
                    { context }
                )
            }
            return undefined
        }
        return proto.ADVSignedDeviceIdentity.encode(signedIdentity).finish()
    }

    /**
     * Resolves the trusted-contact token node for the requester's user jid. A
     * failure (or absent resolver) yields no node and the resend still goes out.
     */
    private async resolvePrivacyToken(requesterJid: string): Promise<BinaryNode | undefined> {
        if (!this.options.resolvePrivacyTokenNode) {
            return undefined
        }
        let recipientUserJid: string
        try {
            recipientUserJid = toUserJid(requesterJid)
        } catch {
            return undefined
        }
        try {
            return (await this.options.resolvePrivacyTokenNode(recipientUserJid)) ?? undefined
        } catch (error) {
            this.options.logger.warn('retry resend privacy token resolution failed', {
                to: recipientUserJid,
                message: toError(error).message
            })
            return undefined
        }
    }

    private async refreshRetryPlaintext(
        payload: WaRetryPlaintextReplayPayload,
        options: {
            readonly wrapAsDeviceSent: boolean
            readonly includeRecipientIcdc: boolean
            readonly logContext: string
        }
    ): Promise<Uint8Array | null> {
        if (!options.wrapAsDeviceSent && !this.options.resolveUserIcdc) {
            return null
        }
        try {
            const messageBytes = unpadPkcs7(payload.plaintext)
            const decoded = proto.Message.decode(messageBytes)
            let message: Proto.IMessage = decoded
            let changed = false

            if (this.options.resolveUserIcdc) {
                const meUserJid = this.safeUserJid(this.options.getCurrentCredentials()?.meJid)
                const recipientUserJid = options.includeRecipientIcdc
                    ? this.safeUserJid(payload.to)
                    : null
                const [senderIcdc, recipientIcdc] = await Promise.all([
                    meUserJid ? this.options.resolveUserIcdc(meUserJid) : Promise.resolve(null),
                    recipientUserJid
                        ? this.options.resolveUserIcdc(recipientUserJid)
                        : Promise.resolve(null)
                ])
                const injected = injectDeviceListMetadata(
                    message,
                    senderIcdc,
                    recipientIcdc,
                    this.options.isHostedPrimary?.() === true
                )
                if (injected !== message) {
                    message = injected
                    changed = true
                }
            }

            if (options.wrapAsDeviceSent && !message.deviceSentMessage) {
                message = wrapDeviceSentMessage(message, payload.to)
                changed = true
            }

            if (!changed) {
                return null
            }
            return writeRandomPadMax16(proto.Message.encode(message).finish())
        } catch (error) {
            this.options.logger.warn('retry request failed to refresh plaintext', {
                context: options.logContext,
                to: payload.to,
                message: toError(error).message
            })
            return null
        }
    }

    private safeUserJid(jid: string | undefined): string | null {
        if (!jid) return null
        try {
            return toUserJid(jid)
        } catch {
            return null
        }
    }

    private async resendGroupPlaintextPayload(
        outbound: WaRetryOutboundMessageRecord,
        payload: WaRetryPlaintextReplayPayload,
        requesterJid: string,
        requesterAddress: ReturnType<typeof parseSignalAddressFromJid>,
        sessionAddress: SignalAddress,
        retryCount: number
    ): Promise<WaRetryResendResult> {
        const plaintext =
            (await this.refreshRetryPlaintext(payload, {
                wrapAsDeviceSent: this.isRequesterCurrentAccount(requesterJid),
                includeRecipientIcdc: false,
                logContext: 'group'
            })) ?? payload.plaintext
        const encrypted = await this.options.signalProtocol.encryptMessage(
            sessionAddress,
            plaintext
        )
        const deviceIdentity =
            encrypted.type === 'pkmsg' ? this.resolveSignedDeviceIdentity('group') : undefined

        const isStatus = isStatusBroadcastJid(payload.to)
        const metaAttrs: Record<string, string> = {}
        if (isStatus) {
            metaAttrs.status_setting = payload.statusSetting ?? 'contacts'
        }
        if (isHostedDeviceJid(requesterJid)) {
            metaAttrs.sender_intent = 'hosted'
        }
        const metaNode = Object.keys(metaAttrs).length > 0 ? buildMetaNode(metaAttrs) : undefined
        const retryNode = buildGroupRetryMessageNode({
            to: payload.to,
            type: payload.type,
            id: outbound.messageId,
            requesterJid,
            addressingMode: isStatus
                ? undefined
                : requesterAddress.server === WA_DEFAULTS.LID_SERVER
                  ? WA_ADDRESSING_MODES.LID
                  : WA_ADDRESSING_MODES.PN,
            encType: encrypted.type,
            ciphertext: encrypted.ciphertext,
            retryCount,
            deviceIdentity,
            metaNode
        })
        await this.options.messageClient.sendMessageNode(retryNode)
        return 'resent'
    }

    private async resendEncryptedPayload(
        outbound: WaRetryOutboundMessageRecord,
        payload: WaRetryEncryptedReplayPayload,
        requesterJid: string,
        normalizedRequesterJid: string,
        retryCount: number
    ): Promise<WaRetryResendResult> {
        if (payload.encType === 'skmsg') {
            return 'ineligible'
        }
        if (normalizeDeviceJid(payload.to) !== normalizedRequesterJid) {
            return 'ineligible'
        }
        const deviceIdentity =
            payload.encType === 'pkmsg'
                ? this.resolveSignedDeviceIdentity('encrypted_replay')
                : undefined
        const metaNode = isHostedDeviceJid(requesterJid)
            ? buildMetaNode({ sender_intent: 'hosted' })
            : undefined
        const privacyTokenNode = this.isRequesterCurrentAccount(requesterJid)
            ? undefined
            : await this.resolvePrivacyToken(requesterJid)
        await this.options.messageClient.sendEncrypted({
            to: requesterJid,
            encType: payload.encType,
            ciphertext: payload.ciphertext,
            encCount: retryCount,
            id: outbound.messageId,
            type: payload.type,
            participant: payload.participant,
            deviceIdentity,
            metaNode,
            privacyTokenNode
        })
        return 'resent'
    }

    private async resendOpaquePayload(
        outbound: WaRetryOutboundMessageRecord,
        payload: WaRetryOpaqueNodeReplayPayload,
        normalizedRequesterJid: string
    ): Promise<WaRetryResendResult> {
        const decoded = decodeBinaryNode(payload.node)
        if (!this.isOpaqueReplayCompatible(decoded, normalizedRequesterJid)) {
            return 'ineligible'
        }
        const replayNode =
            decoded.attrs.id === outbound.messageId
                ? decoded
                : {
                      ...decoded,
                      attrs: {
                          ...decoded.attrs,
                          id: outbound.messageId
                      }
                  }
        await this.options.messageClient.sendMessageNode(replayNode)
        return 'resent'
    }

    private isRequesterCurrentAccount(requesterJid: string): boolean {
        const credentials = this.options.getCurrentCredentials()
        return isOwnAccountJid(requesterJid, credentials?.meJid, credentials?.meLid)
    }

    private isOpaqueReplayCompatible(node: BinaryNode, normalizedRequesterJid: string): boolean {
        const participantsNode = findNodeChild(node, WA_NODE_TAGS.PARTICIPANTS)
        if (participantsNode) {
            const participantsContent = Array.isArray(participantsNode.content)
                ? participantsNode.content
                : []
            let participantNode: BinaryNode | undefined
            let participantCount = 0

            for (let index = 0; index < participantsContent.length; index++) {
                const child = participantsContent[index]
                if (child.tag !== 'to') continue
                participantCount++
                if (participantCount > 1) return false
                participantNode = child
            }

            if (participantCount !== 1 || !participantNode) return false
            const participantJid = participantNode.attrs.jid
            if (!participantJid) return false
            return normalizeDeviceJid(participantJid) === normalizedRequesterJid
        }
        if (node.attrs.participant) {
            return normalizeDeviceJid(node.attrs.participant) === normalizedRequesterJid
        }
        if (node.attrs.to) return normalizeDeviceJid(node.attrs.to) === normalizedRequesterJid
        return false
    }
}
