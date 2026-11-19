import type { WaAuthCredentials } from '@auth/types'
import { proto, type Proto } from '@proto'

/** ADV account type of the session; credentials saved before the field existed read as `E2EE`. */
export function resolveAdvAccountType(
    credentials: Pick<WaAuthCredentials, 'advAccountType'> | null | undefined
): Proto.ADVEncryptionType {
    return credentials?.advAccountType ?? proto.ADVEncryptionType.E2EE
}

/** `true` when the account is flagged `HOSTED`, i.e. its number is also linked to the Cloud API. */
export function isHostedAdvAccount(
    credentials: Pick<WaAuthCredentials, 'advAccountType'> | null | undefined
): boolean {
    return resolveAdvAccountType(credentials) === proto.ADVEncryptionType.HOSTED
}
