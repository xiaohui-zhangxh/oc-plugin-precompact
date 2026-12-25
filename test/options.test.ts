import { describe, expect, test } from "bun:test"
import { parsePrecompactOptions, parseTrigger } from "../src/options"

describe("parseTrigger", () => {
  test("accepts percent strings and numeric percents", () => {
    expect(parseTrigger("50%")).toEqual({ fraction: 0.5, label: "50%" })
    expect(parseTrigger("12.5%")).toEqual({ fraction: 0.125, label: "12.5%" })
    expect(parseTrigger(80)).toEqual({ fraction: 0.8, label: "80%" })
  })

  test("rejects out-of-range and malformed values", () => {
    expect(parseTrigger("0%")).toBeNull()
    expect(parseTrigger("101%")).toBeNull()
    expect(parseTrigger("half")).toBeNull()
    expect(parseTrigger(-5)).toBeNull()
    expect(parseTrigger(undefined)).toBeNull()
  })
})

describe("parsePrecompactOptions", () => {
  test("defaults to exercising compaction at 50% with logging on", () => {
    expect(parsePrecompactOptions(undefined)).toMatchObject({
      trigger: 0.5,
      triggerLabel: "50%",
      log: true,
      dryRun: false,
      skipChildSessions: false,
    })
  })

  test("reads nested precompact options", () => {
    expect(
      parsePrecompactOptions({
        precompact: { trigger: "65%", log: false, dryRun: true, skipChildSessions: true },
      }),
    ).toMatchObject({
      trigger: 0.65,
      triggerLabel: "65%",
      log: false,
      dryRun: true,
      skipChildSessions: true,
    })
  })

  test("falls back to 50% on an invalid trigger instead of throwing", () => {
    const parsed = parsePrecompactOptions({ precompact: { trigger: "lots" } })
    expect(parsed.trigger).toBe(0.5)
    expect(parsed.warning).toContain("invalid precompact.trigger")
  })
})
