---
"pi-freeflow": patch
---

Chat Completions streams with schema-repaired tools no longer drop buffered tool-call arguments when the terminal chunk carries a null or missing delta, when a tool call and its finish reason arrive in the same chunk, or when the stream ends on a usage-only or [DONE] frame.
