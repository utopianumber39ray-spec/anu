/**
 * Fail-closed answerer for every runtime-to-host request. ANU never grants an
 * escalation: `allowed-once` is not reachable from this handler, and unknown
 * request methods are answered with a JSON-RPC error rather than a result.
 */

/** Result for an approval/request frame on the DSH SDK wire. */
export interface ApprovalRejection {
  readonly outcome: 'rejected' | 'cancelled'
}

/**
 * Answer one DSH request. Approval is always `rejected`; native user questions
 * are cancelled because the ask-user tool is disabled by policy. Anything else
 * throws so the peer sends an error response and the runtime fails closed.
 */
export function dshRequestHandler(
  method: string,
  _params: Record<string, unknown>,
): Promise<ApprovalRejection> {
  if (method === 'approval/request') return Promise.resolve({ outcome: 'rejected' })
  if (method === 'user-question/ask') return Promise.resolve({ outcome: 'cancelled' })
  return Promise.reject(new Error(`ANU rejects unsupported DSH runtime request: ${method}`))
}
