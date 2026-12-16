# Commands & Troubleshooting

## Interactive CLI Commands

All commands are available inside the OMP or Pi TUI via `/freeflow`:

| Command | Action |
| :--- | :--- |
| `/freeflow status` | View installed plugin version, active relay URL, pool status (ON/OFF), candidates, Cline login summary (logins saved, most recently used login and model), active Zen transport mode (shown automatically when Bun transport is active or `PI_FREEFLOW_ZEN_TRANSPORT` is set), and any per-model quota cooldowns (e.g. `Quota cooldowns: relay-a[de] 42s`) |
| `/freeflow version` | Show the installed version and the newest release tag from the last successful check (offline, alias: `/freeflow ver`) |
| `/freeflow hide` | Hide the status-bar widget (also `widget hide`). Persisted in the relay state file, so it survives new sessions, daemon restarts and relay-pool imports until `/freeflow show` |
| `/freeflow show` | Show the status-bar widget again (also `widget show`) |
| `/freeflow list` | List all relays with health badges (✓ / ⚠️ cooling) |
| `/freeflow use <url&vert;index&vert;label>` | Switch active relay |
| `/freeflow url <url>` | Set the active relay URL directly |
| `/freeflow add <url> [label]` | Add a new relay to the pool |
| `/freeflow label <index&vert;url> <name>` | Assign a friendly label to a relay |
| `/freeflow rename <index&vert;url> <name>` | Alias of `label` — assign a friendly label to a relay |
| `/freeflow remove <index&vert;url&vert;label>` | Remove a relay from the pool |
| `/freeflow export [path] [--include-secrets]` | Save the relay pool to a JSON file (relay passwords are stripped unless you ask for them) |
| `/freeflow import <path> [--merge&vert;--replace] [--dry-run]` | Load a relay pool from a file — merged into the pool by default, or `--replace` to swap it out |
| `/freeflow test [target&vert;opencode&vert;pool] [--chat] [--egress]` | Probe a relay (or the whole pool with `pool`, detecting shared egress identities via `--egress`) |
| `/freeflow on &vert; off &vert; auto &vert; sticky &vert; spread` | Relay mode (auto/sticky = sticky primary until 429/error, spread = rotate across healthy relays) |
| `/freeflow deploy <platform>` | Guided relay deploy (cloudflare, deno, vercel — Cloudflare is the recommended edge relay, Vercel the last resort; for OpenCode Zen traffic a self-hosted pool is recommended, see [Relays](/pages/relays)) |
| `/freeflow install-startup` | Install the login-startup hook so the daemon comes up with your session |
| `/freeflow uninstall-startup` | Remove the login-startup hook |
| `/freeflow logs [lines]` | Inspect recent proxy logs |
| `/freeflow log [lines]` | Alias of `logs` |
| `/freeflow trace [req-id]` | Tail logs filtered by request correlation ID |
| `/freeflow refresh` | Refresh Zen and Kilo independently; reports partial failure when one source must retain cached/static data |
| `/freeflow reload` | Alias of `refresh` (`models` is accepted too) |
| `/freeflow update` | Check GitHub for a newer release, download its tarball, install it with the host's package manager, and restart the daemon on success |
| `/freeflow autoupdate [on &vert; off]` | Toggle or view the automatic background release check, which installs a newer release without asking (`/freeflow update auto on &vert; off` also works) |
| `/freeflow kill` | Shut the proxy daemon down; the next freeflow request restarts it (aliases `stop`, `shutdown`) |
| `/freeflow restart` | Stop and restart the proxy daemon immediately |
| `/freeflow debug on &vert; off` | Toggle full HTTP lifecycle debug logging |
| `/freeflow cline` | Manage Cline free-tier accounts, pool, and rotation (`login`, `accounts`, `logout`, `signout`, `switch`) |
| `/freeflow cline login` | Sign in through the browser, save to the per-user pool |
| `/freeflow cline accounts` | List saved Cline logins with per-login usage (requests served, last model used) |
| `/freeflow cline logout` | Remove a saved Cline login |
| `/freeflow cline signout` | Show the link to sign out of Cline in your browser, so the next login can use a different account |

## Logging

Logs are written to `~/.pi/agent/pi-freeflow.log` with auto-rotation at 10MB (10 files). Each entry includes a request correlation ID for end-to-end tracing. Full debug logging is on by default so error reports can include complete request lifecycles (toggle with `/freeflow debug off`).

A second, separate file records tool-call turns: `~/.pi/agent/toolcall-audit.jsonl`, rotated at 5 MiB. It holds one line per finished turn that declared tools, one per upstream attempt abandoned in favour of another, and one per conversation the host retried — tool names, argument sizes, finish reasons and classified failures, never message text or argument values. Field-by-field detail and jq recipes are in [Architecture](/pages/architecture#tool-call-audit-log).

## Troubleshooting

| Problem | Root Cause | Solution |
| :--- | :--- | :--- |
| **Port conflict on 28180** | Another app bound to the port | Set `PI_FREEFLOW_PORT=29000` or terminate the conflicting process |
| **Subagents fail to connect** | Local proxy daemon terminated prematurely | Restart OMP session — subagents re-probe and reuse the daemon |
| **Vercel relay 504 timeout** | Prompt evaluation exceeded 25s limit | Rolls to the next relay first; the direct upstream is only tried once the pool is exhausted |
| **Model list not updating** | 24-hour disk cache TTL active | Run `/freeflow refresh` or delete the cache file |
| **Relay 404 / broken URL** | Old or deleted edge deployment | Run `/freeflow remove <url>` to clean up |
| **OpenCode 429 FreeUsageLimitError** | Daily OpenCode quota exhausted | Wait for UTC reset or route through an egress relay |
| **Tool call renders as raw JSON** | Free model returned arguments that do not match the tool's declared shape | Automatic — the proxy repairs unambiguous packets against the tool schema. If it persists, the model invented an ambiguous shape; report it with the model name |
| **`/freeflow update` says it cannot reach GitHub** | No network path to the release page | Nothing breaks: the installed version keeps running, the cached newest tag stays as it was, and the next check retries. Install from a downloaded tarball if the host is offline for good |
| **Update installed but the session runs old code** | The proxy daemon was started by an older install | `/freeflow restart`. A new session also replaces a daemon whose reported version differs from the installed package |
| **Install or update asks for an npm account** | Something is trying to resolve the package from a registry instead of the release asset | Install the downloaded `pi-freeflow.tgz` / `./package` path. Neither install nor update needs a registry session, and npm 12 refuses remote specifiers anyway |
