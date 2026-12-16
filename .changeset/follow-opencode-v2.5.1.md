---
"pi-freeflow": minor
---

Align OpenCode Zen wire identity, routing, and transport with the latest OpenCode v2.5.1 CLI, and sync the bundled free-model catalog to 29 live models:

- Send the v2.5.1 CLI client identifier and session headers, route OpenCode Zen Responses models through the `/inference/openai/v1/responses` endpoint, and update the environment block format to match the latest binary.
- Automatically use Bun's native TLS transport for OpenCode Zen whenever Bun 1.1+ is available (in-process under Bun, or via the Bun sidecar from Node), with `PI_FREEFLOW_ZEN_TRANSPORT=node` to opt out.
- Add newly live free models across OpenCode Zen (`flint-v1.1-free`, `subq-savant-1.4-free`, `muse-ember-1.1-free`) and KiloCode Gateway (`upstage/solar-mini-4-5-free`, `z-ai/glm-5.3:free`, `recursive/flint-v1.1:free`).
- Retire deprecated and unavailable free models (`seaglass-alpha-free`, `dots-studio/dots-3-note-preview:free`, `cohere/north-mini-code:free`, `liquid/lfm-3-1.7b:free`, `baidu/ernie-5.5-flash-preview:free`, `particle-ai/particle-1:free`) and filter out non-chat tool-only router models (`scaledown/toolcall-fast:free`, `scaledown/toolcall:free`).
- Fix the scheduled OpenCode Zen health check to run over Bun's TLS transport and update the upstream docs watcher to track the moved console models page.
