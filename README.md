<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/vinikjkkj/zapo/master/.github/assets/logo.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/vinikjkkj/zapo/master/.github/assets/logo-light.png" />
    <img src="https://raw.githubusercontent.com/vinikjkkj/zapo/master/.github/assets/logo-light.png" alt="zapo" width="400" />
  </picture>
</p>

<p align="center">
  <strong>High-performance TypeScript implementation of the WhatsApp Web protocol.</strong><br />
  Built for high-scalability workloads, multi-session operation, and full user configurability.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/zapo-js"><img alt="npm version" src="https://img.shields.io/npm/v/zapo-js?color=CB3837" /></a>
  <a href="https://www.npmjs.com/package/zapo-js"><img alt="npm package size" src="https://img.shields.io/npm/unpacked-size/zapo-js?label=package%20size&color=2F855A" /></a>
  <a href="https://github.com/sponsors/vinikjkkj"><img alt="sponsor" src="https://img.shields.io/badge/sponsor-vinikjkkj-EA4AAA?logo=githubsponsors&logoColor=white" /></a>
  <img alt="node version" src="https://img.shields.io/badge/node-%3E%3D20.9.0-339933" />
  <img alt="language" src="https://img.shields.io/badge/language-TypeScript-3178C6" />
  <img alt="focus" src="https://img.shields.io/badge/focus-high--scale%20%2B%20multi--session-0A7EA4" />
</p>

<p align="center">
  📚 <strong>Documentation:</strong> <a href="https://zapo.to/">zapo.to</a> ·
  🛠 <strong>Contributing:</strong> <a href="CONTRIBUTING.md">CONTRIBUTING.md</a> ·
  💛 <strong>Sponsor:</strong> <a href="https://github.com/sponsors/vinikjkkj">GitHub Sponsors</a>
</p>

---

## Stability Notice

> `zapo-js` is stable as of `1.0.0`. The public API follows SemVer:
> breaking changes ship only in a major release; minors add features,
> patches fix bugs.

## Install

```bash
npm install zapo-js
```

Zero mandatory runtime dependencies. Pick the optional packages you need
on top: a persistent store, the media processor for thumbnails /
voice-note metadata, and the native crypto accelerator.

```bash
# Persistent store - choose one
npm install @zapo-js/store-sqlite better-sqlite3
# or @zapo-js/store-redis ioredis
# or @zapo-js/store-postgres pg
# or @zapo-js/store-mysql mysql2
# or @zapo-js/store-mongo mongodb

# Optional - thumbnails + waveforms + voice-note normalization
npm install @zapo-js/media-utils sharp
# plus a system `ffmpeg` + `ffprobe` on PATH (see media-utils README)

# Optional - Rust crypto accelerator, no code change required
npm install @zapo-js/native

# Optional - structured logging
npm install pino pino-pretty
```

`@zapo-js/native` is picked up automatically once installed: the core
resolves it on first use and falls back to the JS implementation when it is
absent, so nothing else changes. It accelerates the two primitives that
dominate the messaging hot path, X25519 ECDH and XEdDSA sign / verify. The
published build is the WASM one (`ZAPO_NATIVE_BACKEND=auto` tries the NAPI
addon first, then WASM); the compiled NAPI addon is not on npm yet and has
to be built from `packages/native`. Set `ZAPO_NATIVE_BACKEND=js` to opt out.

## Quick Start

```ts
import { ConsoleLogger, createStore, WaClient } from 'zapo-js'
import { createSqliteStore } from '@zapo-js/store-sqlite'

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
        messages: 'sqlite', // 'none' to skip the message archive
        threads: 'sqlite', // 'none' to skip
        contacts: 'sqlite' // 'none' to skip
    }
})

const client = new WaClient({ store, sessionId: 'default' }, new ConsoleLogger('info'))

client.on('auth_qr', ({ qr }) => {
    console.log('scan this:', qr)
})

client.on('auth_paired', ({ credentials }) => {
    console.log('paired as', credentials.meJid)
})

client.on('message', async (event) => {
    if (event.message?.conversation === 'ping') {
        await client.message.send(event.key.remoteJid, 'pong')
    }
})

await client.connect()
```

That's the minimum to pair, listen for messages, and reply. For everything
else - sending media, reactions, polls, groups, newsletters, app-state
mutations, business profile, events catalog, store providers, the typed
event map, and the architectural reasoning - read the guides at
**[zapo.to](https://zapo.to/)**.

`client.message.send` also accepts typed `buttons`, `interactive`, `list`,
`carousel`, `native-form`, `payment` (PIX), `charge`, `catalog`, and `product`
content. See the public types and examples in [`src/message/types.ts`](src/message/types.ts).
Top-level `interactive` accepts 1-10 quick replies or 1-3 CTA buttons, without
mixing the two categories. Carousels accept 1-100 cards and use the normal media
upload pipeline. Video header captions are omitted; use the card's `text` for its
body. Product images
must be pre-uploaded, and native product cards require a real product in the
owner's business catalog. Catalog actions use the account phone number, never its LID.
Native-flow button types are `quick-reply`, `cta-url`, `cta-copy`, `cta-call`, and
`cta-catalog` (sent as the snake_case wire names). A first `cta-catalog` button
selects the `cta_catalog` business envelope; the separate `catalog` kind uses
`catalog_message`. `cta-url` URLs are trimmed and must be absolute http(s) URLs;
`webview: true` requests a WebView with full presentation. Product `salePrice`
must not exceed `price`, and a `charge` total must be greater than zero.

```ts
const { flowToken } = await client.message.send(jid, {
    type: 'native-form',
    text: 'Please fill in your details',
    flowId: '123456789', // An existing Business app form
    flowCta: 'Fill form'
})
```

Reply buttons and native-flow quick replies post the choice to the entire group
when used in group chats. The typed `list` uses native-flow `single_select`;
raw `listMessage` sends remain supported.
Omitted or empty button headers use `EMPTY`; non-empty headers use `TEXT`.
Read replies with `parseNativeFlowResponse`, `parseNativeFormResponse`, and
`parseSelectedMessageResponse`, exported from `zapo-js`:

```ts
import { parseNativeFormResponse } from 'zapo-js'

const form = event.message && parseNativeFormResponse(event.message)
if (form) console.log(form.flowId, Object.keys(form.answers))
```

For `menu_options` list replies, read `id`/`description` through
`parseNativeFlowResponse` and the selected title from
`interactiveResponseMessage.body.text`. Like Android, form parsing reads `screens`
when the response `version` is 2 and `response` otherwise. Malformed screens or
components are skipped instead of discarding the whole form. Labels may be strings
or objects; unanswered named components remain in `fields` and `answers` with value
`undefined`. Values may contain sensitive data; `sensitive`/`isSensitive` is
normalized to `isSensitive`, preferring `sensitive` when both exist.

Native forms require an existing form's decimal-string `flowId`. The `formType`
defaults to `template`. When `flowToken` is omitted, each send generates a UUID
and exposes it in the result as `flowToken`.

Read catalog products through `client.business`:

```ts
const page = await client.business.getCatalog(businessJid)
const product = await client.business.getProduct(businessJid, productId)
if (page.after) {
    const nextPage = await client.business.getCatalog(businessJid, { after: page.after })
}
```

Catalog reads require a connected client. Queries for the current account use
its owner view and authenticate internally. Pagination is explicit; prices use
major currency units. `getCatalog` returns an empty page when the business has
no catalog, and `getProduct` returns `null` when the product or the catalog does
not exist. Other failures throw `WaCatalogError`, whose `code` is one of
`WA_CATALOG_ERROR_CODES`. After a throttle, recovery-required or nonce timeout,
owner authentication fails fast for 60 seconds. Image URLs require a separate
media upload before use in a product message.

Business accounts can also change their own catalog:

```ts
await client.business.createCatalog() // once, before the first product
const product = await client.business.createProduct({
    title: 'Coffee',
    images: ['./coffee.jpg'],
    price: 19.9,
    currencyCode: 'BRL'
})
await client.business.editProduct(product.id, {
    title: 'Ground coffee',
    images: product.images.map((image) => ({ url: image.originalUrl })),
    price: 18.5,
    currencyCode: 'BRL',
    isHidden: product.isHidden
})
await client.business.setProductHidden(product.id, true)
await client.business.deleteProducts([product.id])
```

`editProduct` replaces the whole product, so pass every field to keep, including
`videoUrls`. Importer and country-of-origin details are not supported: an edit
omits them. New products go through a Meta review, reported in `reviewStatus`;
other accounts may not see them before it is `APPROVED`. Writes are never retried; after a `CATALOG_QUERY_TIMEOUT` the change
may have been applied.

A mobile-primary business session can set its own name with
`client.business.setVerifiedName(name)`; a linked companion cannot, because the
primary identity key signs it.

Meta GraphQL requests (catalog reads and writes, and coexistence onboarding) use `proxy.graph`,
falling back to the first of `proxy.ws`, `proxy.mediaUpload`, and
`proxy.mediaDownload`.

## Business chat assignments

WhatsApp must enable chat assignment for the Business account. After regular app state sync,
use `await client.chat.getAgents()`, `await client.chat.getChatAssignment(chatJid)` and
`await client.chat.getAssignedChats(agentId)`. The primary device uses the business display name.
Soft-deleted agents remain in the list until removed.

```ts
client.on('agent_update', ({ agentId, agent }) => updateRoster(agentId, agent))
client.on('chat_assignment_update', ({ chatJid, agentId }) => updateInbox(chatJid, agentId))
await client.chat.assignChat(chatJid, agentId)
await client.chat.unassignChat(chatJid)
```

An empty assignment is reported as `null`. An unknown agent stays pending until its record
arrives. The contact store must know the PN and LID mapping for cross-address lookups.
When it does, assignments are written under the LID, as the official clients do.
The built-in app-state providers save the bounded view with the regular cursor. Upgrade
the provider together with core to restore assignments offline. Custom stores can persist
the optional `assignmentData` field on collection updates and return it on reads.
When a restored cursor lacks this field, concurrent lookups share one verified regular
refresh on a connected linked device. The lookup rejects if verification is disabled,
on mobile primary, or when a snapshot is unavailable. An unsuccessful refresh leaves
the previous cursor in place. Snapshot events can remain disabled.

## Packages

The core lives at the repo root (`zapo-js`). Optional packages live in
[`packages/`](packages/) and ship under the `@zapo-js/*` scope. Install
only what you need.

| Package                                              | Peer dependency                                                                       | Purpose                                                                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@zapo-js/store-sqlite`](packages/store-sqlite)     | `better-sqlite3`                                                                      | SQLite persistent store (single-process bots, dev sessions, small-to-medium prod).                                                               |
| [`@zapo-js/store-redis`](packages/store-redis)       | `ioredis`                                                                             | Redis-backed store with native TTL eviction.                                                                                                     |
| [`@zapo-js/store-mongo`](packages/store-mongo)       | `mongodb`                                                                             | MongoDB-backed store with TTL-index eviction.                                                                                                    |
| [`@zapo-js/store-mysql`](packages/store-mysql)       | `mysql2`                                                                              | MySQL / MariaDB-backed store with background cleanup poller.                                                                                     |
| [`@zapo-js/store-postgres`](packages/store-postgres) | `pg`                                                                                  | PostgreSQL-backed store with background cleanup poller.                                                                                          |
| [`@zapo-js/media-utils`](packages/media-utils)       | `sharp` + `file-type` + `ffmpeg`                                                      | `WaMediaProcessor`: thumbnails, waveforms, voice-note normalization.                                                                             |
| [`@zapo-js/native`](packages/native)                 | (none)                                                                                | Rust crypto accelerator for the messaging hot path (X25519 ECDH, XEdDSA sign / verify). Auto-detected once installed; ships as a WASM build.     |
| [`@zapo-js/voip`](packages/voip)                     | `@roamhq/wrtc` + `libmlow-wasm-fork`                                                  | `client.voip` plugin for calls: MLow/WASM codec, SRTP, STUN, WebRTC/SCTP relay transport.                                                        |
| [`@zapo-js/voip-media`](packages/voip-media)         | `libmlow-wasm-fork` (optional, to carry media) + `@roamhq/wrtc` (optional, Node host) | Call media plane with no Node or `zapo-js` dependency, so it runs in the browser: relay transport, STUN, SRTP, RTP/RTCP, MLow codec.             |
| [`@zapo-js/wam`](packages/wam)                       | (none)                                                                                | `client.wam` plugin emitting the client-side WAM telemetry batches WA Web sends, for wire parity and anti-fingerprinting.                        |
| [`@zapo-js/fake-server`](packages/fake-server)       | (none)                                                                                | In-process fake WhatsApp Web server for end-to-end testing.                                                                                      |
| [`@zapo-js/mcp-server`](packages/mcp-server)         | `@modelcontextprotocol/sdk`                                                           | **Dev-only.** MCP server exposing multi-session `WaClient`s as dynamic tools for an LLM agent (Claude Code / Cursor / etc.). Not for production. |

Each package's README has the install + config + integration notes.

## Documentation

- **[zapo.to](https://zapo.to/)** - guides, full API reference, examples,
  protocol notes ([llms.txt](https://zapo.to/llms.txt) index or
  [llms-full.txt](https://zapo.to/llms-full.txt) for LLM context)
- **[`vinikjkkj/zapo-docs`](https://github.com/vinikjkkj/zapo-docs)** -
  source of zapo.to (open issues/PRs there for doc fixes)
- **Per-package READMEs** under [`packages/`](packages/) - one per
  optional package
- **[`AGENTS.md`](AGENTS.md)** - architecture spec + coding rules
  (contributor-facing)

## Contributing

Pull requests are welcome. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for
setup, repo layout, CI, release flow, and the conventions PRs must follow.

Contributors also agree to the [Code of Conduct](CODE_OF_CONDUCT.md),
which includes an **AI-Assisted Contributions** policy covering
disclosure, human ownership, and the rule against bundle-hallucinated
protocol claims.

## Security

Found a vulnerability in the crypto, auth, or Signal layer? Please
**do not open a public issue**. Report it privately via
[GitHub Security Advisories](https://github.com/vinikjkkj/zapo/security/advisories/new)
or email `contact@vinicius.email`. Scope, response window, and
disclosure timeline are documented in [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE) © vinikjkkj

## Support the Project

If `zapo` is useful in your production or study setup, you can support
ongoing development on GitHub Sponsors:
[github.com/sponsors/vinikjkkj](https://github.com/sponsors/vinikjkkj).

## Disclaimer

This project is an independent implementation for engineering and
interoperability research. It is not affiliated with or endorsed by
WhatsApp.
