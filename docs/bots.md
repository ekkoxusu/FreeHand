# Bots

A bot is a Freehand agent with its own identity, instructions, memory, skills, tools, MCP whitelist and
schedules. Bots live as files under `$FREEHAND_HOME/bots/<id>/`; there is no database. The `default` bot is
created on first use, and sessions that predate bots (or omit `bot`) belong to `default`.

## Data directory

```
$FREEHAND_HOME/
  bots/<id>/
    bot.json            # name, description, optional model/provider/workspace, mcp_servers?, enabled (default true)
    avatar.<ext>        # optional avatar image (png, jpg/jpeg, webp or gif, at most 2 MB)
    SOUL.md             # bot instructions, appended to $FREEHAND_HOME/AGENTS.md in <user_instructions>
    MEMORY.md           # long-term memory, included in <memory>
    memory/*.md         # topic notes, listed by filename in <memory>
    skills/<name>/SKILL.md
    commands/<name>.md  # referenced by a schedule's "command"
    schedules/<name>.json
    schedules/runs.jsonl
    tools/              # executable scripts; prepended to PATH in the bot's sessions
    workspace/          # default working directory (created automatically)
  messages/<thread_id>.json
  messages/audit.jsonl  # rejected sends (hop/rate/queue), timeouts
```

Bot ids are lowercase slugs: `[a-z0-9][a-z0-9-]{0,31}`. `bot.json` fields:

- `name`, `description`, `enabled` (default `true`).
- `model`, `provider`: optional overrides for sessions created by this bot; otherwise the global settings apply.
- `workspace`: optional absolute path (or `~` path) to an existing directory; otherwise `bots/<id>/workspace`.
- `mcp_servers`: optional list of global MCP server names visible to the bot. Undeclared means none; the built-in
  `bots` server is always visible and cannot be removed.

Creating a bot initialises `bot.json`, `SOUL.md` (identity, memory rules, bots MCP/A2A/schedule hints), an empty
`MEMORY.md`, and the `memory/`, `skills/`, `commands/`, `schedules/`, `tools/`, `workspace/` folders. On first
initialisation, the names in the global `config.json` `mcp_servers` are copied into `bots/default/bot.json`
(`mcp_servers`); the global setting is left untouched.

## Avatar

A bot's avatar is `$FREEHAND_HOME/bots/<id>/avatar.<ext>`, where `<ext>` is `png`, `jpg`/`jpeg`, `webp` or `gif`.
It is not stored in `bot.json`, and there is no avatar when no such file exists. Files placed directly in the bot
folder are picked up as-is; when several formats exist, the newest file whose magic bytes match its extension wins.
Uploads are checked by magic bytes (not filename), must be at most 2 MB, and replace every old `avatar.*` file with
`avatar.<ext>` for the detected format.

`GET /api/bots` items, `GET /api/bots/<id>` (`bot` and `summary`), and `GET /api/state` `bots` entries include
`has_avatar` (bool) and `avatar_url` (`null` without an avatar, otherwise
`/api/bots/<id>/avatar?ticket=…&v=<content-hash>`; `v` changes whenever the image changes, so caches do not keep an
old picture). `GET /api/bots/<id>/avatar` returns the image bytes with the detected `Content-Type`; it accepts the
bearer token or a path-scoped ticket issued by `/api/ticket?scope=/api/bots/<id>/avatar`, and returns 404 when the bot
has no avatar.

- `POST /api/bots/<id>/avatar` with `{"data": "<base64 or data:image/…;base64,…>", "name": "optional"}` saves the
  avatar and returns the same detail as `GET /api/bots/<id>`.
- `POST /api/bots/<id>/avatar` with `{"remove": true}` deletes the avatar.
- Invalid base64 or a non-image body returns 400; an image larger than 2 MB returns 413; unknown bot ids return 400.
- The `bots` MCP `list_bots` tool includes `has_avatar`, never the image bytes.

## Session context and environment

For a bot session, `session.context_block` adds:

- `bot: <id>` to `<environment>`;
- `<user_instructions>` = `$FREEHAND_HOME/AGENTS.md` + `bots/<id>/SOUL.md` concatenated (either may be absent);
- `<memory>` when `MEMORY.md` or `memory/*.md` is non-empty: `MEMORY.md` (40k truncation) and the memory file names;
- `<skills>` layered global `$FREEHAND_HOME/skills` < bot `skills/` < workspace `.agents/skills` and
  `.freehand/skills` (later overrides earlier by skill name);
- `<mcp_servers>` with `bots` plus the bot's whitelisted global servers.

Bash commands in a bot session get `FREEHAND_BOT_ID=<id>` and `bots/<id>/tools` prepended to `PATH`.
`freehand mcp` in a bot session only lists/reaches servers in that bot's whitelist (plus `bots`); other servers
fail with an explicit error, and `mcp add/remove` is refused. Outside a bot session (or in ACP sessions) the
global config applies.

## A2A messages and threads

Messages are stored per thread in `$FREEHAND_HOME/messages/<thread_id>.json`:

```json
{
  "thread_id": "…", "created": 0, "subject": "…", "participants": ["alpha", "beta"],
  "sessions": {"alpha": "session-id", "beta": "session-id"},
  "messages": [{"id": "…", "thread_id": "…", "from": "alpha", "to": "beta", "type": "ask",
                "subject": "…", "body": "…", "time": 0, "trace": {"origin": "alpha", "hop": 1},
                "status": "queued", "read": false}]
}
```

Each participating bot gets one persistent session per thread (created on first participation, titled
`↔ <other>: <subject>`); later messages append new turns to that session.

- `send_message(to, type=ask|tell, subject, body, thread_id?)` stores a `queued` message and wakes the recipient's
  serial auto-run queue. The recipient's turn receives the message formatted as a user turn.
- An `ask` auto-replies with the turn's final reply text unless that turn already called `reply`. A `tell` expects
  no reply.
- `reply(message_id, body)` stores a `reply`; for an async ask it wakes the sender in the thread session; for a
  waiting synchronous `call_bot` it returns the body directly (the caller's session is not woken). If the ask timed
  out, the reply is still stored and visible but no wake happens.
- `call_bot(to, task, timeout_s?)` synchronously asks (default 120s, max 600s). It is refused inside a thread
  already between the two bots.
- Statuses: `queued`, `processing`, `done`, `failed`, `timeout`. Unread is tracked per message (`read`); `read_thread`
  marks the caller's messages read.

Limits (global settings `"bots": {...}` in `config.json`, or env):

| Setting | Env | Default |
| --- | --- | --- |
| `max_hops` | `FREEHAND_A2A_MAX_HOPS` | 8 |
| `rate_limit` (auto wakes per bot per minute) | `FREEHAND_A2A_RATE_LIMIT` | 10 |
| `queue_limit` (waiting messages per bot) | `FREEHAND_A2A_QUEUE_LIMIT` | 50 |
| `concurrency` (global auto-run turns) | `FREEHAND_A2A_CONCURRENCY` | 2 |
| `call_timeout_s` / `call_timeout_max_s` | `FREEHAND_A2A_CALL_TIMEOUT_S` / `FREEHAND_A2A_CALL_TIMEOUT_MAX_S` | 120 / 600 |
| `schedule_timeout_s` | `FREEHAND_SCHEDULE_TIMEOUT_S` | 600 |

Rejected sends (hop/rate/queue) are recorded in `messages/audit.jsonl`. Per-bot queues are FIFO and serial;
manual chat is not queued. On server restart, `queued` messages are re-enqueued and `processing` messages are marked
`failed` ("interrupted by server restart") so side effects are not repeated.

## Schedules

Event-triggered entry points (webhook / CI / 云效 / 脚本) that run a schedule or start a bot session through
`POST /api/events/<source>` are documented in [events.md](events.md).

`bots/<id>/schedules/<name>.json`:

```json
{"name": "daily", "cron": "0 9 * * *", "prompt": "…", "enabled": true}
```

or `{"name": "once", "at": "2026-01-01T09:00:00", "command": "weekly", "enabled": true}`. Give exactly one of
`cron` (5 fields) or `at` (ISO date-time), and one of `prompt` or `command` (`commands/<name>.md`). Times are
always Asia/Shanghai (UTC+8), independent of the host timezone. One-time schedules record `fired_at` and do not
run again.

The scheduler thread runs inside the `freehand web` server (no system cron). A due schedule starts a new
independent session for the bot (title `⏰ <name> · <YYYY-MM-DD>`), runs one turn, and appends a JSON line to
`bots/<id>/schedules/runs.jsonl` (`time`, `task`, `status` `ok|failed|skipped|timeout`, `error`, `session_id`,
`duration_s`). Rules: a still-running schedule records `skipped`; triggers missed while the server was down are not
caught up; failures are not retried; `run_now` follows the same overlap rules. Failed runs appear only in run
history/unread state.

## Built-in MCP server `bots`

Always listed in bot sessions; stdio server implemented by the hidden `freehand mcp _bots` command. It calls the
running web server's HTTP API. Identity comes from `FREEHAND_BOT_ID`. Tools:

- Discovery: `list_bots`, `get_bot(id)`
- A2A: `send_message(to, type, subject, body, thread_id?)`, `inbox(unread_only?)`, `read_thread(thread_id)`,
  `reply(message_id, body)`, `call_bot(to, task, timeout_s?)`
- Schedules (own only): `schedule_list`, `schedule_add(name, cron|at, prompt|command, enabled?)`,
  `schedule_remove(name)`, `schedule_toggle(name, enabled)`, `schedule_run_now(name)`
- Memory (own only): `memory_search(query)`, `memory_write(file, content, mode=append|replace)`

There are no MCP tools to create bots or change bot configuration, SOUL, model or skills.

From bash: `freehand mcp tools bots` lists tools; `freehand mcp call bots <tool> '<JSON>'` calls one.

## CLI

All commands call the running server via `web.json` (or `FREEHAND_WEB_URL` / `FREEHAND_WEB_TOKEN`). With no running
server they print a clear error and exit 1. Identity for message/schedule commands is `--from`/`--bot` or
`FREEHAND_BOT_ID`.

```bash
freehand bot list
freehand bot show ID [--json]
freehand bot create ID [--name N] [--description D] [--model M] [--provider P] [--workspace DIR]
                        [--soul TEXT | --soul-file FILE]
freehand bot remove ID
freehand bot msg TO BODY [--from BOT] [--type ask|tell] [--subject S] [--thread ID]
freehand bot inbox [--bot BOT] [--unread] [--json]
freehand bot read THREAD [--bot BOT] [--json]
freehand bot reply MESSAGE_ID BODY [--from BOT]
freehand bot call TO TASK [--from BOT] [--timeout S]
freehand schedule list [--bot BOT] [--json]
freehand schedule add NAME [--bot BOT] [--cron C | --at ISO] [--prompt P | --command FILE] [--disabled]
freehand schedule remove NAME [--bot BOT]
freehand schedule toggle NAME on|off [--bot BOT]
freehand schedule run NAME [--bot BOT]
freehand schedule history [NAME] [--bot BOT] [--json]
```

## HTTP API

All routes require the server bearer token and JSON content type for POST.

- `GET /api/bots`, `POST /api/bots` (`id`, optional `name`, `description`, `model`, `provider`, `workspace`,
  `soul`, `mcp_servers`), `GET /api/bots/<id>`, `POST /api/bots/<id>` (update), `POST /api/bots/<id>/delete`,
  `POST /api/bots/<id>/soul`, `GET|POST /api/bots/<id>/memory`,
  `GET /api/bots/<id>/memory/search?q=…`
- `GET /api/bots/<id>/inbox?unread_only=1`, `GET /api/bots/<id>/threads`,
  `GET /api/bots/<id>/threads/<thread_id>` (marks the bot's messages read)
- `POST /api/a2a/send`, `POST /api/a2a/reply`, `POST /api/a2a/call`, `POST /api/a2a/read-thread`,
  `GET /api/a2a/inbox?bot=…`, `GET /api/a2a/threads?bot=…`
- `GET|POST /api/bots/<id>/schedules`, `POST /api/bots/<id>/schedules/<name>/{delete,toggle,run}`
- `POST /api/sessions` accepts `bot` (default workspace when `cwd` is omitted); `/ag-ui` accepts `bot` in the body
  or query (default `default`).

## Web UI

The React sidebar's first level is bots: each bot row and the active bot nav show a 28px round avatar (an image when
set, otherwise a stable per-id colour with the display name's first character), and each bot has its sessions,
Schedules, Inbox (unread badge) and Bot settings. Bot settings starts with an avatar preview and upload/remove
controls (png/jpeg/webp/gif, at most 2 MB; failures show inline), and edits general fields, MCP whitelist, `SOUL.md`,
`MEMORY.md`/`memory/*.md`, lists skills/commands,
manages schedules and run history, shows inbox threads/messages with waiting/replied/failed/timeout states, and
deletes bots (`default` cannot be deleted). A "New bot" form creates bots with a prefilled editable initial SOUL.

In Web/AG-UI sessions any bot may render a json-render card whose button uses the `createBot` action. Clicking it
calls `POST /api/bots`; success shows the result inside the card, refreshes the sidebar and sends
`已创建 bot \`<id>\`：<name>/<description>` as the next message; failure shows an inline error. The action is only
triggered by the person clicking the card. TUI/headless clients do not render cards.

## Migration

Existing sessions without a `bot` field are treated as `default`. The first server/session start creates
`bots/default` and copies the names of global `mcp_servers` into its whitelist; the global `config.json` is not
modified, so non-bot terminals and older clients keep working. Per-bot workspace defaults to
`bots/<id>/workspace`, which is treated as trusted.
