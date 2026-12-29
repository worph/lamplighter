import { describe, expect, it } from 'vitest'
import { readTail } from './forges/github.js'

/** A response whose body arrives in the given pieces. */
function streamed(pieces: string[]): Response {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of pieces) c.enqueue(enc.encode(p))
        c.close()
      },
    }),
  )
}

describe('the tail of a job log', () => {
  it('is the whole log when it is short', async () => {
    expect(await readTail(streamed(['ab', 'cd']), 10)).toBe('abcd')
    expect(await readTail(new Response(null), 10)).toBe('')
  })

  it('is the last bytes of a longer one, however it is cut into chunks', async () => {
    const log = Array.from({ length: 200 }, (_, i) => `line ${i}\n`).join('')
    for (const n of [1, 7, 64, 5000]) {
      const pieces: string[] = []
      for (let i = 0; i < log.length; i += n) pieces.push(log.slice(i, i + n))
      expect(await readTail(streamed(pieces), 50)).toBe(log.slice(-50))
    }
  })

  it('keeps a character split between two chunks', async () => {
    const bytes = new TextEncoder().encode('é!')
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 1))
        c.enqueue(bytes.slice(1))
        c.close()
      },
    })
    expect(await readTail(new Response(body), 10)).toBe('é!')
  })
})
