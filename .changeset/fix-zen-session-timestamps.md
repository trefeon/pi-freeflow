---
"pi-freeflow": patch
---

Fixed OpenCode Zen free-tier requests being rejected with HTTP 429 when the host supplies a conversation key. Conversation session IDs now carry a valid current timestamp while remaining stable across turns and rotating cleanly if a session is rejected.
