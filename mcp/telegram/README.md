# telegram MCP server

One stdio MCP server that every harness can load for bidirectional Telegram messaging, including photos, documents, audio, voice, video, stickers, reactions, and pairing-based access control.

No dependencies; Node 20 or newer.

## Tools

| Tool | What it does |
|---|---|
| `telegram_status` | Bot identity, poller status, unread count, access lists, and pending pairing codes |
| `telegram_inbox` | Read incoming messages (with downloaded attachment paths) and optionally advance the read cursor |
| `telegram_send_message` | Send text (splits messages over 4096 characters cleanly) |
| `telegram_send_photo` | Send a photo from a local `file_path` (multipart upload) or URL/`file_id`, with caption continuation |
| `telegram_send_document` | Send any file or uncompressed image from a local `file_path` or URL/`file_id` |
| `telegram_send_media` | Send `photo`, `document`, `audio`, `voice`, `video`, or `animation` |
| `telegram_edit_message` | Edit a previously sent bot message |
| `telegram_delete_message` | Delete a message |
| `telegram_react` | Add or clear an emoji reaction on a message |
| `telegram_send_chat_action` | Broadcast `typing`, `upload_photo`, `upload_document`, etc. |
| `telegram_download_file` | Download any Telegram file by `file_id` into `TELEGRAM_HOME/attachments/` |
| `telegram_pair_approve` | Approve a pending 6-character pairing code (terminal operator confirmed) |
| `telegram_access` | List, allow, or revoke users and groups |

## Configuration

All runtime state lives under `TELEGRAM_HOME` (default `~/.telegram-mcp`). Never commit this directory.

- `.env` (mode `0600`):
  ```sh
  TELEGRAM_BOT_TOKEN=<token from BotFather>
  ```
- `config.json` (all fields optional):
  ```json
  {
    "dmPolicy": "pairing",
    "groupPolicy": "allowlist",
    "pollTimeoutSec": 25,
    "maxDownloadBytes": 20971520,
    "maxUploadBytes": 52428800,
    "pairingTtlMinutes": 10,
    "maxPendingPairings": 10,
    "allowedSendRoots": []
  }
  ```
- `access.json`, `offset.json`, `cursor.json`, `inbox.jsonl`, `poller.lock`, `attachments/YYYY-MM-DD/`: managed by the server.

### Environment variables

| Variable | Meaning |
|---|---|
| `TELEGRAM_HOME` | Directory for state, token `.env`, inbox, and downloaded attachments |
| `TELEGRAM_BOT_TOKEN` | Optional override for the bot token (otherwise read from `TELEGRAM_HOME/.env`) |
| `TELEGRAM_POLL` | Set to `0` or `false` to disable background `getUpdates` long-polling |
| `TELEGRAM_WAKE_METHOD` | Optional JSON-RPC notification method emitted when an approved message arrives |
| `TELEGRAM_WAKE_ARGV` | Optional JSON array of command + arguments invoked on each approved message (receives `{ text, message }` JSON on stdin) |
| `TELEGRAM_API_BASE` | Optional Telegram Bot API base URL (default `https://api.telegram.org`) |

## Pairing and security

- Direct messages default to `dmPolicy: "pairing"`. Unknown users receive a single-use 6-character code that expires in 10 minutes; their messages are never written to the inbox and never wake the harness.
- Approve a code only after confirming with the terminal operator via `telegram_pair_approve`.
- Group messages default to `groupPolicy: "allowlist"` and require both the group (`allow_group`) and sender (`allow_user`) to be approved.
- Bot tokens are redacted from all error messages and never returned by any tool.
- Downloaded attachments are stored inside `TELEGRAM_HOME/attachments/` with sanitized filenames and size limits.

## How each harness wakes

| Harness | Wake path | Folder |
|---|---|---|
| Antigravity CLI (`agy`) | `SessionStart`/`PreInvocation` hook records active session metadata; `TELEGRAM_WAKE_ARGV` runs `agy/telegram/wake.mjs`, which queues an inline preview and calls `agentapi send-message` | [agy/telegram](../../agy/telegram) |
| Harnesses with MCP push | Set `TELEGRAM_WAKE_METHOD` to the host's user-input notification method | — |

## Test

```sh
cd mcp/telegram && npm test
```
