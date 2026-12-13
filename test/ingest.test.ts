import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import Lunary from "../src/lunary"

const response = (...success: boolean[]) =>
  Response.json({ results: success.map((value) => ({ success: value })) })

describe("ingestion acknowledgments", () => {
  let monitor: Lunary
  let fetchSpy, log, error

  beforeEach(() => {
    monitor = new Lunary()
    monitor.init({
      publicKey: "test-key",
      apiUrl: "https://example.invalid",
      verbose: true,
    })
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
      response(true)
    )
    log = spyOn(console, "log").mockImplementation(() => {})
    error = spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    monitor.queue = []
    fetchSpy.mockRestore()
    log.mockRestore()
    error.mockRestore()
  })

  test("accepts a complete successful batch", async () => {
    fetchSpy.mockResolvedValueOnce(response(true, true))
    monitor.info("one")
    monitor.info("two")
    await monitor.flush()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith("Lunary: Events sent")
    expect(error).not.toHaveBeenCalled()
    expect(monitor.queue).toHaveLength(0)
  })

  test("reports a rejected request without echoing the response or credentials", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response("private response", {
        status: 401,
        statusText: "private status",
      })
    )
    monitor.info("private event")
    await monitor.flush()
    await monitor.flush()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain("http_status=401")
    expect(error.mock.calls[0][0]).toContain("batch_size=1")
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private|test-key/)
    expect(log).not.toHaveBeenCalledWith("Lunary: Events sent")
  })

  test("accounts for failed events even on HTTP 200 without replaying successes", async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        results: [
          { id: "private-id", success: true },
          { id: "private-id", success: false, error: "private failure" },
          { success: false },
        ],
      })
    )
    monitor.trackEvent("llm", "start", { runId: "private-id" })
    monitor.trackEvent("llm", "end", { runId: "private-id" })
    monitor.info("log without a run ID")
    await monitor.flush()
    await monitor.flush()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain("rejected=2")
    expect(error.mock.calls[0][0]).toContain("batch_size=3")
    expect(JSON.stringify(error.mock.calls)).not.toContain("private")
    expect(log).not.toHaveBeenCalledWith("Lunary: Events sent")
  })

  test("treats malformed or incomplete acknowledgments as unconfirmed", async () => {
    for (const result of [
      new Response("private HTML"),
      Response.json({ results: null }),
      Response.json({ results: [{ success: "false" }] }),
      response(),
      response(true, true),
    ]) {
      fetchSpy.mockResolvedValueOnce(result)
      monitor.info("one")
      await monitor.flush()
    }
    expect(fetchSpy).toHaveBeenCalledTimes(5)
    expect(error).toHaveBeenCalledTimes(5)
    expect(JSON.stringify(error.mock.calls)).not.toContain("private")
    expect(log).not.toHaveBeenCalledWith("Lunary: Events sent")
  })

  test("reports unconfirmed writes without exposing exceptions or retrying", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("private exception"))
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 429 }))
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 503 }))
    for (let i = 0; i < 3; i++) {
      monitor.info("private event")
      await monitor.flush()
    }
    await monitor.flush()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(error).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(error.mock.calls)).not.toContain("private")
    expect(error.mock.calls[0][0]).toContain("unconfirmed=1")
    expect(error.mock.calls[1][0]).toContain("http_status=429")
    expect(error.mock.calls[2][0]).toContain("http_status=503")
    expect(log).not.toHaveBeenCalledWith("Lunary: Events sent")
  })

  test("a serialization failure cannot block later events", async () => {
    const circular = { self: null }
    circular.self = circular
    monitor.verbose = false
    monitor.info("private event", circular)
    await monitor.flush()
    monitor.info("next")
    await monitor.flush()
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain("Could not encode")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).events[0].message).toBe(
      "next"
    )
  })

  test("bounds batches and reports both missing and rejected acknowledgments", async () => {
    fetchSpy.mockResolvedValueOnce(response(false, true))
    for (let i = 0; i < 21; i++) monitor.info(String(i))
    await monitor.flush()
    expect(
      fetchSpy.mock.calls.map(
        ([, options]) => JSON.parse(String(options.body)).events.length
      )
    ).toEqual([20, 1])
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain("rejected=1 unconfirmed=18")
    expect(log).toHaveBeenCalledWith("Lunary: Events sent")
  })

  test("concurrent flushes wait for the active batch and later arrivals", async () => {
    let finish: (r: Response) => void
    fetchSpy.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        })
    )
    monitor.info("first")
    const first = monitor.flush()
    monitor.info("second")
    let done = false
    const second = monitor.flush().then(() => {
      done = true
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(done).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    finish(new Response(null, { status: 400 }))
    await Promise.all([first, second])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(
      fetchSpy.mock.calls.map(([, options]) =>
        JSON.parse(String(options.body)).events.map((event) => event.message)
      )
    ).toEqual([["first"], ["second"]])
    expect(monitor.queue).toHaveLength(0)
    expect(error).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith("Lunary: Events sent")
  })
})
