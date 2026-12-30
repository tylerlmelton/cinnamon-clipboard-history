# Cinnamon Clipboard History

A high-performance Cinnamon desktop applet equivalent to [SUPERCILEX/gnome-clipboard-history](https://github.com/SUPERCILEX/gnome-clipboard-history).

- **UUID:** `cinnamon-clipboard-history@tylerlmelton`
- **Version:** `1.2.0`
- **Debian/Launchpad Package:** `cinnamon-applet-clipboard-history` (targets: `noble`, `resolute`, `stonking`, `tenacious`)

## Features
- **Instant Search:** Open the panel menu (default `Super+Shift+V`) and start typing immediately to filter entries; press `Enter` to copy the top match or `Escape` to close.
- **O(1) Data Structures:** Doubly-linked list + reverse-lookup `Map` for instant deduplication, resurfacing, deletion, and eviction.
- **Append-Only Compacting Log:** Persists clipboard changes immediately to `~/.cache/cinnamon-clipboard-history/history.log` with automatic atomic compaction.
- **Favorites:** Pin important entries so they stay at the top and are never evicted or cleared.
- **Privacy Controls:** Includes **Private Mode** (pause recording) and **Only save favorites to disk**.
- **Event-Driven Monitoring:** Uses `Meta.Selection` (`owner-changed`) when available, with a lightweight polling fallback.
- **Fluent Tray & Controls Integration:** Automatically docks inline inside [Fluent Tray & Controls](https://github.com/tylerlmelton/fluent-tray-and-controls) (syncing dark/light theme, orientation, and icon size), and falls back seamlessly to its own panel slot during Panel Edit Mode or when standalone.

## Installation

```bash
git clone https://github.com/tylerlmelton/cinnamon-clipboard-history.git
cd cinnamon-clipboard-history
./install.sh
```

Then open **System Settings → Applets**, find **Clipboard History**, and click **+** to add it to your panel.

## Running Tests

```bash
cjs tests/test_storage.js
```

## License

[MIT](LICENSE)
