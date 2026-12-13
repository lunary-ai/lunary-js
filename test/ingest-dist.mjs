import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const originalFetch = globalThis.fetch
const originalError = console.error
try {
  for (const name of ["lunary", "lunary/browser"]) {
    const cjs = require(name)
    for (const client of [(await import(name)).default, cjs.default ?? cjs]) {
      const errors = []
      const batches = []
      console.error = (message) => errors.push(message)
      globalThis.fetch = async (_, { body }) => {
        batches.push(JSON.parse(body).events.length)
        return Response.json({ results: [{ success: batches.length > 1 }] })
      }
      client.init({ publicKey: "test-key", apiUrl: "https://example.invalid" })
      client.info("first")
      await client.flush()
      client.info("next")
      await client.flush()
      assert.deepEqual(batches, [1, 1])
      assert.equal(errors.length, 1)
      assert.match(errors[0], /rejected=1 unconfirmed=0/)
    }
  }
} finally {
  globalThis.fetch = originalFetch
  console.error = originalError
}
