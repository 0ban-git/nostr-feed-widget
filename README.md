# Nostr Feed Widget

A zero-dependency, embeddable vanilla JS widget that displays one or more Nostr users' feeds on any website. Drop it into Ghost, WordPress, or any HTML page with a single copy-paste snippet.

## Quick Start

```html
<div id="nostr-feed"></div>
<script
  src="https://cdn.jsdelivr.net/gh/0ban-git/nostr-feed-widget@latest/dist/nostr-feed.min.js"
  data-npubs="npub1abc...,npub1def..."
  data-kinds="1"
  data-limit="20"
  data-theme="light"
></script>
```

That's it. No JS to write, no build step, no dependencies.

## Configuration

All configuration is done via `data-` attributes on the script tag:

| Attribute | Required | Default | Description |
|-----------|----------|---------|-------------|
| `data-npubs` | Yes | — | Comma-separated list of npubs |
| `data-kinds` | No | `1` | Comma-separated event kinds (content note kinds only) |
| `data-limit` | No | `20` | Number of notes per page |
| `data-theme` | No | `light` | `light` or `dark` |
| `data-relays` | No | — | Comma-separated WebSocket relay URLs (skips relay discovery) |

## How It Works

1. Reads `data-npubs`, converts bech32 npubs to hex pubkeys (inline decoder, no deps)
2. Connects to bootstrap relays (`relay.damus.io`, `relay.nostr.band`)
3. Fetches `kind:10002` relay list events for all listed pubkeys
4. Unions discovered relays and reconnects for full coverage
5. Fetches `kind:0` profile metadata (display name, avatar, NIP-05)
6. Subscribes to configured event kinds, pulls latest notes sorted by time
7. Renders into `#nostr-feed` using **Shadow DOM** (CSS fully isolated from host site)
8. "Show more" button loads the next batch via `until` pagination

## Features

- **Multi-author feeds** — list multiple npubs, notes interleave chronologically
- **Relay discovery** — automatically finds each author's preferred relays via NIP-65
- **Shadow DOM isolation** — widget CSS never leaks into or from the host page
- **Light & dark themes** — toggle with `data-theme`
- **Action buttons per note** — Reply, Open in client (via njump.me), Zap
- **Zero dependencies** — pure vanilla JS, bech32 implemented inline
- **No build step** — single source file, minified dist for CDN

## Manual Relay Override

If you want to skip relay discovery and connect to specific relays:

```html
<script
  src="https://cdn.jsdelivr.net/gh/0ban-git/nostr-feed-widget@latest/dist/nostr-feed.min.js"
  data-npubs="npub1..."
  data-relays="wss://relay.damus.io,wss://nos.lol,wss://relay.snort.social"
></script>
```

## Development

```bash
# Source file
src/nostr-feed.js

# Minified dist (for CDN)
dist/nostr-feed.min.js
```

To re-minify (requires Node.js):

```bash
npx terser src/nostr-feed.js -o dist/nostr-feed.min.js -c -m
```

## License

MIT
