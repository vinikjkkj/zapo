import { type SignalAddress, toSignalAddressParts } from 'zapo-js/signal'
import type { WaIdentityStore } from 'zapo-js/store'

import { BaseRedisStore } from './BaseRedisStore'
import { toRedisBuffer } from './helpers'
import type { WaRedisStorageOptions } from './types'

export class WaIdentityRedisStore extends BaseRedisStore implements WaIdentityStore {
    public constructor(options: WaRedisStorageOptions) {
        super(options)
    }

    // ── Identities ────────────────────────────────────────────────────

    public async getRemoteIdentity(address: SignalAddress): Promise<Uint8Array | null> {
        const target = toSignalAddressParts(address)
        const key = this.k(
            'signal:ident',
            this.sessionId,
            target.user,
            target.server,
            String(target.device)
        )
        const data = await this.getBufferWithTtl(key)
        if (!data) return null
        return new Uint8Array(data)
    }

    public async getRemoteIdentities(
        addresses: readonly SignalAddress[]
    ): Promise<readonly (Uint8Array | null)[]> {
        if (addresses.length === 0) return []
        const keys = new Array<string>(addresses.length)
        for (let i = 0; i < addresses.length; i += 1) {
            const target = toSignalAddressParts(addresses[i])
            keys[i] = this.k(
                'signal:ident',
                this.sessionId,
                target.user,
                target.server,
                String(target.device)
            )
        }
        const values = await this.mgetBufferWithTtl(keys)
        return values.map((data) => (data ? new Uint8Array(data) : null))
    }

    public async setRemoteIdentity(address: SignalAddress, identityKey: Uint8Array): Promise<void> {
        const target = toSignalAddressParts(address)
        const key = this.k(
            'signal:ident',
            this.sessionId,
            target.user,
            target.server,
            String(target.device)
        )
        await this.setWithTtl(key, toRedisBuffer(identityKey))
    }

    public async setRemoteIdentities(
        entries: readonly {
            readonly address: SignalAddress
            readonly identityKey: Uint8Array
        }[]
    ): Promise<void> {
        if (entries.length === 0) return
        const pairs: Array<readonly [string, Buffer]> = []
        for (const entry of entries) {
            const target = toSignalAddressParts(entry.address)
            const key = this.k(
                'signal:ident',
                this.sessionId,
                target.user,
                target.server,
                String(target.device)
            )
            pairs.push([key, toRedisBuffer(entry.identityKey)])
        }
        await this.msetWithTtl(pairs)
    }

    // ── Clear ─────────────────────────────────────────────────────────

    public async clear(): Promise<void> {
        await this.purge(this.k('signal:ident', this.sessionId, '*'))
    }
}
