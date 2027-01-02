import { mkdirSync } from 'node:fs'

import { ConsoleLogger, createStore, WaClient } from 'zapo-js'

import { createSqliteStore } from '@zapo-js/store-sqlite'

async function main(): Promise<void> {
    mkdirSync('.auth', { recursive: true })

    const store = createStore({
        backends: {
            sqlite: createSqliteStore({ path: '.auth/state.sqlite' })
        },
        providers: {
            auth: 'sqlite',
            signal: 'sqlite',
            preKey: 'sqlite',
            session: 'sqlite',
            identity: 'sqlite',
            senderKey: 'sqlite',
            appState: 'sqlite',
            privacyToken: 'sqlite',
            messages: 'sqlite',
            threads: 'sqlite',
            contacts: 'sqlite'
        }
    })

    const client = new WaClient({ store, sessionId: 'default' }, new ConsoleLogger('info'))

    client.on('auth_qr', ({ qr }) => {
        console.log('scan this:', qr)
    })

    client.on('auth_paired', ({ credentials }) => {
        console.log('paired as', credentials.meJid)
    })

    client.on('message', (event) => {
        const text = event.message?.conversation ?? event.message?.extendedTextMessage?.text
        if (text !== 'ping') {
            return
        }
        client.message.send(event.key.remoteJid, 'pong').catch((error: unknown) => {
            console.error('reply failed:', error)
        })
    })

    const shutdown = (): void => {
        client
            .disconnect()
            .catch(() => undefined)
            .finally(() => process.exit(0))
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)

    await client.connect()
}

main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
})
