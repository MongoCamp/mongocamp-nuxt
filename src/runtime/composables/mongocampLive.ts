import { getCurrentInstance, getCurrentScope, onMounted, onScopeDispose, ref, shallowRef } from 'vue'
import type { MongocampCollectionName, MongocampDocument, MongocampExpandedDocument, MongocampExpandPath } from '../types/collections'
import { documentId, fromExtendedJson } from '../utils/extendedJson'
import { createSseParser } from '../utils/sse'
import type { MongocampRequestError } from '../types/collection'
import { markExpanded, useMongocampCollection } from './mongocampCollection'
import { useMongocampStorage } from './mongocampStorage'
import { useMongocampUrl } from './mongocampUrl'
import { useRuntimeConfig } from '#app'
import type { LiveOptions, LiveState, LiveStatus } from '../types/live'

/**
 * A live list in one line (2.3.0): `const { documents, status } = useMongocampLive('orders', { filter: 'status:open' })`. The documents
 * are loaded with the typed composable and kept in sync with the live updates of the server (Server-Sent Events on change streams):
 *
 * - mode `patch` (default without `sort` and `page`): an update changes the document in the list, a new one is added, a removed one goes;
 * - mode `refetch` (default with `sort` or `page`): every change loads the page again (debounced), so order and paging stay right;
 * - without a replica set the server answers 501: the list is loaded every `pollInterval` instead (`status: 'polling'`);
 * - a lost connection is opened again (backoff up to 30 s) and resumes after the last event it got.
 *
 * In a component it starts when it is mounted (in the browser) and stops when the component is unmounted.
 */

export type { LiveOptions, LiveState, LiveStatus } from '../types/live'

const MaxBackoff = 30_000
const RefetchDebounce = 200
const MaxPollBackoff = 60_000
let pollingExplained = false

/** Structural equality of two documents (ObjectId, Date and other BSON values included). */
function sameValue(x: unknown, y: unknown): boolean {
  if (Object.is(x, y)) {
    return true
  }
  if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) {
    return false
  }
  if (x instanceof Date || y instanceof Date) {
    return x instanceof Date && y instanceof Date && x.getTime() === y.getTime()
  }
  if (Array.isArray(x) || Array.isArray(y)) {
    return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((entry, index) => sameValue(entry, y[index]))
  }
  const hex = (value: object) => (typeof (value as { toHexString?: unknown }).toHexString === 'function' ? (value as { toHexString: () => string }).toHexString() : undefined)
  if (hex(x) !== undefined || hex(y) !== undefined) {
    return hex(x) === hex(y)
  }
  const plain = (value: object) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null
  if (!plain(x) || !plain(y)) {
    return JSON.stringify(x) === JSON.stringify(y)
  }
  const keys = Object.keys(x)
  return keys.length === Object.keys(y).length && keys.every(key => key in y && sameValue((x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key]))
}

/** Same ids in the same order; a version marker (`updatedAt` / `_rev`) present on both decides, else the documents are compared structurally. */
/** Exported for the microbenchmarks (`bench/live.bench.ts`), not part of the public API. */
export function sameDocuments(current: Record<string, unknown>[], next: Record<string, unknown>[]): boolean {
  return current.length === next.length && current.every((document, index) => {
    const other = next[index]!
    if (documentId(document) !== documentId(other)) {
      return false
    }
    for (const marker of ['updatedAt', '_rev']) {
      if (document[marker] !== undefined && other[marker] !== undefined) {
        return sameValue(document[marker], other[marker])
      }
    }
    return sameValue(document, other)
  })
}

/**
 * The pure patch step of a live event: a `document` upserts (replaces or appends) the document of `id`, without one the document is removed.
 * The list is replaced, never mutated; `positions` (id -> index) is kept in step in place. Exported for the microbenchmarks, not public API.
 */
export function applyPatchEvent(documents: Record<string, unknown>[], positions: Map<string, number>, id: string, document: Record<string, unknown> | undefined): { documents: Record<string, unknown>[], positions: Map<string, number> } {
  const index = positions.get(id) ?? -1
  if (document === undefined) {
    if (index < 0) {
      return { documents, positions }
    }
    const next = documents.slice()
    next.splice(index, 1)
    positions.delete(id)
    for (let position = index; position < next.length; position++) {
      positions.set(documentId(next[position]!), position)
    }
    return { documents: next, positions }
  }
  const next = documents.slice()
  if (index < 0) {
    positions.set(id, next.push(document) - 1)
  }
  else {
    next[index] = document
  }
  return { documents: next, positions }
}

export function useMongocampLive<N extends MongocampCollectionName, K extends MongocampExpandPath<N>>(name: N, options: Omit<LiveOptions, 'expand'> & { expand: readonly K[] }): LiveState<MongocampExpandedDocument<N, K>>
export function useMongocampLive<N extends MongocampCollectionName>(name: N, options?: LiveOptions): LiveState<MongocampDocument<N>>
export function useMongocampLive<T extends object = Record<string, unknown>>(name: string, options?: LiveOptions): LiveState<T>
export function useMongocampLive(name: string, options: LiveOptions = {}): LiveState<Record<string, unknown>> {
  const collection = useMongocampCollection(name)
  const url = useMongocampUrl()
  const session = useMongocampStorage()
  // the rows of the first load (the default of the module when none is given): a patch never grows the list beyond them (2.5.0)
  const rows = options.rowsPerPage ?? useRuntimeConfig().public.mongocamp?.paginationSize
  const mode = options.mode ?? (options.sort !== undefined || options.page !== undefined ? 'refetch' : 'patch')

  // 2.x: a shallow ref: the documents are not wrapped in deep proxies; the list is replaced (never mutated), so a change always re-renders
  const documents = shallowRef<Record<string, unknown>[]>([])
  // the position of each document id in the list, kept in step with every change of the list
  let positions = new Map<string, number>()
  const status = ref<LiveStatus>('idle')
  const error = ref<MongocampRequestError | Error | null>(null)
  let abort: AbortController | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let lastEventId: string | undefined
  let backoff = 1000
  let stopped = true
  let pollDelay = options.pollInterval ?? 5000
  let polling = false
  // a load that is not the latest one is dropped: a slower, earlier answer must not replace newer data
  let seq = 0

  const setDocuments = (list: Record<string, unknown>[]): void => {
    documents.value = list
    positions = new Map(list.map((document, index) => [documentId(document), index]))
  }

  /** Loads the list; true when it changed (the list is not assigned when the result is the same). */
  const load = async (): Promise<boolean> => {
    const mine = ++seq
    try {
      const loaded = await collection.find(options)
      if (mine !== seq) {
        return false
      }
      error.value = null
      if (sameDocuments(documents.value, loaded)) {
        return false
      }
      setDocuments(loaded)
      return true
    }
    catch (caught) {
      if (mine !== seq) {
        return false
      }
      error.value = caught as MongocampRequestError
      return false
    }
  }

  const reload = async (): Promise<void> => {
    await load()
  }

  const refetch = (): void => {
    clearTimeout(debounce)
    debounce = setTimeout(() => void reload(), RefetchDebounce)
  }

  const apply = (event: string, data: Record<string, unknown>): void => {
    // 2.10.0: `refresh` — too many documents refer to a changed document (followRefs)
    if (event === 'reset' || event === 'refresh') {
      void reload()
      return
    }
    if (mode === 'refetch') {
      refetch()
      return
    }
    const id = documentId(fromExtendedJson({ _id: data.id }))
    const index = positions.get(id) ?? -1
    if (event === 'remove') {
      documents.value = applyPatchEvent(documents.value, positions, id, undefined).documents
    }
    else if (event === 'upsert' && data.document !== undefined) {
      const document = markExpanded(fromExtendedJson<Record<string, unknown>>(data.document), options.expand)
      if (index < 0 && typeof rows === 'number' && rows > 0 && documents.value.length >= rows) {
        // a new document on a full list: the server decides which documents the first rows are
        refetch()
        return
      }
      documents.value = applyPatchEvent(documents.value, positions, id, document).documents
    }
  }

  const hidden = (): boolean => typeof document !== 'undefined' && document.hidden

  const schedulePoll = (): void => {
    clearTimeout(poll)
    if (!polling || hidden()) {
      return
    }
    poll = setTimeout(async () => {
      // an unchanged or failed load waits twice as long (up to a cap), a change starts again at the interval
      const changed = await load()
      pollDelay = changed ? (options.pollInterval ?? 5000) : Math.min(pollDelay * 2, Math.max(MaxPollBackoff, options.pollInterval ?? 5000))
      schedulePoll()
    }, pollDelay)
  }

  const onVisibility = (): void => {
    if (!polling) {
      return
    }
    if (hidden()) {
      clearTimeout(poll)
      return
    }
    // back in the tab: one load at once, then the interval again
    pollDelay = options.pollInterval ?? 5000
    void load().then(schedulePoll)
  }

  const stopPolling = (): void => {
    polling = false
    clearTimeout(poll)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }

  const startPolling = (): void => {
    status.value = 'polling'
    if (!pollingExplained) {
      pollingExplained = true
      console.info('[mongocamp] live updates need a replica set (change streams); the list is loaded every few seconds instead')
    }
    stopPolling()
    polling = true
    pollDelay = options.pollInterval ?? 5000
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    schedulePoll()
  }

  const connect = async (): Promise<void> => {
    if (stopped) {
      return
    }
    status.value = 'connecting'
    // 4.0.5: each connection has its own controller; one that is no longer the current one (stop, then start before its abort arrived)
    // ends without reconnecting, so there is never a second stream
    abort?.abort()
    const controller = new AbortController()
    abort = controller
    const current = (): boolean => !stopped && abort === controller
    const query = new URLSearchParams()
    if (options.filter !== undefined && options.filter !== '') {
      query.set('filter', options.filter)
    }
    // 2.4.0: the upserts carry the expanded references like the first load
    for (const field of options.expand ?? []) {
      query.append('expand', field)
    }
    if (options.filterCaseInsensitive) {
      query.set('filterCaseInsensitive', 'true')
    }
    if (options.followRefs === true && (options.expand ?? []).length > 0) {
      query.set('followRefs', 'true')
    }
    const headers: Record<string, string> = { accept: 'text/event-stream' }
    if (session.value.token) {
      headers.authorization = `Bearer ${session.value.token}`
    }
    if (lastEventId !== undefined) {
      headers['last-event-id'] = lastEventId
    }
    try {
      const search = query.toString()
      const response = await fetch(`${url}/mongodb/collections/${encodeURIComponent(name)}/documents/watch${search === '' ? '' : `?${search}`}`, { headers, signal: controller.signal })
      if (!current()) {
        void response.body?.cancel().catch(() => undefined)
        return
      }
      if (response.status === 501) {
        startPolling()
        return
      }
      if (!response.ok || response.body === null) {
        throw Object.assign(new Error(response.headers.get('x-error-message') ?? `live updates failed with status ${response.status}`), { status: response.status })
      }
      status.value = 'live'
      backoff = 1000
      const parse = createSseParser((message) => {
        if (message.id !== undefined) {
          lastEventId = message.id
        }
        let data: Record<string, unknown>
        try {
          data = message.data === '' ? {} : JSON.parse(message.data) as Record<string, unknown>
        }
        catch {
          // 2.5.0: an event that is no JSON is reported and skipped; before, it ended the stream and reconnected silently
          error.value = new Error(`live updates: the data of the event ${message.event} is no JSON`)
          return
        }
        apply(message.event, data)
      })
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          break
        }
        if (!current()) {
          void reader.cancel().catch(() => undefined)
          return
        }
        parse(value)
      }
    }
    catch (caught) {
      if (!current()) {
        return
      }
      const failure = caught as Error & { status?: number }
      // a session that is no longer valid or a missing grant: retrying does not help
      if (failure.status === 401 || failure.status === 403) {
        error.value = failure
        status.value = 'error'
        // 4.0.5: stopped like a 401 / 403 of the first load, so start() works again (after a new login)
        stopped = true
        return
      }
    }
    if (current()) {
      status.value = 'connecting'
      reconnect = setTimeout(() => void connect(), backoff)
      backoff = Math.min(backoff * 2, MaxBackoff)
    }
  }

  const start = async (): Promise<void> => {
    if (!stopped) {
      return
    }
    stopped = false
    await reload()
    // 2.5.0: a session that is not valid or a missing grant (401 / 403 of the first load): no stream that would fail the same way
    const failedStatus = (error.value as { status?: number } | null)?.status
    if (failedStatus === 401 || failedStatus === 403) {
      status.value = 'error'
      stopped = true
      return
    }
    void connect()
  }

  const stop = (): void => {
    stopped = true
    abort?.abort()
    // 4.0.5: the aborted connection is no longer the current one, also when start() comes before its abort arrives
    abort = undefined
    clearTimeout(reconnect)
    clearTimeout(debounce)
    stopPolling()
    status.value = 'stopped'
  }

  if (options.immediate !== false) {
    if (getCurrentInstance() !== null) {
      onMounted(() => void start())
    }
    else if (import.meta.client) {
      void start()
    }
  }
  if (getCurrentScope() !== undefined) {
    onScopeDispose(stop)
  }
  return { documents, status, error, start, stop, reload }
}
