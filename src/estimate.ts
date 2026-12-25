export type ModelRefLike = {
  providerID?: string
  id?: string
  variant?: string
}

export type ModelLimitLike = {
  context?: number
  input?: number
  output?: number
}

export type UsageTokensLike = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export type MessageLike = {
  type?: string
  text?: string
  model?: ModelRefLike
  error?: unknown
  tokens?: UsageTokensLike
  content?: unknown
  files?: unknown
  skills?: unknown
  name?: string
  command?: string
  output?: { output?: string }
  summary?: string
}

export const estimateText = (value: string | undefined): number => (value ? Math.round(value.length / 4) : 0)

/** The input side of a model's context window, matching OpenCode's own sizing. */
export function modelWindow(limit: ModelLimitLike | undefined): number {
  const context = positive(limit?.context)
  const input = positive(limit?.input)
  if (input && context) return Math.min(input, context)
  return input || context || 0
}

function positive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function jsonLength(value: unknown): number {
  if (value === undefined) return 0
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return 0
  }
}

function contentTokens(content: unknown): number {
  if (typeof content === "string") return estimateText(content)
  if (!Array.isArray(content)) return estimateText(jsonLength(content) ? JSON.stringify(content) : undefined)
  let total = 0
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue
    const part = raw as Record<string, unknown>
    if (part.type === "text" || part.type === "reasoning") {
      total += estimateText(typeof part.text === "string" ? part.text : "")
      continue
    }
    if (part.type === "tool") {
      const name = typeof part.name === "string" ? part.name : ""
      const state = (part.state ?? {}) as Record<string, unknown>
      total += estimateText(name + (typeof state.input === "string" ? state.input : (jsonLength(state.input) ? JSON.stringify(state.input) : "")))
      total += contentTokens(state.content)
      const error = state.error as { message?: unknown } | undefined
      if (typeof error?.message === "string") total += estimateText(error.message)
      continue
    }
    // Unknown part kinds: a conservative fallback for text-like fields only, never media bytes.
    if (typeof part.text === "string") total += estimateText(part.text)
  }
  return total
}

/** Rough incremental cost of one stored message after the last measured assistant reply. */
export function estimateMessageTokens(message: MessageLike | undefined): number {
  if (!message) return 0
  switch (message.type) {
    case "user": {
      let total = estimateText(message.text)
      if (Array.isArray(message.files)) {
        for (const raw of message.files) {
          const file = (raw ?? {}) as Record<string, unknown>
          total += 64 // attachment metadata and framing
          if (typeof file.name === "string") total += estimateText(file.name)
          if (typeof file.description === "string") total += estimateText(file.description)
        }
      }
      if (Array.isArray(message.skills)) {
        for (const raw of message.skills) {
          const skill = (raw ?? {}) as Record<string, unknown>
          if (typeof skill.name === "string") total += estimateText(skill.name)
          if (typeof skill.text === "string") total += estimateText(skill.text)
        }
      }
      return total
    }
    case "assistant":
      return contentTokens(message.content)
    case "compaction":
      return estimateText(message.text ?? message.summary)
    case "synthetic":
    case "system":
    case "skill":
      return estimateText(typeof message.text === "string" ? message.text : "") + estimateText(message.name)
    case "shell":
      return estimateText(message.command) + estimateText(message.output?.output)
    default:
      return 0
  }
}

export function promptTokens(tokens: UsageTokensLike | undefined): number {
  if (!tokens) return 0
  return positive(tokens.input) + positive(tokens.cache?.read) + positive(tokens.cache?.write)
}

/**
 * Mirrors how OpenCode measures a prompt: take the last assistant reply whose provider
 * reported usage for the current model, then estimate the messages appended after it.
 */
export function estimateActiveTokens(messages: ReadonlyArray<MessageLike>, model?: ModelRefLike) {
  let anchor = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.type !== "assistant" || message.error || !message.tokens) continue
    if (model?.providerID && message.model?.providerID && message.model.providerID !== model.providerID) continue
    if (model?.id && message.model?.id && message.model.id !== model.id) continue
    if (promptTokens(message.tokens) <= 0) continue
    anchor = index
    break
  }
  let measured = 0
  if (anchor >= 0) {
    const tokens = messages[anchor]!.tokens!
    measured =
      promptTokens(tokens) +
      positive(tokens.output) +
      positive(tokens.reasoning)
  }
  let estimated = 0
  for (let index = anchor >= 0 ? anchor + 1 : 0; index < messages.length; index++) {
    estimated += estimateMessageTokens(messages[index])
  }
  return {
    used: measured + estimated,
    measured,
    estimated,
    anchored: anchor >= 0,
  }
}

/** Token estimate for a prompt at admission time, matching the shape of the prompt hook event. */
export function estimatePromptInputTokens(prompt: { text?: string; files?: unknown; skills?: unknown } | undefined): number {
  return estimateMessageTokens({
    type: "user",
    text: prompt?.text,
    files: prompt?.files,
    skills: prompt?.skills,
  })
}

export type PrecompactDecision = {
  shouldCompact: boolean
  used: number
  threshold: number
}

export function decidePrecompact(input: {
  activeTokens: number
  pendingPromptTokens?: number
  window: number
  trigger: number
}): PrecompactDecision {
  const threshold = Math.floor(input.window * input.trigger)
  const used = input.activeTokens + (input.pendingPromptTokens ?? 0)
  return {
    shouldCompact: input.window > 0 && input.trigger > 0 && used >= threshold,
    used,
    threshold,
  }
}
