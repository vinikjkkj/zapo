/** Builder for inbound top-level `<status/>` stanzas (a status update outside `<message/>`). */

import type { BinaryNode } from '../../transport/codec'

import { buildMessage, type BuildMessageInput } from './message'

export type BuildStatusInput = BuildMessageInput

export function buildStatus(input: BuildStatusInput): BinaryNode {
    return { ...buildMessage(input), tag: 'status' }
}
