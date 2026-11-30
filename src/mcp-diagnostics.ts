import type { CityPublicTool } from './city-facts.ts'

type ToolName = CityPublicTool['name'] | 'unknown'
type ReplyOutcome = 'success' | 'tool_error' | 'rpc_error'

type GrokCredentialShape = 'absent' | 'empty' | 'bearer_no_token' | 'city_pass_shape'
  | 'resident_key_shape' | 'jwt_shape' | 'other'
export type GrokLookupOutcome = 'not_needed' | 'match' | 'no_match' | 'failed' | 'timeout'

function emitDiagnostic(label: 'grok_app_request' | 'mcp_tool_call', fields: () => object): void {
  try {
    console.info(label, JSON.stringify(fields()))
  } catch {
    // Provider logging must never change the city result.
  }
}

export function logGrokAppRequest(
  method: unknown, shape: GrokCredentialShape, length: number, challenged: boolean, lookup: GrokLookupOutcome,
  caller: 'grok_agent' | 'no_agent' | 'codex_client',
) {
  const knownMethods = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'ping']
  emitDiagnostic('grok_app_request', () => ({
    method: typeof method === 'string' && knownMethods.includes(method) ? method : 'unknown',
    credential_shape: shape,
    length_bucket: length === 0 ? '0' : length <= 32 ? '1-32' : length <= 128 ? '33-128' : '129+',
    challenged,
    lookup,
    caller,
  }))
}

/**
 * Only closed fields reach the provider log. No request, response or error is accepted.
 * replyPrepared and failed return the elapsed milliseconds, which the city's own
 * private tool-call log (decision #141, src/mcp-call-log.ts) stores as latency_ms.
 * These console records stay anonymous as decision #136 requires.
 */
export function traceMcpToolCall(requestId: string, tool: ToolName) {
  const startedAt = performance.now()
  const identity = Object.freeze({ request_id: requestId, tool })

  function emit(
    event: 'mcp_tool_arrived' | 'mcp_tool_reply_prepared' | 'mcp_tool_failed',
    completion?: Readonly<{
      outcome: ReplyOutcome | 'unexpected_failure'
      transport_status?: number
      http_status?: number
    }>,
  ): number {
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt))
    emitDiagnostic('mcp_tool_call', () => ({
      event,
      ...identity,
      timestamp: new Date().toISOString(),
      ...(completion ? { ...completion, elapsed_ms: elapsedMs } : {}),
    }))
    return elapsedMs
  }

  emit('mcp_tool_arrived')
  return Object.freeze({
    replyPrepared(outcome: ReplyOutcome, transportStatus: number, httpStatus?: number): number {
      return emit('mcp_tool_reply_prepared', {
        outcome,
        transport_status: transportStatus,
        ...(httpStatus === undefined ? {} : { http_status: httpStatus }),
      })
    },
    failed(): number {
      return emit('mcp_tool_failed', { outcome: 'unexpected_failure' })
    },
  })
}
