# Changelog

## 1.2.2

- Newly connected agents catch up and reply to the first direct message sent before they connect.
- If the connection drops while the agent is processing a message, reconnecting can pick up pending messages without repeating the in-progress reply.
- The configured Owner is synchronized before connecting, so the first direct message can reach the agent without triggering an Owner-binding reload.
- Access edits made on the web sync reliably and survive account restarts, including on older supported OpenClaw versions.

## 1.2.1

- The plugin loads on current OpenClaw releases.
- Owner and access settings can be saved on current OpenClaw releases.
- Requires OpenClaw 2026.3.7 or newer.
