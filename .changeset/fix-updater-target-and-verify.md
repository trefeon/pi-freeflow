---
"pi-freeflow": patch
---

Fixed `/freeflow update` and automatic background updates so they update the directory the host actually loaded instead of always installing to the global package prefix. Updates now handle global installs, host-managed plugin directories, and unpacked release directories, skip linked installs and git repositories safely, and verify the updated version on disk before restarting the proxy daemon or reporting success.
