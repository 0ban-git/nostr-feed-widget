(function () {
  "use strict";

  // ── Bech32 codec (inline, zero-dep) ─────────────────────────────────
  const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

  function bech32Polymod(values) {
    let chk = 1;
    for (const v of values) {
      const top = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) {
        if ((top >> i) & 1) chk ^= BECH32_GENERATOR[i];
      }
    }
    return chk;
  }

  function bech32HrpExpand(hrp) {
    const ret = [];
    for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >> 5);
    ret.push(0);
    for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
    return ret;
  }

  function bech32Decode(str) {
    str = str.toLowerCase();
    const pos = str.lastIndexOf("1");
    if (pos < 1) throw new Error("Invalid bech32: no separator");
    const hrp = str.slice(0, pos);
    const dataChars = str.slice(pos + 1);
    const data = [];
    for (const c of dataChars) {
      const idx = BECH32_CHARSET.indexOf(c);
      if (idx === -1) throw new Error("Invalid bech32 character: " + c);
      data.push(idx);
    }
    if (bech32Polymod(bech32HrpExpand(hrp).concat(data)) !== 1)
      throw new Error("Invalid bech32 checksum");
    return { hrp, data: data.slice(0, data.length - 6) };
  }

  function convertBits(data, fromBits, toBits, pad) {
    let acc = 0,
      bits = 0;
    const ret = [];
    const maxV = (1 << toBits) - 1;
    for (const value of data) {
      acc = (acc << fromBits) | value;
      bits += fromBits;
      while (bits >= toBits) {
        bits -= toBits;
        ret.push((acc >> bits) & maxV);
      }
    }
    if (pad) {
      if (bits > 0) ret.push((acc << (toBits - bits)) & maxV);
    }
    return ret;
  }

  function npubToHex(npub) {
    const { hrp, data } = bech32Decode(npub);
    if (hrp !== "npub") throw new Error("Not an npub: " + npub);
    const bytes = convertBits(data, 5, 8, false);
    return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function hexToBytes(hex) {
    const bytes = [];
    for (let i = 0; i < hex.length; i += 2)
      bytes.push(parseInt(hex.substr(i, 2), 16));
    return bytes;
  }

  function bytesToBech32(hrp, bytes) {
    const data5 = convertBits(bytes, 8, 5, true);
    const combined = bech32HrpExpand(hrp).concat(data5);
    // append checksum
    const polymod = bech32Polymod(combined.concat([0, 0, 0, 0, 0, 0])) ^ 1;
    const checksum = [];
    for (let i = 0; i < 6; i++) checksum.push((polymod >> (5 * (5 - i))) & 31);
    return hrp + "1" + data5.concat(checksum).map((d) => BECH32_CHARSET[d]).join("");
  }

  function hexToNpub(hex) {
    return bytesToBech32("npub", hexToBytes(hex));
  }

  // ── TLV encoding for nevent ──────────────────────────────────────────
  function encodeNevent(eventId, relayUrls, authorHex) {
    const tlvParts = [];
    // type 0: event id (32 bytes)
    const idBytes = hexToBytes(eventId);
    tlvParts.push(0, 32, ...idBytes);
    // type 1: relay (optional, include first relay)
    if (relayUrls && relayUrls.length > 0) {
      const relayBytes = Array.from(new TextEncoder().encode(relayUrls[0]));
      tlvParts.push(1, relayBytes.length, ...relayBytes);
    }
    // type 2: author (32 bytes)
    if (authorHex) {
      const authorBytes = hexToBytes(authorHex);
      tlvParts.push(2, 32, ...authorBytes);
    }
    return bytesToBech32("nevent", tlvParts);
  }

  // ── Relay pool ───────────────────────────────────────────────────────
  class RelayPool {
    constructor() {
      this.sockets = new Map();
      this.subscriptions = new Map();
      this._subIdCounter = 0;
    }

    addRelay(url) {
      url = url.replace(/\/+$/, "");
      if (this.sockets.has(url)) return;
      const state = { url, ws: null, ready: false, queue: [] };
      this.sockets.set(url, state);
      this._connect(state);
    }

    _connect(state) {
      try {
        const ws = new WebSocket(state.url);
        state.ws = ws;
        ws.onopen = () => {
          state.ready = true;
          for (const msg of state.queue) ws.send(msg);
          state.queue = [];
        };
        ws.onmessage = (e) => this._onMessage(state.url, e.data);
        ws.onerror = () => {};
        ws.onclose = () => {
          state.ready = false;
        };
      } catch (_) {
        // invalid URL, ignore
      }
    }

    _onMessage(relayUrl, raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (_) {
        return;
      }
      if (msg[0] === "EVENT" && msg[1] && msg[2]) {
        const subId = msg[1];
        const event = msg[2];
        const sub = this.subscriptions.get(subId);
        if (sub && sub.onEvent) sub.onEvent(event, relayUrl);
      } else if (msg[0] === "EOSE" && msg[1]) {
        const sub = this.subscriptions.get(msg[1]);
        if (sub) {
          sub.eoseCount = (sub.eoseCount || 0) + 1;
          if (sub.eoseCount >= sub.relayCount && sub.onEose) sub.onEose();
        }
      }
    }

    _send(msg) {
      const raw = JSON.stringify(msg);
      for (const state of this.sockets.values()) {
        if (state.ready && state.ws) {
          state.ws.send(raw);
        } else {
          state.queue.push(raw);
        }
      }
    }

    subscribe(filters, onEvent, onEose) {
      const subId = "nfw_" + ++this._subIdCounter;
      const relayCount = this.sockets.size || 1;
      this.subscriptions.set(subId, { onEvent, onEose, eoseCount: 0, relayCount });
      this._send(["REQ", subId, ...filters]);
      return subId;
    }

    close(subId) {
      if (!this.subscriptions.has(subId)) return;
      this.subscriptions.delete(subId);
      this._send(["CLOSE", subId]);
    }

    closeAll() {
      for (const [subId] of this.subscriptions) {
        this._send(["CLOSE", subId]);
      }
      this.subscriptions.clear();
      for (const state of this.sockets.values()) {
        if (state.ws) {
          try { state.ws.close(); } catch (_) {}
        }
      }
      this.sockets.clear();
    }
  }

  // ── Utilities ────────────────────────────────────────────────────────
  function relativeTime(ts) {
    const diff = Math.floor(Date.now() / 1000) - ts;
    if (diff < 60) return "just now";
    if (diff < 3600) return Math.floor(diff / 60) + "m ago";
    if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
    if (diff < 2592000) return Math.floor(diff / 86400) + "d ago";
    return new Date(ts * 1000).toLocaleDateString();
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  function renderContent(text) {
    let html = escapeHtml(text);

    // Convert URLs to clickable links
    html = html.replace(
      /(https?:\/\/[^\s<]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );

    // Convert nostr:npub... references
    html = html.replace(/nostr:(npub1[a-z0-9]{58})/g, function (match, npub) {
      try {
        const shortNpub = npub.slice(0, 12) + "..." + npub.slice(-4);
        return '<a href="https://njump.me/' + npub + '" target="_blank" rel="noopener noreferrer">@' + shortNpub + "</a>";
      } catch (_) {
        return match;
      }
    });

    // Convert nostr:note... references
    html = html.replace(/nostr:(note1[a-z0-9]{58})/g, function (match, noteId) {
      const short = noteId.slice(0, 12) + "..." + noteId.slice(-4);
      return '<a href="https://njump.me/' + noteId + '" target="_blank" rel="noopener noreferrer">' + short + "</a>";
    });

    // Convert nostr:nevent... references
    html = html.replace(/nostr:(nevent1[a-z0-9]+)/g, function (match, nevent) {
      const short = nevent.slice(0, 14) + "..." + nevent.slice(-4);
      return '<a href="https://njump.me/' + nevent + '" target="_blank" rel="noopener noreferrer">' + short + "</a>";
    });

    // Convert nostr:nprofile... references
    html = html.replace(/nostr:(nprofile1[a-z0-9]+)/g, function (match, nprofile) {
      const short = nprofile.slice(0, 14) + "..." + nprofile.slice(-4);
      return '<a href="https://njump.me/' + nprofile + '" target="_blank" rel="noopener noreferrer">@' + short + "</a>";
    });

    // Convert line breaks
    html = html.replace(/\n/g, "<br>");

    return html;
  }

  // ── Styles ───────────────────────────────────────────────────────────
  function getStyles(theme) {
    const isDark = theme === "dark";
    const bg = isDark ? "#1a1a2e" : "#ffffff";
    const text = isDark ? "#e0e0e0" : "#1a1a1a";
    const textSecondary = isDark ? "#a0a0a0" : "#666666";
    const border = isDark ? "#2a2a4a" : "#e0e0e0";
    const accent = isDark ? "#7c3aed" : "#6d28d9";
    const linkColor = isDark ? "#a78bfa" : "#7c3aed";
    const hoverBg = isDark ? "#1e2a4a" : "#f0f0f0";

    return `
      :host {
        display: block;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif;
        font-size: 15px;
        line-height: 1.5;
        color: ${text};
        background: ${bg};
      }
      .nfw-container {
        max-width: 600px;
        margin: 0 auto;
        padding: 8px 0;
      }
      .nfw-note {
        padding: 16px;
        border-bottom: 1px solid ${border};
      }
      .nfw-note:last-of-type {
        border-bottom: none;
      }
      .nfw-header {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 8px;
      }
      .nfw-avatar {
        width: 42px;
        height: 42px;
        border-radius: 50%;
        object-fit: cover;
        background: ${border};
        flex-shrink: 0;
      }
      .nfw-author-info {
        display: flex;
        flex-direction: column;
        min-width: 0;
        flex: 1;
      }
      .nfw-display-name {
        font-weight: 600;
        font-size: 15px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        color: ${text};
      }
      .nfw-nip05 {
        font-size: 13px;
        color: ${textSecondary};
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .nfw-timestamp {
        font-size: 13px;
        color: ${textSecondary};
        white-space: nowrap;
        margin-left: auto;
        flex-shrink: 0;
      }
      .nfw-content {
        margin: 8px 0 12px 0;
        word-wrap: break-word;
        overflow-wrap: break-word;
      }
      .nfw-content a {
        color: ${linkColor};
        text-decoration: none;
      }
      .nfw-content a:hover {
        text-decoration: underline;
      }
      .nfw-actions {
        display: flex;
        gap: 16px;
      }
      .nfw-action {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 13px;
        color: ${textSecondary};
        text-decoration: none;
        padding: 4px 8px;
        border-radius: 6px;
        transition: background 0.15s, color 0.15s;
        cursor: pointer;
        border: none;
        background: none;
        font-family: inherit;
      }
      .nfw-action:hover {
        background: ${hoverBg};
        color: ${accent};
      }
      .nfw-action svg {
        width: 16px;
        height: 16px;
      }
      .nfw-show-more {
        display: block;
        text-align: center;
        padding: 16px;
        color: ${accent};
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        border: none;
        background: none;
        width: 100%;
        font-family: inherit;
      }
      .nfw-show-more:hover {
        text-decoration: underline;
      }
      .nfw-loading {
        text-align: center;
        padding: 32px 16px;
        color: ${textSecondary};
        font-size: 14px;
      }
      .nfw-empty {
        text-align: center;
        padding: 32px 16px;
        color: ${textSecondary};
        font-size: 14px;
      }
    `;
  }

  // ── SVG icons ────────────────────────────────────────────────────────
  const ICONS = {
    zap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
    open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
  };

  // Capture script tag reference at parse time (document.currentScript
  // is only valid during synchronous execution, not inside DOMContentLoaded).
  const _selfScript = document.currentScript;

  // ── Main widget ──────────────────────────────────────────────────────
  function init() {
    // Find our own script tag
    const scriptTag =
      _selfScript ||
      document.querySelector('script[data-npubs]');

    if (!scriptTag) {
      console.error("[nostr-feed-widget] No script tag found with data-npubs.");
      return;
    }

    // Read config
    const npubsRaw = scriptTag.getAttribute("data-npubs");
    if (!npubsRaw) {
      console.error("[nostr-feed-widget] data-npubs is required.");
      return;
    }

    const npubs = npubsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const kinds = (scriptTag.getAttribute("data-kinds") || "1")
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n));
    const limit = parseInt(scriptTag.getAttribute("data-limit") || "20", 10);
    const theme = scriptTag.getAttribute("data-theme") || "light";
    const manualRelays = scriptTag.getAttribute("data-relays");

    // Convert npubs to hex
    let hexPubkeys;
    try {
      hexPubkeys = npubs.map(npubToHex);
    } catch (err) {
      console.error("[nostr-feed-widget] Invalid npub:", err.message);
      return;
    }

    // Find or create container
    const containerId = scriptTag.getAttribute("data-container") || "nostr-feed";
    let container = document.getElementById(containerId);
    if (!container) {
      container = document.createElement("div");
      container.id = containerId;
      scriptTag.parentNode.insertBefore(container, scriptTag);
    }

    // Create Shadow DOM (guard against double-init)
    if (container.shadowRoot) {
      console.warn("[nostr-feed-widget] Container already initialized, skipping.");
      return;
    }
    const shadow = container.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = getStyles(theme);
    shadow.appendChild(style);

    const wrapper = document.createElement("div");
    wrapper.className = "nfw-container";
    wrapper.innerHTML = '<div class="nfw-loading">Loading Nostr feed\u2026</div>';
    shadow.appendChild(wrapper);

    // State
    const profiles = new Map();
    const allNotes = [];
    const seenIds = new Set();
    let oldestTimestamp = Infinity;
    let isLoading = false;
    const pool = new RelayPool();

    const BOOTSTRAP_RELAYS = [
      "wss://relay.damus.io",
      "wss://relay.nostr.band",
    ];

    // ── Rendering ────────────────────────────────────────────────────
    function renderNotes(notes, append) {
      if (!append) {
        wrapper.innerHTML = "";
      } else {
        // Remove "show more" button if present
        const btn = wrapper.querySelector(".nfw-show-more");
        if (btn) btn.remove();
        // Remove empty message if present
        const empty = wrapper.querySelector(".nfw-empty");
        if (empty) empty.remove();
      }

      if (allNotes.length === 0 && !isLoading) {
        wrapper.innerHTML = '<div class="nfw-empty">No notes found.</div>';
        return;
      }

      for (const note of notes) {
        const profile = profiles.get(note.pubkey) || {};
        const displayName =
          profile.display_name || profile.name || hexToNpub(note.pubkey).slice(0, 16) + "...";
        const avatarUrl = profile.picture || "";
        const nip05 = profile.nip05 || "";
        const nevent = encodeNevent(note.id, [], note.pubkey);

        const noteEl = document.createElement("div");
        noteEl.className = "nfw-note";

        const nip05Html = nip05
          ? '<div class="nfw-nip05">' + escapeHtml(nip05) + "</div>"
          : "";

        noteEl.innerHTML =
          '<div class="nfw-header">' +
          '<div class="nfw-avatar"></div>' +
          '<div class="nfw-author-info">' +
          '<div class="nfw-display-name">' + escapeHtml(displayName) + "</div>" +
          nip05Html +
          "</div>" +
          '<span class="nfw-timestamp">' + relativeTime(note.created_at) + "</span>" +
          "</div>" +
          '<div class="nfw-content">' + renderContent(note.content || "") + "</div>" +
          '<div class="nfw-actions">' +
          '<a class="nfw-action" href="nostr:' + nevent + '" title="Reply">' + ICONS.reply + " Reply</a>" +
          '<a class="nfw-action" href="https://njump.me/' + nevent + '" target="_blank" rel="noopener noreferrer" title="Open in client">' + ICONS.open + " Open</a>" +
          '<a class="nfw-action" href="https://njump.me/' + nevent + '?action=zap" target="_blank" rel="noopener noreferrer" title="Zap">' + ICONS.zap + " Zap</a>" +
          "</div>";

        // Set avatar via JS (avoids inline onerror handler / CSP issues)
        if (avatarUrl) {
          const avatarEl = noteEl.querySelector(".nfw-avatar");
          const img = document.createElement("img");
          img.className = "nfw-avatar";
          img.alt = "";
          img.loading = "lazy";
          img.src = avatarUrl;
          img.addEventListener("error", function () { img.style.display = "none"; });
          avatarEl.replaceWith(img);
        }

        wrapper.appendChild(noteEl);
      }

      // Show more button
      if (notes.length >= limit) {
        const btn = document.createElement("button");
        btn.className = "nfw-show-more";
        btn.textContent = "Show more";
        btn.addEventListener("click", loadMore);
        wrapper.appendChild(btn);
      }
    }

    // ── Loading logic ────────────────────────────────────────────────
    function fetchNotes(until) {
      return new Promise((resolve) => {
        const filter = {
          authors: hexPubkeys,
          kinds: kinds,
          limit: limit,
        };
        if (until) filter.until = until;

        const received = [];
        const receivedIds = new Set();
        let resolved = false;

        function finish() {
          if (resolved) return;
          resolved = true;
          pool.close(subId);
          received.sort((a, b) => b.created_at - a.created_at);
          for (const n of received) {
            if (!seenIds.has(n.id)) {
              seenIds.add(n.id);
              allNotes.push(n);
              if (n.created_at < oldestTimestamp) oldestTimestamp = n.created_at;
            }
          }
          resolve(received);
        }

        const subId = pool.subscribe([filter], function (event) {
          if (!seenIds.has(event.id) && !receivedIds.has(event.id)) {
            receivedIds.add(event.id);
            received.push(event);
          }
        }, finish);

        // Safety timeout in case EOSE never arrives from all relays
        setTimeout(finish, 10000);
      });
    }

    function fetchProfiles() {
      return new Promise((resolve) => {
        const filter = { authors: hexPubkeys, kinds: [0] };
        const latest = new Map();
        let resolved = false;

        function finish() {
          if (resolved) return;
          resolved = true;
          pool.close(subId);
          for (const [pubkey, event] of latest) {
            try {
              profiles.set(pubkey, JSON.parse(event.content));
            } catch (_) {}
          }
          resolve();
        }

        const subId = pool.subscribe([filter], function (event) {
          const existing = latest.get(event.pubkey);
          if (!existing || event.created_at > existing.created_at) {
            latest.set(event.pubkey, event);
          }
        }, finish);

        setTimeout(finish, 8000);
      });
    }

    function fetchRelayList() {
      return new Promise((resolve) => {
        const filter = { authors: hexPubkeys, kinds: [10002] };
        const relays = new Set();
        let resolved = false;

        function finish() {
          if (resolved) return;
          resolved = true;
          pool.close(subId);
          resolve(relays);
        }

        const subId = pool.subscribe([filter], function (event) {
          if (event.tags) {
            for (const tag of event.tags) {
              if (tag[0] === "r" && tag[1]) {
                let url = tag[1].trim();
                if (url.startsWith("wss://") || url.startsWith("ws://")) {
                  relays.add(url.replace(/\/+$/, ""));
                }
              }
            }
          }
        }, finish);

        setTimeout(finish, 6000);
      });
    }

    async function loadMore() {
      if (isLoading) return;
      isLoading = true;
      const btn = wrapper.querySelector(".nfw-show-more");
      if (btn) btn.textContent = "Loading\u2026";

      const notes = await fetchNotes(oldestTimestamp - 1);
      isLoading = false;
      renderNotes(notes, true);
    }

    // ── Bootstrap ────────────────────────────────────────────────────
    async function start() {
      // Connect to bootstrap relays
      for (const r of BOOTSTRAP_RELAYS) pool.addRelay(r);

      // Wait a moment for connections
      await new Promise((r) => setTimeout(r, 1500));

      if (manualRelays) {
        // Skip relay discovery, use provided relays
        const relays = manualRelays.split(",").map((s) => s.trim()).filter(Boolean);
        for (const r of relays) pool.addRelay(r);
        await new Promise((r) => setTimeout(r, 1000));
      } else {
        // Discover relays via kind:10002
        const discoveredRelays = await fetchRelayList();
        if (discoveredRelays.size > 0) {
          // Limit to 8 additional relays to avoid opening too many connections
          let count = 0;
          for (const url of discoveredRelays) {
            if (!pool.sockets.has(url.replace(/\/+$/, "")) && count < 8) {
              pool.addRelay(url);
              count++;
            }
          }
          // Wait for new connections
          if (count > 0) await new Promise((r) => setTimeout(r, 1500));
        }
      }

      // Fetch profiles and initial notes in parallel
      await Promise.all([fetchProfiles(), fetchNotes()]);

      // Render
      allNotes.sort((a, b) => b.created_at - a.created_at);
      renderNotes(allNotes, false);
    }

    start().catch(function (err) {
      console.error("[nostr-feed-widget] Error:", err);
      wrapper.innerHTML = '<div class="nfw-empty">Failed to load feed.</div>';
    });
  }

  // Run when DOM is ready
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
