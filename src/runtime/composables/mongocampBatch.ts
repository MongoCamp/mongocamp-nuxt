import type { BatchResponse } from '../api'
import type { MongocampCollectionName, MongocampDocumentInput } from '../types/collections'
import { documentId, toExtendedJson } from '../utils/extendedJson'
import { MongocampRequestError } from '../utils/requestError'
import type { DocumentIdentity } from './mongocampCollection'
import { useMongocampApi } from './mongocampApi'

/**
 * Several writes in one request (2.10.0, `POST /mongodb/batch`), typed for declared collections:
 *
 *   const { run } = useMongocampBatch()
 *   await run([
 *     { op: 'insert', collection: 'orders', document: { item: 'book', qty: 1 } },
 *     { op: 'update', collection: 'stock', id: stockItem, document: { count: 4 } },
 *   ])                                   // atomic: all or nothing (needs a replica set)
 *   await run(operations, { atomic: false }) // one after another, each result reported
 *
 * Documents are sent as Extended JSON (`ObjectId`, `Date` keep their types). A failing atomic batch throws a `MongocampRequestError`
 * (the message names the operation); a non-atomic one answers `ok: false` with the error for that operation.
 */

type Operation<N extends string, I>
  = | { op: 'insert', collection: N, document: I }
    | { op: 'replace', collection: N, id: DocumentIdentity, document: I }
    | { op: 'update', collection: N, id: DocumentIdentity, document: Partial<I> }
    | { op: 'delete', collection: N, id: DocumentIdentity }

export type MongocampBatchOperation
  = | { [N in MongocampCollectionName]: Operation<N, MongocampDocumentInput<N>> }[MongocampCollectionName]
    | Operation<string, Record<string, unknown>>

export function useMongocampBatch() {
  const { documentApi } = useMongocampApi()

  async function run(operations: readonly MongocampBatchOperation[], options: { atomic?: boolean } = {}): Promise<BatchResponse> {
    const batchRequest = {
      atomic: options.atomic ?? true,
      operations: operations.map(operation => ({
        op: operation.op,
        collection: operation.collection,
        ...('id' in operation ? { id: documentId(operation.id) } : {}),
        ...('document' in operation ? { document: toExtendedJson(operation.document as Record<string, unknown>) as Record<string, unknown> } : {}),
      })),
    }
    try {
      return await documentApi.batch({ batchRequest })
    }
    catch (error) {
      // 4.0.5: the error type of every client call (before, a plain Error with its fields: isMongocampError was false)
      throw await MongocampRequestError.from(error)
    }
  }

  return { run }
}
