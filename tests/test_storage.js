#!/usr/bin/env cjs

const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;

// Load storage.js relative to this script
imports.searchPath.unshift(GLib.build_filenamev([
    GLib.get_current_dir(),
    'cinnamon-clipboard-history@tylerlmelton',
]));
const { HistoryStore } = imports.storage;

function assert(cond, msg) {
    if (!cond) {
        throw new Error('Assertion failed: ' + msg);
    }
}

const tmpDir = GLib.build_filenamev([GLib.get_tmp_dir(), 'cinnamon-clipboard-history-test-' + Date.now()]);

try {
    // 1. Add, deduplicate, and resurface
    const store = new HistoryStore({ maxSize: 3, storageDir: tmpDir });
    store.add('first');
    store.add('second');
    store.add('third');
    assert(store.size === 3, 'size should be 3');
    assert(store.getAll().map(n => n.text).join(',') === 'third,second,first', 'order should be newest first');

    // Deduplicate & resurface 'first'
    const res = store.add('first');
    assert(res.isNew === false, 'first should be deduplicated');
    assert(store.size === 3, 'size should remain 3');
    assert(store.getAll().map(n => n.text).join(',') === 'first,third,second', 'first should resurface to top');

    // 2. Eviction preserves favorites
    const secondNode = store.getAll().find(n => n.text === 'second');
    store.setFavorite(secondNode.id, true);
    store.add('fourth');
    store.add('fifth');
    const texts = store.getAll().map(n => n.text);
    assert(texts.includes('second'), 'favorite should never be evicted');
    assert(texts.length === 4, '3 regular + 1 favorite = 4');

    // 3. Search
    assert(store.search('FOUR').length === 1, 'case-insensitive search should match fourth');

    // 4. Persistence replay from append-only log
    const reloaded = new HistoryStore({ maxSize: 3, storageDir: tmpDir });
    reloaded.load();
    assert(reloaded.getAll().map(n => n.text).join(',') === texts.join(','), 'reloaded order should match');
    assert(reloaded.getAll().find(n => n.text === 'second').favorite === true, 'favorite flag should persist');

    // 5. Cache only favorites
    reloaded.setCacheOnlyFavorites(true);
    const favOnly = new HistoryStore({ maxSize: 3, storageDir: tmpDir, cacheOnlyFavorites: true });
    favOnly.load();
    assert(favOnly.size === 1 && favOnly.getAll()[0].text === 'second', 'only favorites should survive reload');

    print('ALL TESTS PASSED');
} finally {
    // Cleanup temp directory
    const logFile = Gio.File.new_for_path(GLib.build_filenamev([tmpDir, 'history.log']));
    if (logFile.query_exists(null)) logFile.delete(null);
    const dirFile = Gio.File.new_for_path(tmpDir);
    if (dirFile.query_exists(null)) dirFile.delete(null);
}
