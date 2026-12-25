import { describe, expect, test } from "bun:test"
import {
  decidePrecompact,
  estimateActiveTokens,
  estimateMessageTokens,
  estimatePromptInputTokens,
  modelWindow,
} from "../src/estimate"

describe("modelWindow", () => {
  test("prefers the smaller of context and input limits", () => {
    expect(modelWindow({ context: 262_144, input: 262_144, output: 32_768 })).toBe(262_144)
    expect(modelWindow({ context: 1_000_000, input: 900_000, output: 128_000 })).toBe(900_000)
    expect(modelWindow({ context: 128_000, output: 8_000 })).toBe(128_000)
    expect(modelWindow(undefined)).toBe(0)
  })
})

describe("estimateMessageTokens", () => {
  test("counts user text, attachment metadata and assistant tool calls/results", () => {
    expect(estimateMessageTokens({ type: "user", text: "a".repeat(400) })).toBe(100)
    const assistant = estimateMessageTokens({
      type: "assistant",
      content: [
        { type: "text", text: "b".repeat(80) },
        {
          type: "tool",
          name: "read",
          state: { status: "completed", input: { path: "x" }, content: [{ type: "text", text: "c".repeat(40) }] },
        },
      ],
    })
    expect(assistant).toBe(34)
  })

  test("counts reasoning and tool calls/results in assistant messages", () => {
    expect(estimateMessageTokens({ type: "assistant", content: [{ type: "reasoning", text: "d".repeat(40) }] })).toBe(10)
  })
})

describe("estimateActiveTokens", () => {
  test("uses the last measured assistant reply as the anchor and estimates only newer messages", () => {
    const messages = [
      { type: "user", text: "x".repeat(400) },
      {
        type: "assistant",
        model: { providerID: "p", id: "m" },
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 0 } },
        content: [{ type: "text", text: "y".repeat(400) }],
      },
      { type: "user", text: "z".repeat(200) },
      { type: "synthetic", text: "s".repeat(40) },
    ]
    const result = estimateActiveTokens(messages, { providerID: "p", id: "m" })
    expect(result.anchored).toBe(true)
    expect(result.measured).toBe(1025)
    expect(result.estimated).toBe(60)
    expect(result.used).toBe(1085)
  })

  test("ignores an anchor from a different model", () => {
    const messages = [
      {
        type: "assistant",
        model: { providerID: "other", id: "m" },
        tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 500, write: 0 } },
        content: [{ type: "text", text: "ok" }],
      },
      { type: "user", text: "hello" },
    ]
    const result = estimateActiveTokens(messages, { providerID: "p", id: "m" })
    expect(result.anchored).toBe(false)
    expect(result.measured).toBe(0)
    expect(result.used).toBeGreaterThan(0)
  })

  test("estimates the whole context when no assistant reply has measured usage yet", () => {
    const result = estimateActiveTokens([{ type: "user", text: "a".repeat(400) }, { type: "synthetic", text: "b".repeat(40) }])
    expect(result).toEqual({ used: 110, measured: 0, estimated: 110, anchored: false })
  })
})

describe("estimatePromptInputTokens", () => {
  test("counts prompt text and attachment placeholders", () => {
    expect(estimatePromptInputTokens({ text: "a".repeat(400) })).toBe(100)
    expect(estimatePromptInputTokens({ text: "", files: [{ name: "notes.md" }] })).toBeGreaterThanOrEqual(64)
  })
})

describe("decidePrecompact", () => {
  test("compacts at or above the configured share of the model window", () => {
    expect(decidePrecompact({ activeTokens: 49_999, pendingPromptTokens: 1, window: 100_000, trigger: 0.5 })).toEqual({
      shouldCompact: true,
      used: 50_000,
      threshold: 50_000,
    })
    expect(decidePrecompact({ activeTokens: 49_000, pendingPromptTokens: 500, window: 100_000, trigger: 0.5 }).shouldCompact).toBe(
      false,
    )
  })

  test("does not compact when the model window is unknown", () => {
    expect(decidePrecompact({ activeTokens: 99_999, window: 0, trigger: 0.5 }).shouldCompact).toBe(false)
  })
})
