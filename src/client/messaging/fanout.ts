import type { WaAuthCredentials } from '@auth/types'
import type { Logger } from '@infra/log/types'
import { PromiseDedup } from '@infra/perf/PromiseDedup'
import { isHostedDeviceJid, isOwnAccountJid, normalizeDeviceJid, toUserJid } from '@protocol/jid'
import type { SignalDeviceSyncApi } from '@signal/api/SignalDeviceSyncApi'
import { toError } from '@util/primitives'

export type DeviceFanoutResolver = {
    /**
     * `liveLocation` marks a live-location send, which a hosted primary keeps
     * off its own hosted device.
     */
    resolveDirectFanoutDeviceJids(
        recipientJid: string,
        selfDeviceJid: string,
        options?: { readonly liveLocation?: boolean }
    ): Promise<readonly string[]>

    /** A hosted primary's own hosted device is never part of this fanout. */
    resolveGroupParticipantDeviceJids(
        participantUserJids: readonly string[]
    ): Promise<readonly string[]>

    resolveOwnPeerDeviceJids(): Promise<readonly string[]>

    resolveSelfDeviceJidForRecipient(
        recipientJid: string,
        meJid: string,
        meLid: string | null | undefined
    ): string
}

export function createDeviceFanoutResolver(options: {
    readonly signalDeviceSync: SignalDeviceSyncApi
    readonly getCurrentCredentials: () => WaAuthCredentials | null
    readonly logger: Logger
    /** `true` when this session is a mobile primary whose account is flagged hosted. */
    readonly isHostedPrimary?: () => boolean
}): DeviceFanoutResolver {
    const { signalDeviceSync, getCurrentCredentials, logger } = options
    const isHostedPrimary = options.isHostedPrimary ?? (() => false)
    const dedup = new PromiseDedup()

    const isOwnHostedDeviceJid = (deviceJid: string): boolean => {
        if (!isHostedDeviceJid(deviceJid)) return false
        const credentials = getCurrentCredentials()
        return isOwnAccountJid(deviceJid, credentials?.meJid, credentials?.meLid)
    }

    const resolveDirectFanoutDeviceJids = async (
        recipientJid: string,
        selfDeviceJidForRecipient: string,
        directOptions: { readonly liveLocation?: boolean } = {}
    ): Promise<readonly string[]> => {
        const omitOwnHosted = directOptions.liveLocation === true && isHostedPrimary()
        const recipientUserJid = toUserJid(recipientJid)
        const meUserJid = toUserJid(selfDeviceJidForRecipient)
        const targets =
            recipientUserJid === meUserJid ? [recipientUserJid] : [recipientUserJid, meUserJid]

        try {
            const synced = await signalDeviceSync.syncDeviceList(targets)
            const byUser = new Map<string, readonly string[]>()
            for (let index = 0; index < synced.length; index += 1) {
                const entry = synced[index]
                byUser.set(toUserJid(entry.jid), entry.deviceJids)
            }

            const fanout = new Set<string>()
            const recipientDevices = byUser.get(recipientUserJid) ?? []
            if (recipientDevices.length === 0) {
                fanout.add(recipientUserJid)
            } else {
                for (let index = 0; index < recipientDevices.length; index += 1) {
                    const deviceJid = recipientDevices[index]
                    if (omitOwnHosted && isOwnHostedDeviceJid(deviceJid)) {
                        continue
                    }
                    fanout.add(deviceJid)
                }
            }

            const meDevices = byUser.get(meUserJid) ?? []
            const normalizedMeJid = normalizeDeviceJid(selfDeviceJidForRecipient)
            for (let index = 0; index < meDevices.length; index += 1) {
                const deviceJid = meDevices[index]
                if (normalizeDeviceJid(deviceJid) === normalizedMeJid) {
                    continue
                }
                if (omitOwnHosted && isOwnHostedDeviceJid(deviceJid)) {
                    continue
                }
                fanout.add(deviceJid)
            }

            return [...fanout]
        } catch (error) {
            logger.debug('signal device fanout sync failed, falling back to direct recipient', {
                to: recipientJid,
                message: toError(error).message
            })
            return [recipientUserJid]
        }
    }

    const resolveGroupParticipantDeviceJidsInternal = async (
        participantUserJids: readonly string[]
    ): Promise<readonly string[]> => {
        const meDeviceJids = new Set<string>()
        const credentials = getCurrentCredentials()
        const meJid = credentials?.meJid
        if (meJid) {
            try {
                meDeviceJids.add(normalizeDeviceJid(meJid))
            } catch (error) {
                logger.trace('ignoring malformed me jid', {
                    meJid,
                    message: toError(error).message
                })
            }
        }

        const meLid = credentials?.meLid
        if (meLid && meLid.includes('@')) {
            try {
                meDeviceJids.add(normalizeDeviceJid(meLid))
            } catch (error) {
                logger.trace('ignoring malformed me lid jid', {
                    meLid,
                    message: toError(error).message
                })
            }
        }

        const omitOwnHosted = isHostedPrimary()
        const candidateUserSet = new Set<string>()
        for (let index = 0; index < participantUserJids.length; index += 1) {
            candidateUserSet.add(participantUserJids[index])
        }
        const candidateUsers = Array.from(candidateUserSet)
        if (candidateUsers.length === 0) {
            return []
        }

        try {
            const synced = await signalDeviceSync.syncDeviceList(candidateUsers)
            const fanout = new Set<string>()
            for (const entry of synced) {
                if (entry.deviceJids.length === 0) {
                    const normalizedEntryJid = normalizeDeviceJid(entry.jid)
                    if (meDeviceJids.has(normalizedEntryJid)) {
                        continue
                    }
                    fanout.add(normalizedEntryJid)
                    continue
                }

                for (const deviceJid of entry.deviceJids) {
                    const normalizedDeviceJid = normalizeDeviceJid(deviceJid)
                    if (meDeviceJids.has(normalizedDeviceJid)) {
                        continue
                    }
                    if (omitOwnHosted && isOwnHostedDeviceJid(normalizedDeviceJid)) {
                        continue
                    }
                    fanout.add(normalizedDeviceJid)
                }
            }
            return [...fanout]
        } catch (error) {
            logger.debug(
                'group participant device sync failed, falling back to participant user jids',
                {
                    participants: candidateUsers.length,
                    message: toError(error).message
                }
            )
            const fallbackJids = new Set<string>()
            for (const candidateJid of candidateUsers) {
                try {
                    const normalizedCandidateJid = normalizeDeviceJid(candidateJid)
                    if (meDeviceJids.has(normalizedCandidateJid)) {
                        continue
                    }
                    fallbackJids.add(normalizedCandidateJid)
                } catch (fallbackError) {
                    logger.trace(
                        'ignoring malformed participant jid in fallback fanout resolution',
                        {
                            participantJid: candidateJid,
                            message: toError(fallbackError).message
                        }
                    )
                }
            }
            return [...fallbackJids]
        }
    }

    const resolveOwnPeerDeviceJids = async (): Promise<readonly string[]> => {
        const credentials = getCurrentCredentials()
        const meJid = credentials?.meJid
        if (!meJid) {
            throw new Error('resolveOwnPeerDeviceJids requires registered meJid')
        }
        const meUserJid = toUserJid(meJid)
        const meDevices = new Set<string>()
        meDevices.add(normalizeDeviceJid(meJid))

        const meLid = credentials?.meLid
        if (meLid && meLid.includes('@')) {
            try {
                meDevices.add(normalizeDeviceJid(meLid))
            } catch (error) {
                logger.trace('ignoring malformed me lid jid while resolving peer devices', {
                    meLid,
                    message: toError(error).message
                })
            }
        }

        try {
            const synced = await signalDeviceSync.syncDeviceList([meUserJid])
            const peerDevices = new Set<string>()
            for (const entry of synced) {
                const sourceDevices = entry.deviceJids.length > 0 ? entry.deviceJids : [entry.jid]
                for (const deviceJid of sourceDevices) {
                    try {
                        const normalized = normalizeDeviceJid(deviceJid)
                        if (meDevices.has(normalized)) {
                            continue
                        }
                        peerDevices.add(normalized)
                    } catch (error) {
                        logger.trace(
                            'ignoring malformed peer device jid while resolving app-state peers',
                            {
                                deviceJid,
                                message: toError(error).message
                            }
                        )
                    }
                }
            }
            return [...peerDevices]
        } catch (error) {
            logger.warn('failed to resolve peer devices for app-state key request', {
                message: toError(error).message
            })
            return []
        }
    }

    const resolveSelfDeviceJidForRecipient = (
        recipientJid: string,
        meJid: string,
        meLid: string | null | undefined
    ): string => {
        // WhatsApp Web addresses the account's own devices by LID in every direct send
        // (`getMeDeviceLidOrThrow` in `WAWebSendUserMsgJob`), and the server answers 400 to a
        // key bundle asked by phone number. When this account is itself the recipient by phone
        // number, both sides stay in that form, or each own device would be listed twice.
        if (!meLid || !meLid.includes('@') || toUserJid(recipientJid) === toUserJid(meJid)) {
            return meJid
        }
        return meLid
    }

    const resolveGroupParticipantDeviceJids = (
        participantUserJids: readonly string[]
    ): Promise<readonly string[]> =>
        dedup.run(`group:${participantUserJids.join(',')}`, () =>
            resolveGroupParticipantDeviceJidsInternal(participantUserJids)
        )

    return {
        resolveDirectFanoutDeviceJids,
        resolveGroupParticipantDeviceJids,
        resolveOwnPeerDeviceJids,
        resolveSelfDeviceJidForRecipient
    }
}
