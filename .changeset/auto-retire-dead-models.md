---
"pi-freeflow": minor
---

The free-model catalog now maintains itself. A model that upstream retires is dropped from the picker and `/v1/models` the moment it answers a model-level death verdict (410 deprecated, 401 not supported, 404 model not found, or 400 "Model is unavailable"), and the retirement survives restarts. A retired model that appears again in a live listing is revived automatically on the next refresh. Availability faults (402/403/408/429/5xx, timeouts, "Endpoint is unavailable") never retire anything.
