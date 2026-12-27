---
"pi-freeflow": patch
---

Fixed OpenCode Zen free-tier requests returning HTTP 429 `FreeUsageLimitError` for hosts that leave the working directory out of their system prompt. The injected environment block now carries the `PI_FREEFLOW_OPENCODE_CWD` override when set, otherwise the proxy's working directory, instead of the `(current project)` placeholder that some Zen CLI gates reject.
