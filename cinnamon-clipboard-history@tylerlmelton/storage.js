/*
 * High-performance clipboard history storage engine.
 *
 * Mirrors the architecture of SUPERCILEX/gnome-clipboard-history:
 *  - Doubly-linked list for O(1) insertion, deletion, resurfacing, and eviction
 *  - Reverse-lookup Map (text -> node) for O(1) deduplication
 *  - Append-only compacting log on disk for O(1) amortized persistence
 */

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

class HistoryNode {
    constructor(id, text, favorite = false, timestamp = Date.now()) {
        this.id = id;
        this.text = text;
        this.favorite = favorite;
        this.timestamp = timestamp;
        this.prev = null;
        this.next = null;
    }
}

var HistoryStore = class HistoryStore {
    constructor(options = {}) {
        this._maxSize = options.maxSize || 200;
        this._cacheOnlyFavorites = !!options.cacheOnlyFavorites;
        this._storageDir = options.storageDir ||
            GLib.build_filenamev([GLib.get_user_cache_dir(), 'cinnamon-clipboard-history']);
        this._logPath = GLib.build_filenamev([this._storageDir, 'history.log']);

        // Doubly-linked list (head = most recent, tail = oldest)
        this._head = null;
        this._tail = null;
        this._size = 0;
        this._nonFavoriteCount = 0;

        // O(1) lookup tables
        this._byText = new Map();
        this._byId = new Map();

        this._nextId = 1;
        this._logOpsSinceCompact = 0;
        this._ensureStorageDir();
    }

    _ensureStorageDir() {
        GLib.mkdir_with_parents(this._storageDir, 0o700);
    }

    setMaxSize(maxSize) {
        this._maxSize = Math.max(1, maxSize);
        this._evictExcess();
    }

    setCacheOnlyFavorites(enabled) {
        const changed = this._cacheOnlyFavorites !== !!enabled;
        this._cacheOnlyFavorites = !!enabled;
        if (changed) {
            this.compact();
        }
    }

    get size() {
        return this._size;
    }

    /**
     * Add text or resurface an existing entry to the top in O(1).
     * Returns { node, isNew, evicted }.
     */
    add(text, persist = true) {
        if (typeof text !== 'string' || text.length === 0) {
            return null;
        }

        const existing = this._byText.get(text);
        if (existing) {
            existing.timestamp = Date.now();
            this._moveToHead(existing);
            if (persist && (!this._cacheOnlyFavorites || existing.favorite)) {
                this._appendLog({ op: 'touch', id: existing.id, ts: existing.timestamp });
            }
            return { node: existing, isNew: false, evicted: [] };
        }

        const id = this._nextId++;
        const node = new HistoryNode(id, text, false, Date.now());
        this._insertAtHead(node);
        this._byText.set(text, node);
        this._byId.set(id, node);
        this._nonFavoriteCount++;

        const evicted = this._evictExcess(persist);

        if (persist && !this._cacheOnlyFavorites) {
            this._appendLog({
                op: 'add',
                id: node.id,
                text: node.text,
                fav: false,
                ts: node.timestamp,
            });
        }

        return { node, isNew: true, evicted };
    }

    /**
     * Move an existing entry to the top by id in O(1).
     */
    touch(id, persist = true) {
        const node = this._byId.get(id);
        if (!node) return null;

        node.timestamp = Date.now();
        this._moveToHead(node);
        if (persist && (!this._cacheOnlyFavorites || node.favorite)) {
            this._appendLog({ op: 'touch', id: node.id, ts: node.timestamp });
        }
        return node;
    }

    /**
     * Toggle or set favorite status in O(1).
     */
    setFavorite(id, favorite, persist = true) {
        const node = this._byId.get(id);
        if (!node) return null;

        const nextFav = !!favorite;
        if (node.favorite === nextFav) return node;

        node.favorite = nextFav;
        if (nextFav) {
            this._nonFavoriteCount--;
        } else {
            this._nonFavoriteCount++;
        }

        if (persist) {
            if (this._cacheOnlyFavorites) {
                if (nextFav) {
                    this._appendLog({
                        op: 'add',
                        id: node.id,
                        text: node.text,
                        fav: true,
                        ts: node.timestamp,
                    });
                } else {
                    this._appendLog({ op: 'del', id: node.id });
                }
            } else {
                this._appendLog({ op: 'fav', id: node.id, fav: nextFav });
            }
        }

        if (!nextFav) {
            this._evictExcess(persist);
        }
        return node;
    }

    /**
     * Delete an entry by id in O(1).
     */
    remove(id, persist = true) {
        const node = this._byId.get(id);
        if (!node) return false;

        this._unlink(node);
        this._byText.delete(node.text);
        this._byId.delete(node.id);
        if (!node.favorite) {
            this._nonFavoriteCount--;
        }

        if (persist && (!this._cacheOnlyFavorites || node.favorite)) {
            this._appendLog({ op: 'del', id: node.id });
        }
        return true;
    }

    /**
     * Clear all non-favorite entries (or all entries if includeFavorites is true).
     */
    clear(includeFavorites = false, persist = true) {
        let cur = this._head;
        while (cur) {
            const next = cur.next;
            if (includeFavorites || !cur.favorite) {
                this._unlink(cur);
                this._byText.delete(cur.text);
                this._byId.delete(cur.id);
                if (!cur.favorite) {
                    this._nonFavoriteCount--;
                }
            }
            cur = next;
        }

        if (persist) {
            this.compact();
        }
    }

    /**
     * Return entries ordered from most recent to oldest.
     */
    getAll() {
        const result = [];
        let cur = this._head;
        while (cur) {
            result.push(cur);
            cur = cur.next;
        }
        return result;
    }

    /**
     * Filter entries by case-insensitive substring match.
     */
    search(query) {
        const q = (query || '').trim().toLowerCase();
        if (!q) return this.getAll();

        const result = [];
        let cur = this._head;
        while (cur) {
            if (cur.text.toLowerCase().includes(q)) {
                result.push(cur);
            }
            cur = cur.next;
        }
        return result;
    }

    /**
     * Replay the append-only log from disk.
     */
    load() {
        this._head = null;
        this._tail = null;
        this._size = 0;
        this._nonFavoriteCount = 0;
        this._byText.clear();
        this._byId.clear();
        this._nextId = 1;
        this._logOpsSinceCompact = 0;

        const file = Gio.File.new_for_path(this._logPath);
        if (!file.query_exists(null)) {
            return;
        }

        let content;
        try {
            const [ok, bytes] = file.load_contents(null);
            if (!ok) return;
            content = new TextDecoder('utf-8').decode(bytes);
        } catch (e) {
            return;
        }

        const lines = content.split('\n');
        let opCount = 0;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;

            let rec;
            try {
                rec = JSON.parse(line);
            } catch (e) {
                continue;
            }
            opCount++;

            if (rec.op === 'add' && typeof rec.text === 'string' && rec.text.length > 0) {
                const id = typeof rec.id === 'number' ? rec.id : this._nextId++;
                if (id >= this._nextId) this._nextId = id + 1;

                // Deduplicate if same text already exists
                const prev = this._byText.get(rec.text);
                if (prev) {
                    this._unlink(prev);
                    this._byId.delete(prev.id);
                    if (!prev.favorite) this._nonFavoriteCount--;
                }

                const fav = !!rec.fav;
                const node = new HistoryNode(id, rec.text, fav, rec.ts || Date.now());
                this._insertAtHead(node);
                this._byText.set(node.text, node);
                this._byId.set(node.id, node);
                if (!fav) this._nonFavoriteCount++;
            } else if (rec.op === 'touch') {
                const node = this._byId.get(rec.id);
                if (node) {
                    if (rec.ts) node.timestamp = rec.ts;
                    this._moveToHead(node);
                }
            } else if (rec.op === 'fav') {
                const node = this._byId.get(rec.id);
                if (node) {
                    const nextFav = !!rec.fav;
                    if (node.favorite !== nextFav) {
                        node.favorite = nextFav;
                        this._nonFavoriteCount += nextFav ? -1 : 1;
                    }
                }
            } else if (rec.op === 'del') {
                const node = this._byId.get(rec.id);
                if (node) {
                    this._unlink(node);
                    this._byText.delete(node.text);
                    this._byId.delete(node.id);
                    if (!node.favorite) this._nonFavoriteCount--;
                }
            } else if (rec.op === 'clear') {
                this.clear(false, false);
            }
        }

        this._evictExcess(false);

        // Compact if the log has accumulated significant dead operations
        if (opCount > Math.max(100, this._size * 2)) {
            this.compact();
        }
    }

    /**
     * Rewrite the log file atomically with only active persisted entries.
     */
    compact() {
        this._ensureStorageDir();
        const lines = [];

        // Write from tail (oldest) to head (newest) so replay restores exact order
        let cur = this._tail;
        while (cur) {
            if (!this._cacheOnlyFavorites || cur.favorite) {
                lines.push(JSON.stringify({
                    op: 'add',
                    id: cur.id,
                    text: cur.text,
                    fav: cur.favorite,
                    ts: cur.timestamp,
                }));
            }
            cur = cur.prev;
        }

        const payload = lines.length > 0 ? lines.join('\n') + '\n' : '';
        const file = Gio.File.new_for_path(this._logPath);
        try {
            file.replace_contents(
                new TextEncoder().encode(payload),
                null,
                false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
            this._logOpsSinceCompact = 0;
        } catch (e) {
            // Best-effort persistence
        }
    }

    _appendLog(record) {
        this._ensureStorageDir();
        const file = Gio.File.new_for_path(this._logPath);
        const line = JSON.stringify(record) + '\n';
        try {
            const stream = file.append_to(Gio.FileCreateFlags.PRIVATE, null);
            stream.write_all(new TextEncoder().encode(line), null);
            stream.close(null);
            this._logOpsSinceCompact++;
            if (this._logOpsSinceCompact > Math.max(100, this._size * 2)) {
                this.compact();
            }
        } catch (e) {
            // Best-effort persistence
        }
    }

    _insertAtHead(node) {
        node.prev = null;
        node.next = this._head;
        if (this._head) {
            this._head.prev = node;
        } else {
            this._tail = node;
        }
        this._head = node;
        this._size++;
    }

    _unlink(node) {
        if (node.prev) {
            node.prev.next = node.next;
        } else {
            this._head = node.next;
        }
        if (node.next) {
            node.next.prev = node.prev;
        } else {
            this._tail = node.prev;
        }
        node.prev = null;
        node.next = null;
        this._size--;
    }

    _moveToHead(node) {
        if (this._head === node) return;
        this._unlink(node);
        this._insertAtHead(node);
    }

    _evictExcess(persist = true) {
        const evicted = [];
        let cur = this._tail;
        while (this._nonFavoriteCount > this._maxSize && cur) {
            const prev = cur.prev;
            if (!cur.favorite) {
                this._unlink(cur);
                this._byText.delete(cur.text);
                this._byId.delete(cur.id);
                this._nonFavoriteCount--;
                evicted.push(cur);
                if (persist && !this._cacheOnlyFavorites) {
                    this._appendLog({ op: 'del', id: cur.id });
                }
            }
            cur = prev;
        }
        return evicted;
    }
};
