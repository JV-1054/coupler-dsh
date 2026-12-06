// Coupler — DSH GO native panel + Zen free-model route.
//
// Installed, it is always on: the llm route registers as soon as the engine
// mounts it, and the panel/strip read that route's live state.

import { createAdapter, PROVIDER } from './adapter.js'
import * as serve from './serve.js'

export const name = 'local-coupler'

/** Zen frees the daily quota at this hour, UTC. */
const RESET_HOUR_UTC = 0

/** How long a recorded quota refusal keeps colouring the panel. */
const LIMIT_MEMORY_MS = 24 * 3_600_000

/** Refresh cadences; the strip is cheap, the panel does I/O. */
const STRIP_INTERVAL_MS = 20_000
const PANEL_INTERVAL_MS = 15_000

const isChinese = (locale) => !String(locale ?? '').startsWith('en')

function nextReset() {
  const now = new Date()
  const hour = now.getUTCHours()
  const dayOffset = hour >= RESET_HOUR_UTC ? 1 : 0
  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + dayOffset,
    RESET_HOUR_UTC,
    0,
    0,
  ))
}

function humanize(target) {
  const remaining = target.getTime() - Date.now()
  if (remaining <= 0) return 'now'
  const hours = Math.floor(remaining / 3_600_000)
  const minutes = Math.floor((remaining % 3_600_000) / 60_000)
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}

function stateLine(state, locale) {
  const zh = isChinese(locale)
  if (state.error !== undefined) return zh ? 'Coupler · 客户端异常' : 'Coupler · client error'
  if (state.running) return zh ? `Coupler · 已连接 ${state.port}` : `Coupler · live ${state.port}`
  if (state.installed) return zh ? 'Coupler · 未启动' : 'Coupler · stopped'
  return zh ? 'Coupler · 待安装' : 'Coupler · not installed'
}

function quotaRecentlyHit() {
  const at = serve.lastLimitAt()
  return at !== undefined && Date.now() - at < LIMIT_MEMORY_MS
}

export function apply(ctx) {
  const log = (line) => {
    try {
      ctx.logger?.info?.(line)
    } catch {}
  }

  // One restart path for both the plus-panel button and the panel action.
  const restartClient = async () => {
    await serve.restart(log)
    return serve.catalog().catch(() => [])
  }

  ctx.inject(['llm'], (ctx) => {
    ctx.llm.registerAdapter([PROVIDER], createAdapter(log))
  })

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('coupler-status', (scope, emit, caps) => {
      const tick = () => emit({ text: stateLine(serve.status(), caps.locale), icon: 'link' })
      tick()
      const timer = setInterval(tick, STRIP_INTERVAL_MS)
      return () => clearInterval(timer)
    })

    ctx.dshGo.on('coupler-restart', async (scope, event) => ({
      pending: { label: isChinese(event?.locale) ? '正在重启' : 'Restarting', timeoutMs: 55_000 },
      result: async () => {
        const catalog = await restartClient()
        return {
          toast: isChinese(event?.locale)
            ? `客户端已重启 · ${catalog.length} 个免费模型`
            : `Client restarted · ${catalog.length} free models`,
        }
      },
    }))

    ctx.dshGo.panel('coupler', {
      view: (scope, caps) => {
        const en = !isChinese(caps?.locale)
        return {
          v: 2,
          type: 'stack',
          children: [
            {
              type: 'stack',
              children: [
                { type: 'text', text: 'Coupler', style: { size: 'title', weight: 'bold' } },
                {
                  type: 'text',
                  tone: 'muted',
                  text: en ? 'Zen free models, carried by the local client' : 'Zen 免费模型，经本机客户端转发',
                },
              ],
            },
            { type: 'callout', tone: { $: 'data.tone' }, text: { $: 'data.headline' } },
            {
              type: 'keyValue',
              items: [
                [en ? 'Client' : '客户端', { $: 'data.client' }],
                [en ? 'Free models' : '免费模型', { $: 'data.models' }],
                [en ? 'Local port' : '本地端口', { $: 'data.port' }],
                [en ? 'Next quota reset' : '额度重置', { $: 'data.reset' }],
              ],
            },
            {
              type: 'actions',
              items: [
                { label: en ? 'Restart client' : '重启客户端', action: 'restart', icon: 'refresh' },
                { label: en ? 'Refresh' : '刷新', action: 'refresh', icon: 'retry' },
              ],
            },
            {
              type: 'text',
              tone: 'muted',
              text: en
                ? 'Restart rebuilds the local client and its session cache. It cannot refill a server-side daily quota — that frees itself at reset.'
                : '重启会重建本机客户端和会话缓存。服务器端的每日额度无法用按钮补回，只能等它自己重置。',
            },
          ],
        }
      },
      data: (scope, emit) => {
        const push = async () => {
          const state = serve.status()
          const catalog = await serve.catalog().catch(() => [])
          const limited = quotaRecentlyHit()
          const headline = state.error !== undefined
            ? state.error
            : state.running
              ? (limited
                  ? 'Client is live. The last turn hit the free quota.'
                  : 'Client is live and carrying Zen free models.')
              : state.installed
                ? 'Client is installed but stopped. It starts with the next message.'
                : 'Client is not installed yet. It installs on the first message or on Restart.'
          emit({
            tone: state.running ? (limited ? 'warn' : 'good') : 'info',
            headline,
            client: state.running ? `live · pid ${state.pid}` : state.installed ? 'stopped' : 'not installed',
            models: String(catalog.length),
            port: state.port === undefined ? '—' : String(state.port),
            reset: `${humanize(nextReset())} · ${String(RESET_HOUR_UTC).padStart(2, '0')}:00 UTC`,
          })
        }
        void push()
        const timer = setInterval(() => void push(), PANEL_INTERVAL_MS)
        return () => clearInterval(timer)
      },
      actions: {
        restart: async () => ({
          pending: { label: '正在重启', timeoutMs: 55_000 },
          result: async () => {
            await restartClient()
            return { refresh: true, toast: '客户端已重启' }
          },
        }),
        refresh: async () => ({ refresh: true, toast: '已刷新' }),
      },
    })
  })
}
