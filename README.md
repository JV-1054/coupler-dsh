<p align="center">
  <a href="https://github.com/JV-1054/coupler-dsh/stargazers"><img src="https://img.shields.io/github/stars/JV-1054/coupler-dsh?style=social" alt="Stars"></a>
  <a href="https://github.com/JV-1054/coupler-dsh/forks"><img src="https://img.shields.io/github/forks/JV-1054/coupler-dsh?style=social" alt="Forks"></a>
  <a href="https://github.com/JV-1054/coupler-dsh/issues"><img src="https://img.shields.io/github/issues/JV-1054/coupler-dsh?style=flat" alt="Issues"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-5eead4?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/DSH-0.2.2--rc.1-7c3aed?style=flat-square" alt="DSH 0.2.2-rc.1">
  <img src="https://img.shields.io/badge/models-free%20only-f97316?style=flat-square" alt="Free models only">
  <img src="https://img.shields.io/badge/mode-always%20on-5eead4?style=flat-square" alt="Always on">
</p>

# coupler-dsh

**OpenCode Zen's free models inside DSH GO, using the app's own model picker.**

The free models appear in the picker next to every other model, with their own
thinking-level control, streaming replies, and thinking kept out of the answer.
There is no second chat window and no toggle: install the plugin and the route
is on.

```
$  model picker  →  Coupler · Zen free  →  deepseek-v4.1-flash-free  ·  free
                                                    thinking  low │ high │ max
```

## Why a sidecar

Direct HTTPS to `opencode.ai` is refused from this device, and the refusal is not
about the network:

- The same request returns `429 FreeUsageLimitError` from `curl`, Node `fetch`,
  and Bun `fetch`, all in the same second.
- The real `opencode` client succeeds on the same egress IP in that same second.
- Changing the egress IP changes nothing: five separate WARP registrations all
  left through `104.28.202.200` and all were refused.

So the gate is client identity. The only sanctioned carrier is the genuine
client's own server, and that is what this plugin runs.

## How it works

```
DSH chat ──▶ lib/adapter.js ──▶ HTTP + SSE ──▶ lib/serve.js ──▶ opencode serve
                (DSH chunk vocabulary)          (child process)      (Zen call)
```

| File | Responsibility |
|---|---|
| `lib/index.js` | Native surface: status strip, panel, Restart button; registers the route |
| `lib/serve.js` | Installs and supervises the pinned client, exposes its HTTP API and catalog |
| `lib/adapter.js` | Translates one DSH model call into a client session and its SSE back into DSH chunks |

The model list and each model's thinking levels are read live from
`GET /config/providers`, filtered to entries priced at zero, so the picker tracks
Zen's catalog instead of a hardcoded list.

## Behaviour worth knowing

- **Chat only.** Answers are produced inside the client's own agent, so DSH
  tools (file edit, bash, search) do not reach these models.
- **Restart is local.** It rebuilds the client and drops its session cache. It
  cannot refill a server-side daily quota; Zen frees that at 00:00 UTC and the
  panel shows the countdown.
- **Mutating tools stay off.** `bash`, `edit`, `write`, and `patch` are disabled
  for these sessions. Disabling *nearly every* tool stalls the session silently,
  so the read-only set stays available and the system line discourages its use.

## Install

```sh
dsh plugin --profile web add github:JV-1054/coupler-dsh
```

The client (~200 MB) installs on first use into `vendor/`, which is ignored by
git. Set `COUPLER_OPENCODE_BIN` to reuse an existing binary instead.

## Development

```sh
npm run lint    # eslint
npm run check   # dsh-go plugin checker, loads the host half
```

## License

MIT
