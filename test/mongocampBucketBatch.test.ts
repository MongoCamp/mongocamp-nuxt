import { describe, expect, it, vi } from 'vitest'
import { ResponseError } from '../src/runtime/api'
import { isMongocampError, MongocampRequestError } from '../src/runtime/utils/requestError'

// 4.0.5: bucket links during server side rendering, the error type of useMongocampBatch

// like Nuxt without experimental.asyncContext: the instance is there only up to the first await of a composable
let nuxtAvailable = true
const fileApi = { createFileLink: vi.fn() }
const documentApi = { batch: vi.fn() }
vi.mock('../src/runtime/composables/mongocampApi', () => ({ useMongocampApi: () => ({ fileApi, documentApi }) }))
vi.mock('../src/runtime/composables/mongocampUrl', () => ({
  useMongocampUrl: () => {
    if (!nuxtAvailable) {
      throw new Error('[nuxt] instance unavailable')
    }
    return 'http://api.local/'
  },
}))

const { fileLink, useMongocampBucket } = await import('../src/runtime/composables/mongocampBucket')
const { useMongocampBatch } = await import('../src/runtime/composables/mongocampBatch')

/** Calls a composable while the Nuxt instance is there, and loses it before the answer comes. */
async function withInstanceUntilFirstAwait<T>(call: () => Promise<T>): Promise<T> {
  nuxtAvailable = true
  const pending = call()
  nuxtAvailable = false
  try {
    return await pending
  }
  finally {
    nuxtAvailable = true
  }
}

describe('bucket links', () => {
  it('fileLink and bucket.link() read the url before the first await (no "[nuxt] instance unavailable")', async () => {
    fileApi.createFileLink.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 1))
      return { url: '/files/avatars/f1/content?sig=x' }
    })
    expect(await withInstanceUntilFirstAwait(() => fileLink('avatars', 'f1'))).toBe('http://api.local/files/avatars/f1/content?sig=x')
    const bucket = useMongocampBucket('avatars')
    expect(await withInstanceUntilFirstAwait(() => bucket.link('f1', { expiresIn: '1h' }))).toBe('http://api.local/files/avatars/f1/content?sig=x')
    expect(fileApi.createFileLink).toHaveBeenLastCalledWith({ bucketName: 'avatars', fileId: 'f1', fileLinkRequest: { expiresIn: '1h' } })
  })
})

describe('useMongocampBatch', () => {
  it('throws a MongocampRequestError (isMongocampError, instanceof) for a failed batch', async () => {
    documentApi.batch.mockRejectedValue(new ResponseError(new Response(JSON.stringify({ msg: 'operation 1 (insert orders): not valid', code: 4001 }), { status: 400, headers: { 'content-type': 'application/json' } }), 'failed'))
    const error = await useMongocampBatch().run([{ op: 'insert', collection: 'orders', document: { qty: 0 } }]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MongocampRequestError)
    expect(isMongocampError(error)).toBe(true)
    expect(error).toMatchObject({ status: 400, code: 4001, message: 'operation 1 (insert orders): not valid', isConflict: false })
  })

  it('keeps the error of the client as it is', async () => {
    const failure = await MongocampRequestError.from(new ResponseError(new Response('{"msg":"no replica set"}', { status: 501 }), 'failed'))
    documentApi.batch.mockRejectedValue(failure)
    await expect(useMongocampBatch().run([])).rejects.toBe(failure)
  })
})
