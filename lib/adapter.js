// Coupler — DSH llm adapter backed by the local opencode client.
//
// Every DSH model call becomes: create a throwaway session on the local client,
// send the rendered transcript, and translate the client's SSE deltas into DSH
// stream chunks. The client holds the identity the gateway accepts; this module
// never talks to opencode.ai directly.

import * as serve from './serve.js'

export const PROVIDER = 'coupler'

const TRANSCRIPT_LIMIT = 400_000
const TURN_DEADLINE_MS = 600_000

/** Zen's thinking levels, ordered the way a picker should read them. */
const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const EFFORT_LABELS = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

/** Preferred defaults, cheapest useful first, so no model starts at its ceiling. */
const EFFORT_DEFAULTS = ['medium', 'high', 'low', 'minimal']

/** Role prefix used to address each turn when the history is flattened. */
const ROLE_PREFIX = {
  system: 'SYSTEM',
  developer: 'NOTE',
  assistant: 'ASSISTANT',
  user: 'USER',
}

const INSTRUCTIONS = [
  'You are answering inside another application that shows your reply verbatim.',
  'Reply with the assistant turn only. Do not use tools, do not run commands,',
  'and do not describe what you are about to do.',
].join(' ')

function rankEfforts(levels) {
  const known = levels.filter((level) => EFFORT_LEVELS.includes(level))
  const unknown = levels.filter((level) => !EFFORT_LEVELS.includes(level))
  known.sort((left, right) => EFFORT_LEVELS.indexOf(left) - EFFORT_LEVELS.indexOf(right))
  return [...known, ...unknown]
}

function defaultEffortFor(levels) {
  const preferred = EFFORT_DEFAULTS.find((level) => levels.includes(level))
  return preferred ?? levels.find((level) => level !== 'none') ?? levels[0]
}

/** Render one history part as prompt text, or nothing when it carries no words. */
function renderPart(part) {
  switch (part?.type) {
    case 'text':
      return typeof part.text === 'string' ? part.text : ''
    case 'tool-call':
      return `[earlier tool call ${part.name ?? ''}(${part.arguments ?? ''})]`
    case 'tool-result':
      return `[earlier tool result ${String(part.content ?? part.text ?? '').slice(0, 2000)}]`
    case 'image':
      return '[image omitted]'
    default:
      return ''
  }
}

/** Flatten DSH history into one transcript the client can read as a single turn. */
function renderTranscript(messages) {
  const turns = []
  for (const message of messages) {
    const body = Array.isArray(message?.content) ? message.content : []
    const pieces = body.map(renderPart).filter((piece) => piece.trim() !== '')
    if (pieces.length === 0) continue
    turns.push(`${ROLE_PREFIX[message?.role] ?? ROLE_PREFIX.user}: ${pieces.join('\n')}`)
  }
  const rendered = turns.join('\n\n')
  return rendered.length > TRANSCRIPT_LIMIT ? rendered.slice(-TRANSCRIPT_LIMIT) : rendered
}

/** Read one SSE response, yielding decoded event objects. */
async function* events(response, signal) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      if (signal?.aborted === true) throw new Error('cancelled')
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      for (let boundary = buffer.indexOf('\n\n'); boundary !== -1; boundary = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '' || payload === '[DONE]') continue
          try {
            yield JSON.parse(payload)
          } catch {}
        }
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {}
  }
}

function failureMessage(error) {
  const type = error?.type ?? ''
  const message = typeof error?.message === 'string' ? error.message : ''
  if (type === 'provider.free-limit' || /free usage limit/i.test(message)) {
    return 'Zen free models are out of quota for now. The panel shows when the quota resets.'
  }
  if (type === 'provider.rate-limit') return 'Zen is rate limiting this device. Wait a moment and send again.'
  if (type === 'provider.auth') return 'The local client lost its Zen session. Open the panel and tap Restart.'
  return message !== '' ? message : `Zen call failed (${type || 'unknown'})`
}

function isQuotaFailure(error) {
  return error?.type === 'provider.free-limit' || /free usage limit/i.test(failureMessage(error))
}

export function createAdapter(log) {
  const note = (line) => {
    try {
      log?.(line)
    } catch {}
  }

  // Model metadata must be real, so these two start the client rather than
  // serving a possibly empty cache.
  const catalogOrEmpty = () => serve.ensureCatalog((line) => note(`coupler: ${line}`)).catch(() => [])

  return {
    providerInfo(provider) {
      return { id: provider, name: 'Coupler · Zen free' }
    },

    providerRetryPolicy() {
      return { maxAttempts: 1 }
    },

    // Copies of the LlmAdapter base defaults: the class itself is not resolvable
    // from a plugin directory, and the runtime calls these directly.
    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },

    async listModels(provider) {
      const catalog = await catalogOrEmpty()
      return catalog.map((model) => ({
        provider,
        id: model.id,
        name: model.name,
        badge: { text: 'free', tone: 'good' },
      }))
    },

    async resolveModel(provider, model) {
      const catalog = await catalogOrEmpty()
      const known = catalog.find((entry) => entry.id === model)
      const levels = rankEfforts(known?.efforts ?? [])
      return {
        provider,
        id: model,
        name: known?.name ?? model,
        ...(known?.context === undefined ? {} : { context: { contextWindow: known.context } }),
        ...(known?.output === undefined ? {} : { defaultMaxTokens: Math.min(known.output, 8192) }),
        // Advertising the effort list is what makes the thinking-level picker
        // appear for this model; no list means no picker.
        ...(levels.length === 0
          ? {}
          : {
              reasoning: {
                efforts: levels.map((level) => ({ id: level, name: EFFORT_LABELS[level] ?? level })),
                defaultEffort: defaultEffortFor(levels),
              },
            }),
      }
    },

    async prepareCall(provider, model, signal) {
      return {
        model: await this.resolveModel(provider, model, signal),
        stream: (options) => this.stream(options),
      }
    },

    async *stream(options) {
      const { signal } = options
      const transcript = renderTranscript(options.messages ?? [])
      if (transcript.trim() === '') throw new Error('Nothing to send to Zen yet')

      await serve.start((line) => note(`coupler: ${line}`))
      const session = await serve.api('/session', { method: 'POST', body: JSON.stringify({ title: 'coupler' }) })
      const sessionID = session?.id
      if (typeof sessionID !== 'string' || sessionID === '') throw new Error('the local client refused to open a session')

      const root = serve.baseURL()
      if (root === undefined) throw new Error('the local client is not running')
      // The event stream must stay unbuffered, so it bypasses serve.api (which reads to text).
      const stream = await fetch(`${root}/event`, {
        headers: { accept: 'text/event-stream' },
        signal: AbortSignal.timeout(TURN_DEADLINE_MS),
      })
      if (!stream.ok || stream.body === null) throw new Error('the local client refused the event stream')

      const prompt = serve
        .api(`/session/${sessionID}/prompt_async`, {
          method: 'POST',
          body: JSON.stringify({
            system: INSTRUCTIONS,
            model: { providerID: 'opencode', modelID: options.model },
            // The client calls its thinking levels "variants"; the chosen effort
            // rides along as the variant name.
            ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
              ? { variant: options.reasoningEffort }
              : {}),
            // Only the mutating tools are switched off. Disabling nearly every tool
            // stalls the session without an error, so the read-only set stays on and
            // the system line keeps the model from reaching for it.
            tools: { bash: false, edit: false, write: false, patch: false },
            parts: [{ type: 'text', text: transcript }],
          }),
        })
        .catch((error) => {
          throw new Error(`the local client rejected the prompt: ${error.message}`)
        })

      const blocks = new Map()
      const partKinds = new Map()
      let assistantID
      let failure
      let usage

      const blockFor = (kind) => {
        for (const block of blocks.values()) {
          if (block.kind === kind) return block
        }
        const block = { kind, index: blocks.size, text: '' }
        blocks.set(block.index, block)
        return block
      }

      const delta = function* (kind, text) {
        if (text === '') return
        const fresh = ![...blocks.values()].some((block) => block.kind === kind)
        const block = blockFor(kind)
        block.text += text
        if (fresh) yield { type: 'block-start', index: block.index, blockType: kind }
        yield { type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: block.index, text }
      }

      try {
        for await (const event of events(stream, signal)) {
          const properties = event?.properties ?? {}
          if (properties.sessionID !== undefined && properties.sessionID !== sessionID) continue

          if (event.type === 'message.updated') {
            const info = properties.info ?? {}
            if (info.role === 'assistant' && typeof info.id === 'string') {
              assistantID = info.id
              if (info.error !== undefined) failure = info.error
              if (info.tokens !== undefined) usage = info.tokens
            }
            continue
          }

          if (event.type === 'message.part.updated') {
            // The delta's `field` names a property of the part, not the part's kind,
            // so the kind has to come from the part itself.
            const part = properties.part ?? {}
            if (typeof part.id === 'string') partKinds.set(part.id, part.type === 'reasoning' ? 'reasoning' : 'text')
            continue
          }

          if (event.type === 'message.part.delta') {
            if (assistantID !== undefined && properties.messageID !== assistantID) continue
            if (properties.field !== 'text') continue
            const kind = partKinds.get(properties.partID) ?? 'text'
            yield* delta(kind, typeof properties.delta === 'string' ? properties.delta : '')
            continue
          }

          if (event.type === 'session.error') {
            failure = properties.error ?? properties
            break
          }

          if (event.type === 'session.idle') break
        }
      } finally {
        try {
          await prompt
        } catch {}
      }

      if (failure !== undefined) {
        if (isQuotaFailure(failure)) serve.markLimit()
        throw new Error(failureMessage(failure))
      }

      if (blocks.size === 0) {
        throw new Error('Zen returned an empty reply. Open the Coupler panel to check the client and quota.')
      }

      for (const block of [...blocks.values()].sort((left, right) => left.index - right.index)) {
        yield { type: 'block-end', index: block.index, block: { type: block.kind, text: block.text } }
      }

      if (usage !== undefined) {
        const inputTokens = Number(usage.input ?? 0) || 0
        const outputTokens = Number(usage.output ?? 0) || 0
        const cacheReadTokens = Number(usage.cache?.read ?? 0) || 0
        yield {
          type: 'usage',
          usage: {
            inputTokens,
            outputTokens,
            ...(cacheReadTokens === 0 ? {} : { cacheReadTokens }),
            totalTokens: inputTokens + outputTokens + cacheReadTokens,
            reported: {},
          },
        }
      }

      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}
