import { Provider } from "@/provider/provider"
import { Log } from "@/util/log"
import { MessageV2 } from "./message-v2"
import type { NamedError } from "@opencode-ai/util/error"

export namespace SessionFallback {
  const log = Log.create({ service: "session.fallback" })

  export interface CombinedModelConfig {
    models: string[]
    strategy: "on_error" | "on_rate_limit" | "on_overload"
    max_attempts: number
  }

  export function isCombinedModel(model: Provider.Model): boolean {
    return model.providerID === "combined" && !!model.options?.combined
  }

  export function getCombinedConfig(model: Provider.Model): CombinedModelConfig | undefined {
    if (!isCombinedModel(model)) return undefined
    return model.options.combined as CombinedModelConfig
  }

  export function classifyError(
    error: ReturnType<NamedError["toObject"]>,
  ): "rate_limit" | "overload" | "error" | undefined {
    if (MessageV2.APIError.isInstance(error)) {
      if (!error.data.isRetryable) return undefined

      const message = error.data.message.toLowerCase()

      if (
        message.includes("rate") ||
        message.includes("too many requests") ||
        message.includes("quota") ||
        message.includes("limit exceeded") ||
        error.data.statusCode === 429
      ) {
        return "rate_limit"
      }

      if (message.includes("overload") || message.includes("capacity") || message.includes("busy")) {
        return "overload"
      }

      return "error"
    }

    if (typeof error.data?.message === "string") {
      try {
        const json = JSON.parse(error.data.message)
        if (json.type === "error" && json.error?.type === "too_many_requests") return "rate_limit"
        if (json.type === "error" && json.error?.code?.includes("rate_limit")) return "rate_limit"
        if (json.code?.includes("exhausted") || json.code?.includes("unavailable")) return "overload"
        if (json.error?.message?.includes("no_kv_space") || json.error?.type === "server_error") return "overload"
        if (json.error) return "error"
      } catch {
        // Not JSON
      }
    }

    return undefined
  }

  export interface FallbackState {
    originalModel: Provider.Model
    currentModel: Provider.Model
    fallbackIndex: number
    attemptsOnCurrentModel: number
    usedFallback: boolean
    config: CombinedModelConfig | undefined
  }

  export async function createState(model: Provider.Model): Promise<FallbackState> {
    const config = getCombinedConfig(model)

    let currentModel = model
    let fallbackIndex = -1

    if (config) {
      const firstModelSpec = config.models[0]
      if (firstModelSpec) {
        const { providerID, modelID } = Provider.parseModel(firstModelSpec)
        try {
          currentModel = await Provider.getModel(providerID, modelID)
          fallbackIndex = 0
          log.info("combined model resolved to first provider", {
            combinedModel: model.id,
            actualModel: firstModelSpec,
          })
        } catch (e) {
          log.error("failed to resolve first model in combined", {
            combinedModel: model.id,
            firstModel: firstModelSpec,
            error: e,
          })
        }
      }
    }

    return {
      originalModel: model,
      currentModel,
      fallbackIndex,
      attemptsOnCurrentModel: 0,
      usedFallback: false,
      config,
    }
  }

  export async function handleFailure(
    state: FallbackState,
    error: ReturnType<NamedError["toObject"]>,
  ): Promise<{ model: Provider.Model; state: FallbackState } | undefined> {
    const config = state.config
    if (!config) return undefined

    const reason = classifyError(error)
    if (!reason) return undefined

    if (config.strategy === "on_rate_limit" && reason !== "rate_limit") return undefined
    if (config.strategy === "on_overload" && reason !== "rate_limit" && reason !== "overload") return undefined

    state.attemptsOnCurrentModel++

    if (state.attemptsOnCurrentModel < config.max_attempts) {
      return undefined
    }

    const nextIndex = state.fallbackIndex + 1

    if (nextIndex >= config.models.length) {
      log.info("all fallback models exhausted", {
        originalModel: state.originalModel.providerID + "/" + state.originalModel.id,
        fallbacksAttempted: config.models.length,
      })
      return undefined
    }

    const modelSpec = config.models[nextIndex]
    const { providerID, modelID } = Provider.parseModel(modelSpec)

    try {
      const nextModel = await Provider.getModel(providerID, modelID)
      log.info("switching to fallback model", {
        from: state.currentModel.providerID + "/" + state.currentModel.id,
        to: modelSpec,
        fallbackIndex: nextIndex,
      })

      return {
        model: nextModel,
        state: {
          ...state,
          currentModel: nextModel,
          fallbackIndex: nextIndex,
          attemptsOnCurrentModel: 0,
          usedFallback: true,
        },
      }
    } catch (e) {
      log.error("failed to get fallback model", { model: modelSpec, error: e })
      state.fallbackIndex = nextIndex
      state.attemptsOnCurrentModel = config.max_attempts
      return handleFailure(state, error)
    }
  }
}
