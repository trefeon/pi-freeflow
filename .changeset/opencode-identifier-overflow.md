---
"pi-freeflow": patch
---

OpenCode session and request IDs now match upstream's overflow-safe ordering: when a single millisecond would mint more than 4095 IDs, the encoded millisecond advances instead of the counter spilling into the timestamp bits, keeping IDs unique and chronological.
