const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const Extension = imports.ui.extension;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Meta = imports.gi.Meta;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const Signals = imports.signals;
const St = imports.gi.St;
const Tooltips = imports.ui.tooltips;

const UUID = 'cinnamon-clipboard-history@tylerlmelton';
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : { imports: imports.ui.appletManager.applets[UUID] };
const { HistoryStore } = Me.imports.storage;

const KEYBINDING_ID = 'clipboard-history-toggle-menu';
const POLL_INTERVAL_MS = 750;

function getFluentExternalSlotRegistry() {
    if (!globalThis.__fluentTrayExternalSlot) {
        let reg = {
            hosts: [],
            registerHost(host) {
                if (!this.hosts.includes(host))
                    this.hosts.push(host);
                this.emit('hosts-changed');
            },
            unregisterHost(host) {
                let idx = this.hosts.indexOf(host);
                if (idx >= 0)
                    this.hosts.splice(idx, 1);
                this.emit('hosts-changed');
            },
            notifyHostChanged(host) {
                this.emit('host-updated', host);
            },
            notifyHostMenuOpened(host) {
                this.emit('host-menu-opened', host);
            },
            notifyExternalMenuOpened(host, sourceWidget) {
                this.emit('external-menu-opened', host, sourceWidget || null);
            },
            getHostForMonitor(monitorIndex) {
                return this.hosts.find(h => h.getMonitorIndex() === monitorIndex) || null;
            }
        };
        Signals.addSignalMethods(reg);
        globalThis.__fluentTrayExternalSlot = reg;
    } else if (typeof globalThis.__fluentTrayExternalSlot.notifyExternalMenuOpened !== 'function') {
        globalThis.__fluentTrayExternalSlot.notifyExternalMenuOpened = function(host, sourceWidget) {
            this.emit('external-menu-opened', host, sourceWidget || null);
        };
    }
    return globalThis.__fluentTrayExternalSlot;
}

class ClipboardHistoryApplet extends Applet.Applet {
    constructor(metadata, orientation, panel_height, instance_id) {
        super(orientation, panel_height, instance_id);

        this._metadata = metadata;
        this._orientation = orientation;
        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        this._clipboard = St.Clipboard.get_default();
        this._lastClipboardText = null;
        this._ignoreNextChange = false;
        this._selectionSignalId = 0;
        this._pollTimeoutId = 0;
        this._focusIdleId = 0;
        this._visibleEntries = [];

        this._fluentReg = getFluentExternalSlotRegistry();
        this._dockedHost = null;
        this._isDark = true;
        this._fluentHostsChangedId = 0;
        this._fluentHostUpdatedId = 0;
        this._fluentHostMenuId = 0;
        this._fluentExternalMenuId = 0;
        this._panelEditModeId = 0;

        // Clean Fluent outer host container (no stock .applet-box background/padding doubling)
        this.actor.remove_style_class_name('applet-box');
        this.actor.add_style_class_name('cbh-applet-host-box');

        // Fluent Windows 11-style pill slot (reparented into Fluent Tray & Controls when docked)
        let vertical = this._isVerticalPanel();
        this._slot = new St.BoxLayout({
            style_class: 'cbh-fluent-slot cbh-panel-dark',
            reactive: !global.settings.get_boolean('panel-edit-mode'),
            track_hover: true,
            x_expand: true,
            y_expand: true,
            vertical: vertical
        });

        this._tile = new St.Bin({
            style_class: vertical ? 'cbh-fluent-tile-vertical' : 'cbh-fluent-tile',
            x_fill: false,
            y_fill: false,
            x_align: St.Align.MIDDLE,
            y_align: St.Align.MIDDLE
        });

        this._tileContent = new St.BoxLayout({
            style_class: 'cbh-fluent-content',
            vertical: false
        });

        this._icon = new St.Icon({
            icon_name: 'edit-paste-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            style_class: 'system-status-icon cbh-panel-icon',
            icon_size: 16
        });

        this._panelLabel = new St.Label({
            text: '',
            style_class: 'cbh-panel-label',
            y_align: Clutter.ActorAlign.CENTER
        });
        this._panelLabel.hide();

        this._tileContent.add(this._icon, { y_align: St.Align.MIDDLE, y_fill: false });
        this._tileContent.add(this._panelLabel, { y_align: St.Align.MIDDLE, y_fill: false });
        this._tile.set_child(this._tileContent);
        this._slot.add(this._tile, { expand: true, x_fill: true, y_fill: true });
        this.actor.add(this._slot, { expand: true, x_fill: true, y_fill: true });

        // Slot pointer interactions (works identically whether docked or standalone)
        this._slot.connect('button-press-event', (_actor, event) => this._onSlotButtonPress(event));
        this._slot.connect('button-release-event', () => {
            this._slot.remove_style_class_name('cbh-pressed');
            return Clutter.EVENT_PROPAGATE;
        });
        this._slot.connect('leave-event', () => {
            this._slot.remove_style_class_name('cbh-pressed');
            return Clutter.EVENT_PROPAGATE;
        });

        // Attach tooltip directly to the slot so it follows the docked icon
        this.set_applet_tooltip('');
        this._slotTooltip = new Tooltips.PanelItemTooltip(
            { actor: this._slot, _applet: this },
            'Clipboard History',
            orientation
        );

        // Bind settings from settings-schema.json
        this.settings = new Settings.AppletSettings(this, metadata.uuid, instance_id);
        this.settings.bind('toggle-menu-keybinding', 'toggle_menu_keybinding', this._onKeybindingChanged.bind(this));
        this.settings.bind('max-history-size', 'max_history_size', this._onMaxSizeChanged.bind(this));
        this.settings.bind('entry-preview-length', 'entry_preview_length', this._rebuildMenuLists.bind(this));
        this.settings.bind('move-item-first', 'move_item_first');
        this.settings.bind('strip-whitespace', 'strip_whitespace');
        this.settings.bind('private-mode', 'private_mode', this._onPrivateModeChanged.bind(this));
        this.settings.bind('cache-only-favorites', 'cache_only_favorites', this._onCachePolicyChanged.bind(this));
        this.settings.bind('show-topbar-preview', 'show_topbar_preview', this._updatePanelDisplay.bind(this));
        this.settings.bind('notify-on-copy', 'notify_on_copy');

        // Initialize O(1) history store & replay append-only log
        this._store = new HistoryStore({
            maxSize: this.max_history_size,
            cacheOnlyFavorites: this.cache_only_favorites,
        });
        this._store.load();

        // Left-click popup menu anchored to this._slot (matches Fluent floating rounded flyout)
        this.menu = new Applet.AppletPopupMenu({ actor: this._slot, _applet: this }, orientation);
        this.menu.setCustomStyleClass('cbh-applet-menu');
        this._menuManager.addMenu(this.menu);
        this._buildMenu();

        // Anchor right-click context menu to this._slot as well
        this._applet_context_menu.sourceActor = this._slot;

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            this._slot.remove_style_class_name('cbh-pressed');
            if (isOpen) {
                this._slot.add_style_class_name('cbh-open');
                if (this._dockedHost)
                    this._dockedHost.closeMenus(this._slot);
                this._searchEntry.set_text('');
                this._rebuildMenuLists();
                if (this._focusIdleId > 0) {
                    GLib.source_remove(this._focusIdleId);
                    this._focusIdleId = 0;
                }
                this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._focusIdleId = 0;
                    if (this.menu && this.menu.isOpen) {
                        global.stage.set_key_focus(this._searchEntry);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                this._slot.remove_style_class_name('cbh-open');
            }
        });

        // Listen for Fluent Tray & Controls host docking / updates / theme changes
        this._fluentHostsChangedId = this._fluentReg.connect('hosts-changed', () => this._syncDockState());
        this._fluentHostUpdatedId = this._fluentReg.connect('host-updated', (_reg, host) => {
            if (host === this._dockedHost) {
                this._syncThemeFromHost();
                this._updateIconDimensions();
            }
        });
        this._fluentHostMenuId = this._fluentReg.connect('host-menu-opened', (_reg, host) => {
            if (host === this._dockedHost && this.menu && this.menu.isOpen) {
                this.menu.close(false);
            }
        });
        this._fluentExternalMenuId = this._fluentReg.connect('external-menu-opened', (_reg, host, source) => {
            if (host === this._dockedHost && source !== this._slot && this.menu && this.menu.isOpen) {
                this.menu.close(false);
            }
        });

        // Undock back into our own Cinnamon panel slot during Panel Edit Mode
        this._panelEditModeId = global.settings.connect('changed::panel-edit-mode', () => {
            this._onPanelEditModeChanged();
        });

        this._onKeybindingChanged();
        this._onPrivateModeChanged();
        this._updateIconDimensions();
        this._updatePanelDisplay();
        this._startClipboardMonitor();
    }

    // -------------------------------------------------------------------------
    // Fluent Tray & Controls Auto-Docking
    // -------------------------------------------------------------------------

    _getMonitorIndex() {
        if (this.panel && typeof this.panel.monitorIndex === 'number' && this.panel.monitorIndex >= 0) {
            return this.panel.monitorIndex;
        }
        return Main.layoutManager.primaryIndex || 0;
    }

    _getEffectiveOrientation() {
        return this._dockedHost ? this._dockedHost.getOrientation() : this._orientation;
    }

    _isVerticalPanel() {
        let orient = this._getEffectiveOrientation();
        return orient === St.Side.LEFT || orient === St.Side.RIGHT;
    }

    _syncDockState() {
        if (!this._slot || this._slot.is_finalized())
            return;

        let editMode = global.settings.get_boolean('panel-edit-mode');
        let targetHost = (!editMode && this.panel)
            ? this._fluentReg.getHostForMonitor(this._getMonitorIndex())
            : null;

        if (targetHost === this._dockedHost) {
            if (this._dockedHost) {
                this._syncThemeFromHost();
                this._updateIconDimensions();
            }
            return;
        }

        // Detach from previous host if any
        if (this._dockedHost) {
            this._dockedHost.detachWidget(this._slot);
            this._dockedHost = null;
        }

        if (targetHost && targetHost.attachWidget(this._slot)) {
            this._dockedHost = targetHost;
            this.actor.hide();
            this._syncThemeFromHost();
            this._syncOrientationClasses(targetHost.getOrientation());
        } else {
            // Standalone in our own Cinnamon panel slot
            let parent = this._slot.get_parent();
            if (parent && parent !== this.actor)
                parent.remove_child(this._slot);
            if (this._slot.get_parent() !== this.actor)
                this.actor.add(this._slot, { expand: true, x_fill: true, y_fill: true });
            this.actor.show();
            this._syncThemeStandalone();
            this._syncOrientationClasses(this._orientation);
        }

        this._slot.reactive = !editMode;
        this._updateIconDimensions();
        this._updatePanelDisplay();
    }

    _syncThemeFromHost() {
        if (!this._dockedHost || !this._slot || this._slot.is_finalized())
            return;
        this._applyPanelThemeClass(this._dockedHost.isDark());
    }

    _syncThemeStandalone() {
        if (!this._slot || this._slot.is_finalized())
            return;
        let isDark = true;
        try {
            let fg = this.actor.get_theme_node().get_foreground_color();
            if (fg && fg.alpha > 0) {
                let lum = 0.299 * fg.red + 0.587 * fg.green + 0.114 * fg.blue;
                isDark = lum >= 128;
            }
        } catch (_e) {
            // keep default dark
        }
        this._applyPanelThemeClass(isDark);
    }

    _applyPanelThemeClass(isDark) {
        this._isDark = Boolean(isDark);
        if (this._isDark) {
            this._slot.remove_style_class_name('cbh-panel-light');
            this._slot.add_style_class_name('cbh-panel-dark');
        } else {
            this._slot.remove_style_class_name('cbh-panel-dark');
            this._slot.add_style_class_name('cbh-panel-light');
        }
    }

    _syncOrientationClasses(orientation) {
        let vertical = (orientation === St.Side.LEFT || orientation === St.Side.RIGHT);
        if (this._slot && !this._slot.is_finalized()) {
            this._slot.set_vertical(vertical);
        }
        if (this._tile && !this._tile.is_finalized()) {
            this._tile.style_class = vertical ? 'cbh-fluent-tile-vertical' : 'cbh-fluent-tile';
        }
        if (this._slotTooltip) {
            this._slotTooltip.orientation = orientation;
        }
        if (this.menu) {
            this.menu.setOrientation(orientation);
        }
        if (this._applet_context_menu) {
            this._applet_context_menu.setOrientation(orientation);
        }
    }

    _onPanelEditModeChanged() {
        let editMode = global.settings.get_boolean('panel-edit-mode');
        if (editMode) {
            if (this.menu && this.menu.isOpen)
                this.menu.close(false);
            if (this._slot)
                this._slot.remove_style_class_name('cbh-pressed');
        }
        this._syncDockState();
    }

    _onSlotButtonPress(event) {
        if (global.settings.get_boolean('panel-edit-mode'))
            return Clutter.EVENT_PROPAGATE;

        if (this._slotTooltip)
            this._slotTooltip.hide();

        let button = event.get_button();
        if (button === 1) {
            this._slot.add_style_class_name('cbh-pressed');
            if (this._applet_context_menu && this._applet_context_menu.isOpen)
                this._applet_context_menu.close(false);
            this.menu.toggle();
            return Clutter.EVENT_STOP;
        }
        if (button === 3) {
            if (this.menu && this.menu.isOpen)
                this.menu.close(false);
            if (this._dockedHost)
                this._dockedHost.closeMenus(this._slot);
            if (this._applet_context_menu && this._applet_context_menu._getMenuItems().length > 0)
                this._applet_context_menu.toggle();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _updateIconDimensions() {
        if (!this._icon || this._icon.is_finalized())
            return;

        let baseSize = 16;
        if (this._dockedHost) {
            baseSize = this._dockedHost.getIconSize() || 16;
        } else if (this.panel) {
            let panelIconSize = this.getPanelIconSize(St.IconType.SYMBOLIC);
            if (panelIconSize && panelIconSize > 0)
                baseSize = panelIconSize;
        }
        this._icon.set_icon_size(baseSize);
    }

    // -------------------------------------------------------------------------
    // Popup Menu & Clipboard History UI
    // -------------------------------------------------------------------------

    _buildMenu() {
        // 1. Search bar
        const searchBox = new St.BoxLayout({ style_class: 'clipboard-history-search-box' });
        this._searchEntry = new St.Entry({
            name: 'clipboardHistorySearchEntry',
            style_class: 'clipboard-history-search-entry',
            hint_text: 'Type to search...',
            track_hover: true,
            can_focus: true,
            x_expand: true,
        });

        const clutterText = this._searchEntry.get_clutter_text();
        clutterText.connect('text-changed', () => {
            this._rebuildMenuLists();
        });
        clutterText.connect('key-press-event', (actor, event) => {
            const symbol = event.get_key_symbol();
            if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter) {
                if (this._visibleEntries.length > 0) {
                    this._selectEntry(this._visibleEntries[0]);
                    return Clutter.EVENT_STOP;
                }
            } else if (symbol === Clutter.KEY_Escape) {
                this.menu.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        searchBox.add_child(this._searchEntry);
        this.menu.box.add_child(searchBox);

        // 2. Scrollable history & favorites container
        this._scrollView = new St.ScrollView({
            style_class: 'clipboard-history-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });

        this._listBox = new St.BoxLayout({ vertical: true });
        this._favoritesSection = new PopupMenu.PopupMenuSection();
        this._historySection = new PopupMenu.PopupMenuSection();
        this._favoritesSeparator = new PopupMenu.PopupSeparatorMenuItem();

        this._listBox.add_child(this._favoritesSection.actor);
        this._listBox.add_child(this._favoritesSeparator.actor);
        this._listBox.add_child(this._historySection.actor);

        this._scrollView.add_actor(this._listBox);
        this.menu.box.add_child(this._scrollView);

        // 3. Footer controls
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._privateModeSwitch = new PopupMenu.PopupSwitchMenuItem('Private Mode', this.private_mode);
        this._privateModeSwitch.connect('toggled', (item, state) => {
            this.private_mode = state;
            this._onPrivateModeChanged();
        });
        this.menu.addMenuItem(this._privateModeSwitch);

        const clearItem = new PopupMenu.PopupIconMenuItem('Clear History', 'edit-clear-all-symbolic', St.IconType.SYMBOLIC);
        clearItem.connect('activate', () => {
            this._store.clear(false, true);
            this._updatePanelDisplay();
            this._rebuildMenuLists();
        });
        this.menu.addMenuItem(clearItem);

        const settingsItem = new PopupMenu.PopupIconMenuItem('Settings', 'preferences-system-symbolic', St.IconType.SYMBOLIC);
        settingsItem.connect('activate', () => {
            this.menu.close();
            this.configureApplet();
        });
        this.menu.addMenuItem(settingsItem);
    }

    _rebuildMenuLists() {
        this._favoritesSection.removeAll();
        this._historySection.removeAll();
        this._visibleEntries = [];

        const query = this._searchEntry ? this._searchEntry.get_text() : '';
        const matches = this._store.search(query);

        const favorites = [];
        const regular = [];
        for (let i = 0; i < matches.length; i++) {
            if (matches[i].favorite) {
                favorites.push(matches[i]);
            } else {
                regular.push(matches[i]);
            }
        }

        for (let i = 0; i < favorites.length; i++) {
            this._favoritesSection.addMenuItem(this._createEntryItem(favorites[i]));
            this._visibleEntries.push(favorites[i]);
        }

        for (let i = 0; i < regular.length; i++) {
            this._historySection.addMenuItem(this._createEntryItem(regular[i]));
            this._visibleEntries.push(regular[i]);
        }

        this._favoritesSeparator.actor.visible = favorites.length > 0 && regular.length > 0;

        if (this._visibleEntries.length === 0) {
            const emptyLabel = new St.Label({
                text: query ? 'No matching clipboard entries' : 'Clipboard history is empty',
                style_class: 'clipboard-history-empty-label',
            });
            const emptyItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
            emptyItem.addActor(emptyLabel);
            this._historySection.addMenuItem(emptyItem);
        }
    }

    _createEntryItem(entry) {
        const item = new PopupMenu.PopupBaseMenuItem();

        const preview = this._formatPreview(entry.text, this.entry_preview_length);
        const label = new St.Label({
            text: preview,
            style_class: 'clipboard-history-item-label',
            x_expand: true,
        });
        item.addActor(label, { expand: true });

        // Favorite toggle button
        const favIcon = new St.Icon({
            icon_name: entry.favorite ? 'starred-symbolic' : 'non-starred-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14,
            style_class: entry.favorite ? 'clipboard-history-favorite-icon' : '',
        });
        const favBtn = new St.Button({
            child: favIcon,
            style_class: 'clipboard-history-action-btn',
            can_focus: true,
        });
        favBtn.connect('clicked', () => {
            this._store.setFavorite(entry.id, !entry.favorite, true);
            this._rebuildMenuLists();
        });
        item.addActor(favBtn, { align: St.Align.END });

        // Delete button
        const delIcon = new St.Icon({
            icon_name: 'edit-delete-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14,
        });
        const delBtn = new St.Button({
            child: delIcon,
            style_class: 'clipboard-history-action-btn',
            can_focus: true,
        });
        delBtn.connect('clicked', () => {
            this._store.remove(entry.id, true);
            this._updatePanelDisplay();
            this._rebuildMenuLists();
        });
        item.addActor(delBtn, { align: St.Align.END });

        item.connect('activate', () => {
            this._selectEntry(entry);
        });

        return item;
    }

    _selectEntry(entry) {
        this._ignoreNextChange = true;
        this._lastClipboardText = entry.text;
        this._clipboard.set_text(St.ClipboardType.CLIPBOARD, entry.text);

        if (this.move_item_first) {
            this._store.touch(entry.id, true);
        }

        this._updatePanelDisplay();
        this.menu.close();

        if (this.notify_on_copy) {
            Main.notify('Clipboard History', 'Copied: ' + this._formatPreview(entry.text, 50));
        }
    }

    _formatPreview(text, maxLen) {
        const singleLine = text.replace(/\s+/g, ' ').trim();
        if (singleLine.length <= maxLen) return singleLine;
        return singleLine.slice(0, maxLen - 1) + '…';
    }

    _startClipboardMonitor() {
        // Prefer event-driven Meta.Selection monitoring if available in this Cinnamon version
        try {
            if (global.display && typeof global.display.get_selection === 'function') {
                const selection = global.display.get_selection();
                if (selection) {
                    this._selectionSignalId = selection.connect('owner-changed', (sel, selectionType) => {
                        if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD) {
                            this._checkClipboard();
                        }
                    });
                    return;
                }
            }
        } catch (e) {
            global.logWarning('Clipboard History: Meta.Selection unavailable, falling back to polling: ' + e);
        }

        // Lightweight polling fallback
        this._pollTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, () => {
            this._checkClipboard();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopClipboardMonitor() {
        if (this._selectionSignalId) {
            try {
                const selection = global.display.get_selection();
                if (selection) selection.disconnect(this._selectionSignalId);
            } catch (e) {
                // Ignore during teardown
            }
            this._selectionSignalId = 0;
        }
        if (this._pollTimeoutId) {
            GLib.source_remove(this._pollTimeoutId);
            this._pollTimeoutId = 0;
        }
    }

    _checkClipboard() {
        if (this.private_mode) return;

        this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (clipboard, text) => {
            if (!text) return;

            const normalized = this.strip_whitespace ? text.trim() : text;
            if (!normalized) return;

            if (this._ignoreNextChange) {
                this._ignoreNextChange = false;
                if (normalized === this._lastClipboardText) return;
            }

            if (normalized === this._lastClipboardText) return;
            this._lastClipboardText = normalized;

            this._store.add(normalized, true);
            this._updatePanelDisplay();
            if (this.menu && this.menu.isOpen) {
                this._rebuildMenuLists();
            }
        });
    }

    _updatePanelDisplay() {
        if (!this._panelLabel || this._panelLabel.is_finalized())
            return;

        if (this.show_topbar_preview && !this._isVerticalPanel()) {
            const all = this._store.getAll();
            if (all.length > 0) {
                this._panelLabel.set_text(this._formatPreview(all[0].text, 24));
                this._panelLabel.show();
                return;
            }
        }
        this._panelLabel.set_text('');
        this._panelLabel.hide();
    }

    _onKeybindingChanged() {
        Main.keybindingManager.removeHotKey(KEYBINDING_ID);
        if (this.toggle_menu_keybinding) {
            Main.keybindingManager.addHotKey(
                KEYBINDING_ID,
                this.toggle_menu_keybinding,
                () => this.menu.toggle()
            );
        }
    }

    _onMaxSizeChanged() {
        if (this._store) {
            this._store.setMaxSize(this.max_history_size);
            if (this.menu && this.menu.isOpen) {
                this._rebuildMenuLists();
            }
        }
    }

    _onCachePolicyChanged() {
        if (this._store) {
            this._store.setCacheOnlyFavorites(this.cache_only_favorites);
        }
    }

    _onPrivateModeChanged() {
        if (this._privateModeSwitch) {
            this._privateModeSwitch.setToggleState(this.private_mode);
        }
        if (this.private_mode) {
            if (this._slot && !this._slot.is_finalized())
                this._slot.add_style_class_name('clipboard-history-private-panel');
            if (this._slotTooltip)
                this._slotTooltip.set_text('Clipboard History (Private Mode)');
        } else {
            if (this._slot && !this._slot.is_finalized())
                this._slot.remove_style_class_name('clipboard-history-private-panel');
            if (this._slotTooltip)
                this._slotTooltip.set_text('Clipboard History');
        }
    }

    // -------------------------------------------------------------------------
    // Applet Lifecycle Callbacks
    // -------------------------------------------------------------------------

    on_applet_clicked(_event) {
        // Clicks are handled directly on this._slot so docked & standalone behave identically
    }

    on_applet_added_to_panel() {
        this._syncDockState();
        this._updateIconDimensions();
        this._updatePanelDisplay();
    }

    on_orientation_changed(orientation) {
        this._orientation = orientation;
        if (!this._dockedHost) {
            this._syncOrientationClasses(orientation);
        }
        this._updateIconDimensions();
        this._updatePanelDisplay();
    }

    on_panel_height_changed() {
        this._updateIconDimensions();
    }

    on_panel_icon_size_changed(_size) {
        this._updateIconDimensions();
    }

    on_applet_removed_from_panel() {
        this._stopClipboardMonitor();
        Main.keybindingManager.removeHotKey(KEYBINDING_ID);

        if (this._focusIdleId > 0) {
            GLib.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }

        // Detach cleanly from Fluent Tray & Controls before destroying our slot
        if (this._dockedHost) {
            this._dockedHost.detachWidget(this._slot);
            this._dockedHost = null;
        }

        if (this._panelEditModeId > 0) {
            try { global.settings.disconnect(this._panelEditModeId); } catch (_e) {}
            this._panelEditModeId = 0;
        }

        if (this._fluentReg) {
            if (this._fluentHostsChangedId > 0) {
                this._fluentReg.disconnect(this._fluentHostsChangedId);
                this._fluentHostsChangedId = 0;
            }
            if (this._fluentHostUpdatedId > 0) {
                this._fluentReg.disconnect(this._fluentHostUpdatedId);
                this._fluentHostUpdatedId = 0;
            }
            if (this._fluentHostMenuId > 0) {
                this._fluentReg.disconnect(this._fluentHostMenuId);
                this._fluentHostMenuId = 0;
            }
            if (this._fluentExternalMenuId > 0) {
                this._fluentReg.disconnect(this._fluentExternalMenuId);
                this._fluentExternalMenuId = 0;
            }
        }

        if (this._slotTooltip) {
            try { this._slotTooltip.destroy(); } catch (_e) {}
            this._slotTooltip = null;
        }

        if (this.menu) {
            this._menuManager.removeMenu(this.menu);
            this.menu.destroy();
            this.menu = null;
        }

        if (this._slot && !this._slot.is_finalized()) {
            this._slot.destroy();
            this._slot = null;
        }

        if (this.settings) {
            this.settings.finalize();
        }
    }
}

function main(metadata, orientation, panel_height, instance_id) {
    return new ClipboardHistoryApplet(metadata, orientation, panel_height, instance_id);
}
