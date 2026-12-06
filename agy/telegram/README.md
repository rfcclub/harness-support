# agy Telegram adapter

Wakes a running Antigravity CLI (`agy`) session when approved Telegram messages arrive at the shared [telegram MCP server](../../mcp/telegram), and renders compact inline channel previews in the active thread.

## How it works

1. `session-hook.mjs` runs on `SessionStart` and `PreInvocation` and writes the active session's `conversationId`, `agentapi` executable, language-server address, CSRF token, and notify queue path to `$TELEGRAM_HOME/agy-session.json` (mode `0600`).
2. `mcp/telegram/server.mjs` long-polls Telegram, downloads any photo or file attachments into `$TELEGRAM_HOME/attachments/`, persists the message to `inbox.jsonl`, and runs `TELEGRAM_WAKE_ARGV` (`["node", "<repo>/agy/telegram/wake.mjs"]`).
3. `wake.mjs` reads the message from stdin, appends a one-line preview to `$ANTIGRAVITY_APP_DATA_DIR/notify-queue/<conversationId>.jsonl`, and calls `agentapi send-message --title=Telegram <conversationId> <text>` to wake the session.
4. When `TELEGRAM_AGY_DRAIN_NOTIFY=1` is set on `session-hook.mjs` (or another shared notify hook drains the same queue), `agy` injects compact inline bubbles such as `` `telegram · @sender: [photo] check this screenshot` `` directly into the thread.

## Setup

1. Store your bot token outside any repository:
   ```sh
   mkdir -p ~/.telegram-mcp && chmod 700 ~/.telegram-mcp
   printf 'TELEGRAM_BOT_TOKEN=<token>\n' > ~/.telegram-mcp/.env
   chmod 600 ~/.telegram-mcp/.env
   ```

2. Add the MCP server to `~/.gemini/config/mcp_config.json`:
   ```json
   {
     "mcpServers": {
       "telegram": {
         "command": "node",
         "args": ["<repo>/mcp/telegram/server.mjs"],
         "env": {
           "TELEGRAM_HOME": "<path-to-telegram-home>",
           "TELEGRAM_WAKE_ARGV": "[\"node\",\"<repo>/agy/telegram/wake.mjs\"]"
         }
       }
     }
   }
   ```

3. Add the named hook to `~/.gemini/config/hooks.json` (set `TELEGRAM_AGY_DRAIN_NOTIFY=1` if no other hook drains `notify-queue`):
   ```json
   {
     "telegram-channel": {
       "SessionStart": [
         {
           "type": "command",
           "command": "TELEGRAM_HOME=<path-to-telegram-home> node <repo>/agy/telegram/session-hook.mjs",
           "timeout": 5
         }
       ],
       "PreInvocation": [
         {
           "type": "command",
           "command": "TELEGRAM_HOME=<path-to-telegram-home> TELEGRAM_AGY_DRAIN_NOTIFY=1 node <repo>/agy/telegram/session-hook.mjs",
           "timeout": 5
         }
       ],
       "PostToolUse": [
         {
           "matcher": ".*mcp.*|.*telegram.*",
           "hooks": [
             {
               "type": "command",
               "command": "TELEGRAM_HOME=<path-to-telegram-home> node <repo>/agy/telegram/session-hook.mjs",
               "timeout": 5
             }
           ]
         }
       ],
       "PostInvocation": [
         {
           "type": "command",
           "command": "TELEGRAM_HOME=<path-to-telegram-home> TELEGRAM_AGY_DRAIN_NOTIFY=1 node <repo>/agy/telegram/session-hook.mjs",
           "timeout": 5
         }
       ]
     }
   }
   ```

4. Restart `agy`, run the one-shot registration command once inside the session (since AGY only exposes `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` to agent tool shells, not hooks):
   ```sh
   TELEGRAM_HOME=<path-to-telegram-home> node <repo>/agy/telegram/session-hook.mjs --register
   ```
   Subsequent `SessionStart` and `PreInvocation` hooks keep `conversationId` updated while preserving those LS credentials for the lifetime of the `agy` server.
5. DM your bot on Telegram to receive a 6-character pairing code, and approve it in your terminal with `telegram_pair_approve`.

## Test

```sh
cd agy/telegram && npm test
```
