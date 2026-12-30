import type { WaSmbSessionCoordinator } from '@client/coordinators/WaSmbSessionCoordinator'
import {
    buildPairingStatusCallbackVariables,
    buildPreOnboardingSetupVariables,
    buildProcessAuthChallengeVariables,
    parsePreOnboardingSetupData,
    parseProcessAuthChallengeData,
    type WaCoexGraphData,
    type WaCoexPairingStatusCallbackInput,
    type WaCoexProcessAuthChallengeInput,
    type WaCoexProcessAuthChallengeResult
} from '@client/graph/coex-operations'
import { type WaMetaGraphClient, WaMetaGraphError } from '@client/graph/graph-client'
import type { WaClientDependencies } from '@client/WaClientFactory'
import type { Logger } from '@infra/log/types'
import { WA_COEX_GRAPH_DOC_IDS } from '@protocol/coex-graph'
import { toUserJid } from '@protocol/jid'

/** Dependencies for {@link WaCoexGraphCoordinator}, injected by the client factory. */
export interface WaCoexGraphCoordinatorDeps {
    readonly logger: Logger
    readonly authClient: Pick<WaClientDependencies['authClient'], 'getCurrentCredentials'>
    readonly smbSession: Pick<WaSmbSessionCoordinator, 'getSession' | 'discard'>
    readonly graphClient: Pick<WaMetaGraphClient, 'execute'>
}

/**
 * Internal service behind the coexistence calls to Meta: runs the persisted GraphQL
 * operations with the account's SMB access token, renewed once on OAuth error 190.
 */
export class WaCoexGraphCoordinator {
    private readonly logger: Logger
    private readonly authClient: WaCoexGraphCoordinatorDeps['authClient']
    private readonly smbSession: WaCoexGraphCoordinatorDeps['smbSession']
    private readonly graphClient: WaCoexGraphCoordinatorDeps['graphClient']

    public constructor(deps: WaCoexGraphCoordinatorDeps) {
        this.logger = deps.logger.child({ scope: 'coex-graph' })
        this.authClient = deps.authClient
        this.smbSession = deps.smbSession
        this.graphClient = deps.graphClient
    }

    /**
     * Runs a persisted query with the SMB token and returns its `data`, renewing the token
     * once on OAuth error 190.
     *
     * @throws {WaMetaGraphError} on a Graph failure other than a renewable 190.
     * @throws {WaCoexSmbTokenError} when the token cannot be obtained.
     */
    public async callGraph(
        docId: string,
        variables: Readonly<Record<string, unknown>>
    ): Promise<WaCoexGraphData> {
        const selfJid = this.requireSelfJid()
        const session = await this.smbSession.getSession()
        try {
            return await this.graphClient.execute({
                docId,
                variables,
                accessToken: session.accessToken
            })
        } catch (error) {
            if (!(error instanceof WaMetaGraphError) || !error.isOAuthError) {
                throw error
            }
            if (this.currentSelfJid() !== selfJid) {
                this.logger.debug(
                    'smb access token rejected after an account change, not renewing',
                    {
                        docId
                    }
                )
                throw error
            }
            this.logger.debug('smb access token rejected, renewing', { docId })
            this.smbSession.discard(session)
            const renewed = await this.smbSession.getSession()
            return this.graphClient.execute({
                docId,
                variables,
                accessToken: renewed.accessToken
            })
        }
    }

    /** Pre-onboarding setup mutation, run when the user confirms the consent. */
    public async setupPreOnboarding(input: { readonly phoneNumber: string }): Promise<boolean> {
        const data = await this.callGraph(
            WA_COEX_GRAPH_DOC_IDS.PRE_ONBOARDING_SETUP,
            buildPreOnboardingSetupVariables(input)
        )
        return parsePreOnboardingSetupData(data)
    }

    /** `CoexistenceProcessAuthChallenge`: trades the provider challenge for hosted pairing strings. */
    public async processAuthChallenge(
        input: WaCoexProcessAuthChallengeInput
    ): Promise<WaCoexProcessAuthChallengeResult> {
        const data = await this.callGraph(
            WA_COEX_GRAPH_DOC_IDS.PROCESS_AUTH_CHALLENGE,
            buildProcessAuthChallengeVariables(input)
        )
        return parseProcessAuthChallengeData(data)
    }

    /** `CoexCompanionPairingStatusCallback`: reports `PAIRED` or `ERROR` back to Meta. */
    public reportPairingStatus(input: WaCoexPairingStatusCallbackInput): Promise<WaCoexGraphData> {
        return this.callGraph(
            WA_COEX_GRAPH_DOC_IDS.PAIRING_STATUS_CALLBACK,
            buildPairingStatusCallbackVariables(input)
        )
    }

    private currentSelfJid(): string | null {
        const meJid = this.authClient.getCurrentCredentials()?.meJid
        return meJid ? toUserJid(meJid) : null
    }

    private requireSelfJid(): string {
        const selfJid = this.currentSelfJid()
        if (!selfJid) {
            throw new Error('coex graph requires a registered session (no meJid)')
        }
        return selfJid
    }
}
