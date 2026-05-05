# LocalGauntlet Workbench

Local-first AI routing dashboard and proxy for:

- OpenRouter key pools
- NVIDIA NIM
- Ollama or Ollama-compatible endpoints
- Custom OpenAI-compatible providers

## What it does

- Stores provider credentials in a local encrypted vault
- Rotates OpenRouter keys with daily caps and cooldowns
- Scores models by quality, speed, reliability, budget pressure, and per-model priority
- Exposes both OpenAI-style and Ollama-style endpoints on localhost
- Shows a dashboard for routing policy, health, probes, and request history

## Run it

```powershell
node server.js
```

Then open:

```text
http://127.0.0.1:8787
```

Optional `.env` settings:

```text
WORKBENCH_PORT=8787
WORKBENCH_BIND=127.0.0.1
WORKBENCH_TITLE=LocalGauntlet Workbench
OPENROUTER_REFERER=http://127.0.0.1:8787
OPENROUTER_KEY_1=...
OPENROUTER_KEY_2=...
NVIDIA_NIM_KEY=...
```

## Gateway endpoints

- OpenAI-compatible: `http://127.0.0.1:8787/v1`
- Ollama-compatible: `http://127.0.0.1:8787`
- Anthropic-compatible for Claude Code: `http://127.0.0.1:8787`

Route aliases are exposed as models too:

- `route:auto`
- `route:fastest`
- `route:quality`
- `route:saver`
- `route:manual`

The default NVIDIA catalog prioritizes `z-ai/glm-5.1` while it is healthy. Quota, rate-limit, or exceeded-credit responses put that provider route on a short cooldown so the gateway can fall back to other candidates.

## Claude Code

Start the gateway:

```powershell
node server.js
```

In another shell, point Claude Code at the local Anthropic-compatible facade:

```powershell
$env:ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
$env:ANTHROPIC_API_KEY="localgauntlet"
$env:CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS="1"
$env:DISABLE_TELEMETRY="1"
claude --bare -p --model sonnet --tools "" "Reply with exactly: gateway-ok"
```

For a no-credit protocol smoke test, launch the gateway with:

```powershell
$env:WORKBENCH_MOCK_UPSTREAM="1"
$env:WORKBENCH_MOCK_RESPONSE="gateway-ok"
node server.js
```

## Notes

- The vault is encrypted at rest, but it is unlocked in memory for the current server session.
- If `OPENROUTER_KEY_*`, `NVIDIA_NIM_KEY`, `OLLAMA_API_KEY`, or `CUSTOM_OPENAI_API_KEY` exist in `.env`, the gateway can use them immediately at runtime without copying them into the vault.
- The gateway binds to localhost by default, so it is not exposed to your network unless you change the bind address.
- Streaming is supported for the proxy endpoints, including basic OpenAI/Ollama format translation.
