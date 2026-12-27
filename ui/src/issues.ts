import type { Row } from './data'

const sawReasoning = (row: Row) => row.reasoning_events > 0 || row.reasoning_tokens > 0

export function cause(row: Row) {
  if (row.phase === 'drop')
    return [
      'Arrival dropped',
      'The client could not dispatch this arrival. Review the queue limit, concurrency and requested rate.',
    ]
  const status = row.http_status
  const code = row.error || row.status
  if (code === 'drain_timeout')
    return [
      'Drain limit reached',
      'The outstanding request exceeded the drain period. Increase the limit or set it to zero to allow all in-flight requests to finish.',
    ]
  if (code === 'simulated_cancel')
    return [
      'Simulated cancellation',
      'This request was cancelled by the resilience test. The provider may continue generating.',
    ]
  if (code === 'invalid_retrieval_response')
    return [
      'Invalid retrieval result',
      'Check the selected protocol and whether the response includes embeddings or ranked results.',
    ]
  if (row.status === 'cancelled')
    return ['Request cancelled', 'The run was stopped while this request was in progress.']
  if (code === 'length_before_text' || (row.status === 'empty' && row.finish_reason === 'length')) {
    const limit = row.cap
    return [
      'Output limit reached before visible text',
      (sawReasoning(row) ? 'The response included reasoning before the limit. ' : '') +
        (limit && row.completion_tokens === limit
          ? 'The ' +
            limit +
            '-token output limit was reached. Clear or raise Max output tokens in Advanced settings.'
          : 'The server reported a length limit. Check its generation limits and remaining context space.'),
    ]
  }
  if (code === 'model_not_found')
    return ['Model unavailable', 'Verify the model ID or gateway endpoint name under Model.']
  if (status === 404) return ['Route not found', 'Check the API base URL, chat route and model ID.']
  if (status === 401 || status === 403)
    return ['Access denied', 'Check the bearer key and whether it has access to this model.']
  if (status === 429 || row.status === 'rate_limit')
    return [
      'Rate limit reached',
      'Check the provider quota and reduce concurrency or request rate.',
    ]
  if (status === 400 || status === 422)
    return [
      'Request rejected',
      'Check the context window, output cap and optional provider parameters.',
    ]
  if (status === 413) return ['Request too large', 'Reduce the input length or document size.']
  if (status >= 500)
    return ['Server error', 'Check the model server and gateway logs before retrying.']
  if (row.status === 'timeout' && row.content_events === 0 && row.stream_events > 0)
    return [
      'Timed out before visible text',
      (sawReasoning(row)
        ? 'The model was sending reasoning. '
        : 'The server sent events without visible text. ') +
        'Check the request timeout in Load & limits or reduce reasoning effort if supported.',
    ]
  if (row.status === 'timeout')
    return [
      code === 'read_timeout' ? 'Response timed out' : 'Request timed out',
      'Check the model server load or raise the timeout under Load & limits.',
    ]
  if (code === 'connect' || code === 'send')
    return ['Connection failed', 'Verify the API base URL and that the model server is reachable.']
  if (code === 'reasoning_without_text' || (row.status === 'empty' && sawReasoning(row)))
    return [
      'Reasoning received without a visible answer',
      'Try a lower reasoning effort in Model → Advanced generation if supported. Check that the gateway forwards the final answer.',
    ]
  if (code === 'no_text' && row.finish_reason === 'stop')
    return [
      'Model stopped without visible text',
      'The server reported a normal stop. Check stop sequences and gateway output formatting. Try one request with Stream responses off to compare.',
    ]
  if (code === 'no_text' || row.status === 'empty')
    return [
      'No visible text',
      'Check the finish reason and whether the model returned only tool calls or reasoning.',
    ]
  if (code === 'missing_done' || code === 'read')
    return [
      'Incomplete stream',
      'The stream ended unexpectedly. Check gateway timeouts and server logs.',
    ]
  if (code === 'provider_error')
    return [
      'Provider reported an error',
      'Check the server logs for the request. Provider response bodies are omitted for privacy.',
    ]
  if (row.status === 'stream_error')
    return [
      'Invalid stream',
      'Check the response format and streaming support for the selected protocol.',
    ]
  return [
    'Request failed',
    'Inspect the request timings and status, then check the model server logs.',
  ]
}

export function issueKey(r: Row) {
  return JSON.stringify([
    r.phase,
    r.status,
    r.error,
    r.http_status,
    r.finish_reason,
    r.cap,
    sawReasoning(r),
    r.stream_events > 0 && r.content_events === 0,
    r.cap != null && r.cap === r.completion_tokens,
  ])
}

export function summarizeIssues(rows: Row[]) {
  const groups = new Map<string, { key: string; row: Row; count: number }>()
  let failed = 0,
    cancelled = 0,
    other = 0,
    dropped = 0
  for (const row of rows) {
    if (row.status === 'ok') continue
    if (row.phase === 'drop') dropped++
    else if (row.status === 'cancelled') cancelled++
    else if (row.phase === 'measure') failed++
    else other++
    const key = issueKey(row)
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { key, row, count: 1 })
  }
  const sorted = [...groups.values()].sort(
    (a, b) =>
      Number(a.row.status === 'cancelled') - Number(b.row.status === 'cancelled') ||
      b.count - a.count,
  )
  const headline = [
    failed && failed + ' measured ' + (failed === 1 ? 'request' : 'requests') + ' failed',
    cancelled && cancelled + ' cancelled',
    dropped && dropped + ' dropped',
    other && other + ' failed ' + (other === 1 ? 'attempt' : 'attempts') + ' outside measurement',
  ]
    .filter(Boolean)
    .join(' · ')
  return { groups: sorted, headline }
}
