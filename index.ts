import { Plugin } from "@opencode/plugin"
import { decidePrecompact, estimateActiveTokens, estimatePromptInputTokens, modelWindow, type MessageLike, type ModelLimitLike, type ModelRefLike } from "./src/estimate"
import { parsePrecompactOptions } from "./src/options"

type SessionInfoLike = {
  id: string
  parentID?: string
  model?: ModelRefLike
}

type ModelInfoLike = {
  providerID?: string
  id?: string
  modelID?: string
  limit?: ModelLimitLike
}

type PromptEventLike = {
  sessionID: string
  messageID: string
  prompt: { text?: string; files?: unknown; skills?: unknown }
}

type EventLike = {
  type?: string
  data?: { sessionID?: string; inboxID?: string }
}

type StepEventLike = {
  sessionID: string
  first: boolean
}

const MODEL_CACHE_MS = 60_000

function errorText(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error)
}

function logLine(payload: Record<string, unknown>) {
  console.error("[precompact] " + JSON.stringify(payload))
}

export default Plugin.define({
  id: "precompact",
  async setup(ctx) {
    const config = parsePrecompactOptions(ctx.options)
    if (config.warning) console.error(`[precompact] ${config.warning}`)

    // Prompts waiting in the inbox are not in session.context yet. Remember their estimated size
    // from the prompt hook and drop each entry once the matching inbox item is delivered/cancelled.
    const pendingPrompts = new Map<string, Map<string, number>>()
    const stopped = { value: false }

    let modelCache: { at: number; models: ModelInfoLike[] } | undefined
    const models = async (): Promise<ModelInfoLike[]> => {
      if (modelCache && Date.now() - modelCache.at < MODEL_CACHE_MS) return modelCache.models
      const result = (await ctx.model.list()) as unknown as ModelInfoLike[] | { data?: ModelInfoLike[] }
      const list = Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data : []
      modelCache = { at: Date.now(), models: list }
      return list
    }

    await ctx.session.hook("prompt", async (event) => {
      try {
        const promptEvent = event as unknown as PromptEventLike
        const tokens = estimatePromptInputTokens(promptEvent.prompt)
        let waiting = pendingPrompts.get(promptEvent.sessionID)
        if (!waiting) {
          waiting = new Map()
          pendingPrompts.set(promptEvent.sessionID, waiting)
        }
        waiting.set(promptEvent.messageID, tokens)
      } catch (error) {
        console.error(`[precompact] prompt track failed: ${errorText(error)}`)
      }
    })

    void (async () => {
      try {
        for await (const raw of ctx.event.subscribe({
          types: ["session.inbox.delivered", "session.inbox.cancelled"],
        })) {
          if (stopped.value) break
          const event = raw as unknown as EventLike
          const sessionID = event.data?.sessionID
          const inboxID = event.data?.inboxID
          if (!sessionID || !inboxID) continue
          const waiting = pendingPrompts.get(sessionID)
          if (!waiting) continue
          waiting.delete(inboxID)
          if (waiting.size === 0) pendingPrompts.delete(sessionID)
        }
      } catch (error) {
        if (!stopped.value) console.error(`[precompact] inbox event pump failed: ${errorText(error)}`)
      }
    })()

    await ctx.session.hook("experimental.step", async (event) => {
      const step = event as unknown as StepEventLike
      if (!step.first) return
      try {
        const session = (await ctx.session.get({ sessionID: step.sessionID })) as unknown as SessionInfoLike | undefined
        if (!session) return
        if (config.skipChildSessions && session.parentID) return
        const messages = (await ctx.session.context({ sessionID: step.sessionID })) as unknown as MessageLike[]
        const activeMessages = Array.isArray(messages) ? messages : []

        // New sessions may not carry an explicit selection yet. The last assistant reply records
        // the model that actually served the conversation, and the default covers a fresh session.
        let ref = session.model
        if (!ref?.providerID || !ref.id) {
          for (let index = activeMessages.length - 1; index >= 0; index--) {
            const candidate = activeMessages[index]
            if (candidate?.type !== "assistant" || candidate.error) continue
            if (candidate.model?.providerID && candidate.model.id) {
              ref = candidate.model
              break
            }
          }
        }
        let modelList: ModelInfoLike[] | undefined
        let info: ModelInfoLike | undefined
        if (ref?.providerID && ref.id) {
          modelList = await models()
          info = modelList.find(
            (model) => model.providerID === ref!.providerID && (model.id === ref!.id || model.modelID === ref!.id),
          )
        }
        if (!info) {
          const fallback = (await ctx.model.default()) as unknown as { data?: ModelInfoLike | null } | ModelInfoLike | null
          const picked = fallback && "data" in fallback ? fallback.data : fallback
          if (picked?.providerID && picked.id) {
            info = picked
            ref = { providerID: picked.providerID, id: picked.id }
          }
        }
        if (!info) return
        const window = modelWindow(info.limit)
        if (!window) return

        const active = estimateActiveTokens(activeMessages, ref)
        const waiting = pendingPrompts.get(step.sessionID)
        const pendingPromptTokens = waiting?.values().next().value ?? 0
        const decision = decidePrecompact({
          activeTokens: active.used,
          pendingPromptTokens,
          window,
          trigger: config.trigger,
        })

        if (config.log) {
          logLine({
            sessionID: step.sessionID,
            action: decision.shouldCompact ? (config.dryRun ? "would-compact" : "compact") : "keep",
            used: decision.used,
            active: active.used,
            pendingPromptTokens,
            measured: active.measured,
            estimated: active.estimated,
            threshold: decision.threshold,
            window,
            trigger: config.triggerLabel,
          })
        }
        if (!decision.shouldCompact || config.dryRun) return

        // Admitted as a steered control: at a turn boundary it takes priority over the pending
        // prompt, runs to completion, and then the same boundary promotes the prompt.
        await ctx.session.compact({ sessionID: step.sessionID, delivery: "steer" })
      } catch (error) {
        console.error(`[precompact] step check failed: ${errorText(error)}`)
      }
    })

    return async () => {
      stopped.value = true
    }
  },
})
