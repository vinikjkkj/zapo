import { unwrapMessage } from '@message/encode/content'
import type { Proto } from '@proto'
import { tryAsRecord } from '@util/coercion'

/** Parsed native-flow response. Params retain their JSON types without copying. */
export interface WaNativeFlowResponse {
    readonly name: string
    readonly params: Readonly<Record<string, unknown>>
}

/** One named component from a Business app form response. Values can contain personal data
 * even when isSensitive is false; avoid logging responses.
 */
export interface WaNativeFormField {
    readonly screenId: string
    readonly type: string
    readonly name: string
    readonly label: string | Readonly<Record<string, unknown>>
    readonly value?: unknown
    readonly isSensitive: boolean
}

/** Flattened Business app form response. Duplicate names in `answers` (null prototype) keep
 * the last value; `fields` keeps every occurrence with its screen.
 */
export interface WaNativeFormResponse {
    readonly flowId: string
    readonly flowName: string
    readonly title: string
    readonly fields: readonly WaNativeFormField[]
    readonly answers: Readonly<Record<string, unknown>>
}

/** Selected reply from a buttons, list, or template message. */
export interface WaSelectedMessageResponse {
    readonly id: string
    /** Null when the sender omitted the display text. */
    readonly text: string | null
}

/** Treats malformed external JSON as a parse miss while propagating unexpected failures. */
function parseJsonRecord(json: string): Record<string, unknown> | null {
    try {
        return tryAsRecord(JSON.parse(json))
    } catch (error) {
        if (error instanceof SyntaxError) return null
        throw error
    }
}

/** Reads a native-flow reply, including wrapped messages. Returns null for absent or
 * malformed params JSON.
 */
export function parseNativeFlowResponse(message: Proto.IMessage): WaNativeFlowResponse | null {
    const response = unwrapMessage(message).interactiveResponseMessage?.nativeFlowResponseMessage
    if (!response?.name || typeof response.paramsJson !== 'string') return null
    const params = parseJsonRecord(response.paramsJson)
    return params ? { name: response.name, params } : null
}

/** Reads a galaxy_message form response. Like Android, version 2 reads `screens` and any other
 * version reads `response`. Returns null for a malformed envelope; malformed screens or
 * components are skipped.
 */
export function parseNativeFormResponse(message: Proto.IMessage): WaNativeFormResponse | null {
    const response = parseNativeFlowResponse(message)
    if (response?.name !== 'galaxy_message') return null
    const params = tryAsRecord(response.params.wa_flow_response_params)
    if (
        !params ||
        typeof params.flow_id !== 'string' ||
        typeof params.response_message !== 'string'
    )
        return null
    const body = parseJsonRecord(params.response_message)
    if (!body) return null
    const screens = body.version === 2 ? body.screens : body.response
    if (!Array.isArray(screens)) return null
    const fields: WaNativeFormField[] = []
    const answers: Record<string, unknown> = Object.create(null)
    for (const screenEntry of screens) {
        const screen = tryAsRecord(screenEntry)
        if (!screen || typeof screen.id !== 'string' || !Array.isArray(screen.components)) continue
        for (const entry of screen.components) {
            const component = tryAsRecord(entry)
            if (
                !component ||
                typeof component.name !== 'string' ||
                component.name === '' ||
                typeof component.type !== 'string'
            )
                continue
            const sensitive = component.sensitive ?? component.isSensitive
            if (sensitive !== undefined && typeof sensitive !== 'boolean') continue
            const label = component.label === undefined ? '' : component.label
            const parsedLabel = typeof label === 'string' ? label : tryAsRecord(label)
            if (parsedLabel === null) continue
            fields.push({
                screenId: screen.id,
                type: component.type,
                name: component.name,
                label: parsedLabel,
                value: component.value,
                isSensitive: sensitive === true
            })
            answers[component.name] = component.value
        }
    }
    return {
        flowId: params.flow_id,
        flowName: typeof params.flow_name === 'string' ? params.flow_name : '',
        title: typeof params.title === 'string' ? params.title : '',
        fields,
        answers
    }
}

/** Reads the selected ID and text from buttons, list, or template replies, including wrapped
 * messages. Native single_select replies use parseNativeFlowResponse instead.
 */
export function parseSelectedMessageResponse(
    message: Proto.IMessage
): WaSelectedMessageResponse | null {
    const msg = unwrapMessage(message)
    const id =
        msg.buttonsResponseMessage?.selectedButtonId ??
        msg.listResponseMessage?.singleSelectReply?.selectedRowId ??
        msg.templateButtonReplyMessage?.selectedId
    if (!id) return null
    const text =
        msg.buttonsResponseMessage?.selectedDisplayText ??
        msg.listResponseMessage?.title ??
        msg.templateButtonReplyMessage?.selectedDisplayText ??
        null
    return { id, text }
}
