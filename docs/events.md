# Events（webhook / 事件型触发入口）

外部系统（CI、云效、脚本、curl 等）可以通过 `POST /api/events/<source>` 按事件触发指定 bot 的
schedule，或创建并启动一个新的 bot 会话。配置是文件式的，独立于 `config.json`；没有 `events/`
目录或没有对应事件源时返回 404，不影响现有 API 和启动。

入口与页面相同：公网 `https://su.46666666.xyz/api/events/<source>` 或容器内
`http://127.0.0.1:18799/api/events/<source>`（nginx 反代到 18799，不额外暴露端口）。
`/api/events/*` 不要求 Web UI token，而是用事件源自己的 token 鉴权；其它 `/api/*` 仍只认 Web UI token，
事件 token 不能访问其它 API。

## 配置文件

每个事件源一份 `$FREEHAND_HOME/events/<source>.json`（目录 0700，文件 0600）：

- `source` 只能是 `[a-z0-9_-]{1,32}`。
- 配置文件原子写入；读取遇到半写/坏 JSON 会重试一次，仍坏则返回明确错误。

```json
{
  "enabled": true,
  "token_env": "FREEHAND_EVENT_CI_TOKEN",
  "action": "schedule",
  "bot": "default",
  "schedule": "daily",
  "idempotency_ttl_s": 86400,
  "rate_limit_per_min": 30
}
```

`session` 动作的配置：

```json
{
  "enabled": true,
  "token_env": "FREEHAND_EVENT_CI_TOKEN",
  "action": "session",
  "bot": "default",
  "command": "weekly",
  "allow_payload": false,
  "idempotency_ttl_s": 86400,
  "rate_limit_per_min": 30
}
```

字段：

| 字段 | 说明 |
| --- | --- |
| `enabled` | 可选，默认 `true`；`false` 时返回 403。 |
| `token_env` | 推荐。token 所在环境变量的名字；值为空/未设置时拒绝执行。 |
| `token` | 可选，直接写在配置里的 token（0600 文件）；不写日志、审计或响应。 |
| （兜底） | 未配置 `token_env`/`token` 时可读取环境变量 `FREEHAND_EVENT_TOKEN`。 |
| `action` | `schedule` 或 `session`。 |
| `bot` | bot id，必须存在。 |
| `schedule` | `action=schedule` 时必填，必须是该 bot 已存在的 schedule 名。 |
| `prompt` / `command` | `action=session` 时必须二选一：固定提示文本，或 `bots/<id>/commands/<name>.md` 命令文件名。 |
| `allow_payload` | 可选，默认 `false`；只有为 `true` 时请求体 `payload` 才作为附加上下文追加到提示末尾。`include_payload` 可选，作为同义开关（显式设置时优先）。 |
| `idempotency_ttl_s` | 可选，默认 `86400`；相同 `event_id` 在该秒数内不重复触发。 |
| `rate_limit_per_min` | 可选，默认 `30`；每个 source 的 60 秒滑动窗口上限，正整数。 |

`source` 名、`bot`、`schedule` 在每次请求加载配置时校验，并在执行动作前再次确认；配置错误、
未知 bot/schedule、缺失命令文件都会返回清晰的 4xx 错误。

## 请求

请求头：

- `Authorization: Bearer <token>` 或 `X-Event-Token: <token>`（两者都可；token 常数时间比较，不回显）。
- `X-Event-Id: <id>`（或请求体里的 `event_id`；请求头优先）用于幂等。
- `Content-Type: application/json`（带请求体时）；无 body / 空 body 按 `{}` 处理。
- 请求体上限 64 KB，超过返回 413。

校验顺序：source 名合法 → 配置存在 → `enabled` → token → 请求体解析/大小 → 速率限制 →
幂等检查 → 执行动作。

### curl 示例（token 用环境变量占位，不要写进命令行历史或日志）

```bash
# 触发 schedule（异步，等同手动 run_now；返回 run 摘要）
curl -sS -X POST "https://su.46666666.xyz/api/events/ci" \
  -H "Authorization: Bearer $EVENT_TOKEN" \
  -H "X-Event-Id: build-20261225-1" \
  -H "Content-Type: application/json" \
  -d '{"payload":{"repo":"app","ref":"main"}}'

# 触发 session（命令文件或固定 prompt；payload 仅在 allow_payload=true 时追加）
curl -sS -X POST "https://su.46666666.xyz/api/events/review" \
  -H "X-Event-Token: $EVENT_TOKEN" \
  -H "X-Event-Id: mr-42" \
  -H "Content-Type: application/json" \
  -d '{"payload":{"mr":42}}'

# 本机容器入口
curl -sS -X POST "http://127.0.0.1:18799/api/events/ci" \
  -H "X-Event-Token: $EVENT_TOKEN" -H "Content-Type: application/json" -d '{}'
```

成功响应示例：

```json
{"ok": true, "event_id": "build-20261225-1", "source": "ci", "action": "schedule",
 "bot": "default", "schedule": "daily", "duplicate": false,
 "run": {"status": "started", "task": "daily", "time": 1798000000.0}}
```

幂等重复返回 200 且 `duplicate: true`，不会再次触发：

```json
{"ok": true, "event_id": "build-20261225-1", "source": "ci", "action": "schedule",
 "bot": "default", "duplicate": true, "schedule": "daily", "handled_at": 1798000000.0,
 "summary": "schedule daily: started"}
```

`session` 动作会创建独立 bot 会话（标题形如 `⚡ <source> · <YYYY-MM-DD HH:MM>`），复用 schedules
相同的会话创建与 runner 路径，返回 `session_id` 和 `run` 摘要；`runs.jsonl` 追加 `task: "event:<source>"`。
事件只提供固定 prompt/命令文件（以及可选 payload 上下文），不会自行选择模型、批准危险操作或改变模型行为；
不新增任何模型可见工具。

## 状态码

| 状态码 | 含义 |
| --- | --- |
| 200 | 触发成功，或幂等重复（`duplicate: true`）。 |
| 400 | source 名/配置无效、未知 bot/schedule、非法 JSON、类型/body 错误、方法外的参数错误。 |
| 401 | 缺少或错误的 event token。 |
| 403 | 事件源 `enabled: false`，或 Host 不匹配。 |
| 404 | 事件源配置不存在。 |
| 405 | `/api/events/*` 使用了 POST 以外的方法。 |
| 413 | 请求体超过 64 KB。 |
| 429 | 超过 `rate_limit_per_min`。 |
| 500 | 配置无法读取、token 环境变量未设置或执行动作失败；不返回内部栈。 |

## 幂等、限流、审计与降级

- 幂等：只有动作成功启动后才记录 `source:event_id → {ts, action, bot, summary, session_id}`；
  失败不占用幂等键。超过 `idempotency_ttl_s` 后自动清理并可再次触发。
- 限流：每个 source 60 秒滑动窗口；状态与幂等记录持久化在 `$FREEHAND_HOME/events/state.json`
  （原子写，0600），重启后继续生效。`state.json` 损坏时视为空状态并写 stderr，不导致 500。
- 审计：每次请求（成功、拒绝、重复、限流）追加一行到 `$FREEHAND_HOME/events/audit.jsonl`（0600）：
  `ts`, `source`, `event_id`, `status`, `action`, `error`（重复时含 `duplicate: true`）。
  不写 token、敏感请求头或完整 body。审计写入失败只在 stderr 记录，不阻塞响应。
- 缺省态：没有 `events/` 目录或没有对应源配置时直接 404；不会自动创建事件源，也不会执行任何未经 token
  校验的事件。
