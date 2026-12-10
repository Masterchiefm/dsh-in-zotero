// dsh-in-zotero — the DSH session surface. THREE hosts share ONE live dsh
// web page:
//
//  - a floating panel over the library (default). Its narrow width makes the
//    dsh UI auto-collapse its session sidebar (< 1024px), leaving the chat
//    front and centre; the sidebar re-opens as a drawer inside the page.
//  - a full Zotero tab ("切换为标签页" in the panel header, and back again).
//  - the item pane's details column ("切换到详情栏", panel header): a custom
//    section (Zotero.ItemPaneManager.registerSection, paneID 'dsh-chat')
//    rendered by EVERY <item-details> instance — the library item pane and
//    each reader tab's context pane — so the chat follows the active view.
//    The section stays hidden until the section host is active.
//
// The embedded page is fully loaded at most ONCE per sidecar run: the first
// load uses a cookie-authenticated bare URL (no ?token → no redirect → no
// dropped fragment), and every later session switch is a hash-only navigation
// (same-document, no "Loading plugins" splash again). Switching hosts swaps
// the browser contents (browser.swapBrowsers), never reloading the page — a
// live browser must NEVER be reparented in the DOM (that reloads it), which
// is why each section dock builds a fresh browser and swaps the page into it.
// Closing the panel merely hides it — the page and the sidecar stay warm, so
// re-opening is instant.
//
// Two entry modes mirror the two wake buttons:
//  - 'list'   (items toolbar): every open binds a brand-new dsh session;
//  - 'reader' (reader toolbar): each article keeps ONE bound session — reopen
//    returns to it; creating a new session here rebinds the article.
//
// While the surface is on screen it FOLLOWS the active Zotero tab (Notifier
// 'select' events): selecting a reader tab shows that article's bound session
// (silently creating + binding one when absent), selecting the library tab
// keeps the current conversation but re-targets the guidance context to list
// mode. Tab-following is silent — no rebinding toasts.

DSH.SessionWindow = (() => {
	const { log, prefGet, prefSet, prefGetJSON, prefSetJSON, toast } = DSH.Util;

	const TAB_TYPE = 'dsh-session';
	const PANEL_HOST_ID = 'dsh-panel-host';
	const SECTION_PANE_ID = 'dsh-chat'; // item-pane custom section (details pane)
	const PANEL_MIN = { width: 360, height: 320 };
	const PANEL_DEFAULT = { width: 460, height: 560 };

	const state = {
		window: null, // the main window owning everything
		host: null, // 'panel' | 'tab' | 'section' | null (hidden — page kept alive)
		lastHost: null, // last non-hidden host — surface() prefers it when host is null
		panel: null, // { root(host box), box(panel vbox), strip, browser, grip }
		tab: null, // { id, strip, browser }
		section: null, // { pkg(vbox), browser, strip } — docked in the active section body
		browser: null, // the browser element currently holding the live page
		strips: [], // every strip (panel + tab + section) — refreshed together
		current: null, // { mode, itemID, sessionId }
		observeTimer: null,
		navigating: false,
		collapsed: false,
		suppressFollow: false, // true while a host switch is rearranging tabs
		sectionDocking: false, // true while a section dock is polling for its target
		pendingHost: null, // 'section' while a section switch is mid-dock
		sectionSeq: 0, // bump on every dock attempt — stale docks self-abandon
		hostSeq: 0, // bump on every setHost — stale async switch bodies self-abandon
		followSeq: 0, // bump on every tab-follow — stale follows self-abandon
		navSeq: 0, // bump on every navigateToSession — stale navigations abort
		collectionSig: '', // last-pushed collection tree position (JSON sig)
	};

	// --- bindings -------------------------------------------------------------

	function bindings() {
		return prefGetJSON('bindings', {});
	}

	function getBinding(itemID) {
		return bindings()[String(itemID)] ?? null;
	}

	function setBinding(itemID, sessionId) {
		const map = bindings();
		if (sessionId) map[String(itemID)] = sessionId;
		else delete map[String(itemID)];
		prefSetJSON('bindings', map);
	}

	function itemTitle(itemID) {
		try {
			const item = Zotero.Items.get(itemID);
			if (!item?.id) return '';
			if (item.isAttachment()) {
				const parent = item.parentItemID ? Zotero.Items.get(item.parentItemID) : null;
				return parent?.getDisplayTitle?.() ?? item.getField('title') ?? '';
			}
			return item.getDisplayTitle?.() ?? '';
		}
		catch (e) {
			return '';
		}
	}

	/** What the collection tree currently points at, as the user browses the
	 * library tab — a category path for real collections ("A / B / 子分类"),
	 * plus the view kind for library roots / saved searches / trash. Pushed
	 * with the session context so the guidance knows WHERE the user is (the
	 * next task may or may not target that category — the agent decides).
	 * `collectionsView` is this Zotero's name for the tree; `collectionTree`
	 * is the newer spelling — accept both. */
	function collectionContext() {
		try {
			const win = state.window ?? Zotero.getMainWindow();
			const pane = win?.ZoteroPane;
			const tree = pane?.collectionTree ?? pane?.collectionsView;
			if (!tree || typeof tree.getSelectedRows !== 'function') return undefined;
			const row = tree.getSelectedRows()[0];
			if (!row) return undefined;
			const type = String(row.type ?? '');
			const ref = row.ref;
			if (type === 'collection' && ref?.id) {
				const parts = [];
				let col = ref;
				for (let guard = 0; col?.id && guard < 32; guard++) {
					parts.unshift(String(col.name ?? ''));
					col = col.parentID ? Zotero.Collections.get(col.parentID) : null;
				}
				return { type: 'collection', id: ref.id, name: String(ref.name ?? ''), path: parts.join(' / ') };
			}
			if (type === 'search' && ref?.id) {
				return { type: 'search', id: ref.id, name: String(ref.name ?? ''), path: String(ref.name ?? '') };
			}
			if (type === 'library' || type === 'group') {
				let name = '';
				try { name = String(Zotero.Libraries.getName(ref?.libraryID) ?? ''); } catch (e) { /* cosmetic */ }
				return { type, name, path: name };
			}
			if (type === 'trash') return { type: 'trash', path: '回收站' };
			if (type === 'feeds') return { type: 'feeds', path: '订阅源' };
			return { type, path: '' };
		}
		catch (e) {
			return undefined;
		}
	}

	/** Lightweight metadata snapshot of the article (itemType/creators/date/
	 * DOI/abstract excerpt) for the injected system-prompt context. */
	function itemMeta(itemID) {
		try {
			const item = Zotero.Items.get(itemID);
			if (!item?.id) return undefined;
			const target = item.isAttachment() && item.parentItemID
				? Zotero.Items.get(item.parentItemID)
				: item;
			if (!target?.id) return undefined;
			const meta = {};
			try { meta.itemType = Zotero.ItemTypes.getName(target.itemTypeID); } catch (e) { /* cosmetic */ }
			const doi = target.getField?.('DOI');
			if (doi) meta.DOI = String(doi);
			const date = String(target.getField?.('date') ?? '').trim();
			if (date) meta.date = date;
			const names = (target.getCreators?.() ?? [])
				.slice(0, 8)
				.map(c => c?.name || [c?.firstName, c?.lastName].filter(Boolean).join(' '))
				.filter(Boolean);
			if (names.length) meta.creators = names;
			const abstract = String(target.getField?.('abstractNote') ?? '').trim();
			if (abstract) meta.abstract = abstract.slice(0, 500);
			return Object.keys(meta).length ? meta : undefined;
		}
		catch (e) {
			return undefined;
		}
	}

	// --- session ops (via the bridge plugin inside the sidecar) ----------------

	/** Load a URL into the live browser. Always goes through the explicit
	 * navigation APIs — never the src attribute, whose change forces a full
	 * load (fragment-only switches must stay same-document). */
	function loadBrowser(url, { fragmentOnly = false } = {}) {
		const browser = state.browser;
		if (!browser) return;
		const triggeringPrincipal = Services.scriptSecurityManager.getSystemPrincipal();
		try {
			// Gecko 128+ element API
			browser.fixupAndLoadURIString(url, { triggeringPrincipal });
		}
		catch (e) {
			try {
				// Legacy 5-arg nsIWebNavigation form
				browser.webNavigation.loadURI(
					url,
					Components.interfaces.nsIWebNavigation.LOAD_FLAGS_NONE,
					null, null, null
				);
			}
			catch (e2) {
				log(`loadURI failed: ${e2?.message ?? e2}`);
			}
		}
	}

	function stripHash(spec) {
		return String(spec ?? '').replace(/#.*$/, '');
	}

	async function createSession(title) {
		const result = await DSH.Sidecar.plugin('session.create', { title });
		return result.sessionId;
	}

	async function resolveSession(sessionId) {
		if (!sessionId) return false;
		try {
			const result = await DSH.Sidecar.plugin('session.resolve', { sessionId });
			return result.alive === true;
		}
		catch (e) {
			return false;
		}
	}

	async function listSessions() {
		const result = await DSH.Sidecar.plugin('session.list', {});
		return result.items ?? [];
	}

	function degraded() {
		return DSH.Sidecar.state.bridgeOk === false;
	}

	/** Friendly dropdown label — never a raw session id (dsh leaves freshly
	 * created sessions untitled until its title service names them). */
	function sessionLabel(session) {
		const title = String(session?.title ?? '').trim();
		if (title) return title;
		try {
			const d = new Date(Number(session?.updatedAt) || Date.now());
			const two = (n) => String(n).padStart(2, '0');
			return `未命名会话 ${d.getMonth() + 1}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
		}
		catch (e) {
			return '未命名会话';
		}
	}

	// --- strip (shared by both hosts) -------------------------------------------

	/**
	 * @param {'panel'|'tab'|'section'} kind — the panel strip adds
	 * collapse/settings/close and doubles as the drag handle (buttons opt out
	 * via cursor + drag guard); the tab strip carries the back-switch as an
	 * icon pinned to the far right; the section strip is a slim two-row
	 * header inside the details-pane section body (no icon/title — the
	 * section header is Zotero's own).
	 */
	function makeStrip(win, kind) {
		const doc = win.document;
		const section = kind === 'section';
		const root = doc.createXULElement(section ? 'vbox' : 'hbox');
		root.setAttribute('class', `dsh-strip${section ? ' dsh-strip-section' : ''}`);
		if (!section) root.setAttribute('align', 'center');
		// Row container for the section variant; the root itself for the rest.
		const row = section ? (() => {
			const r = doc.createXULElement('hbox');
			r.setAttribute('align', 'center');
			root.appendChild(r);
			return r;
		})() : root;

		const icon = doc.createElement('image');
		icon.setAttribute('class', 'dsh-strip-icon');
		icon.setAttribute('src', 'chrome://dsh-in-zotero/content/icons/icon.svg');

		const label = doc.createElement('label');
		label.setAttribute('class', 'dsh-strip-title');
		label.setAttribute('value', 'DSH');

		const selector = doc.createXULElement('menulist');
		selector.setAttribute('class', 'dsh-session-select');
		selector.setAttribute('flex', '1');
		const popup = doc.createXULElement('menupopup');
		selector.appendChild(popup);
		selector.addEventListener('command', () => {
			const sessionId = selector.value;
			if (sessionId && sessionId !== state.current?.sessionId) {
				void switchSession(sessionId);
			}
		});

		const newButton = doc.createXULElement('toolbarbutton');
		newButton.setAttribute('label', kind === 'panel' || section ? '新建' : '新建会话');
		newButton.setAttribute('class', 'dsh-strip-button dsh-new-session');
		newButton.setAttribute('tooltiptext', '新建会话');
		newButton.addEventListener('command', () => void newSessionForCurrentMode());

		const hostButton = doc.createXULElement('toolbarbutton');
		if (kind === 'panel') {
			// Icon-only (window-maximize glyph, styled in dsh.css).
			hostButton.setAttribute('tooltiptext', '切换为完整标签页（会话不中断）');
			hostButton.addEventListener('command', () => setHost('tab'));
		}
		else {
			// Icon-only too (window-restore glyph): the label wasted prime strip
			// space — the button now sits alone at the strip's right edge.
			hostButton.setAttribute('tooltiptext', '切换回悬浮窗（会话不中断）');
			hostButton.addEventListener('command', () => setHost('panel'));
		}
		hostButton.setAttribute('class', 'dsh-strip-button dsh-host-switch');

		const status = doc.createElement('label');
		status.setAttribute('class', 'dsh-strip-status');
		status.setAttribute('value', '');
		status.setAttribute('crop', 'end');
		status.setAttribute('flex', kind === 'panel' || section ? '0' : '1');
		if (section) status.hidden = true; // two-row variant: shown only when there is news

		const strip = { kind, root, selector, popup, status, newButton };
		if (kind === 'panel') {
			const settings = doc.createXULElement('toolbarbutton');
			settings.setAttribute('label', '设置');
			settings.setAttribute('class', 'dsh-strip-button dsh-settings');
			settings.setAttribute('tooltiptext', '打开 dsh-in-zotero 设置（dsh 来源、翻译等）');
			settings.addEventListener('command', () => DSH.UI.openSettings());

			const collapse = doc.createXULElement('toolbarbutton');
			collapse.setAttribute('class', 'dsh-strip-button dsh-collapse');
			collapse.setAttribute('tooltiptext', '收起为一条');
			collapse.addEventListener('command', () => toggleCollapse());

			const sectionSwitch = doc.createXULElement('toolbarbutton');
			sectionSwitch.setAttribute('class', 'dsh-strip-button dsh-section-switch');
			sectionSwitch.setAttribute('tooltiptext', '切换到右侧详情栏显示（会话不中断）');
			sectionSwitch.addEventListener('command', () => setHost('section'));

			const close = doc.createXULElement('toolbarbutton');
			close.setAttribute('class', 'dsh-strip-button dsh-close');
			close.setAttribute('tooltiptext', '关闭悬浮窗（dsh 继续在后台运行）');
			close.addEventListener('command', () => setHost(null));

			// Panel order: 新建 设置 折叠 标签页(icon) 详情栏(icon) 关闭
			root.append(icon, label, selector, newButton, settings, collapse, hostButton, sectionSwitch, close);
			root.addEventListener('mousedown', (event) => startPanelDrag(event));
			root.appendChild(status);
		}
		else if (section) {
			// Section order: selector stretches, 新建 + 回悬浮窗(icon) follow.
			row.append(selector, newButton, hostButton);
			root.appendChild(status);
		}
		else {
			// Tab order: selector stretches, status soaks up the slack, and the
			// restore icon lands last — visually pinned to the top-right corner.
			root.append(icon, label, selector, newButton, status);
			root.appendChild(hostButton);
		}

		state.strips.push(strip);
		return strip;
	}

	function makeBrowser(win) {
		// Zotero refuses to load http(s) into IN-PROCESS main-window browsers
		// (silent no-op), but a REMOTE browser (web content process) loads it
		// like a normal web tab. Control then goes through messageManager.
		const browser = win.document.createXULElement('browser');
		browser.setAttribute('flex', '1');
		browser.setAttribute('type', 'content');
		browser.setAttribute('class', 'dsh-session-browser');
		browser.setAttribute('remote', 'true');
		browser.setAttribute('maychangeremoteness', 'true');
		browser.setAttribute('disablehistory', 'true');
		return browser;
	}

	// --- floating panel -----------------------------------------------------------

	function panelBoxPref() {
		return prefGetJSON('panelBox', {});
	}

	function currentBox() {
		const root = state.panel?.root;
		const win = state.window;
		const saved = panelBoxPref();
		const width = Math.max(PANEL_MIN.width, Math.min(Number(saved.width) || PANEL_DEFAULT.width, win?.innerWidth ?? PANEL_DEFAULT.width));
		const height = Math.max(PANEL_MIN.height, Math.min(Number(saved.height) || PANEL_DEFAULT.height, win?.innerHeight ?? PANEL_DEFAULT.height));
		let left = Number(saved.left);
		let top = Number(saved.top);
		if (!Number.isFinite(left) || !Number.isFinite(top) || !root) {
			// Default: bottom-right corner of the library window.
			left = Math.max(8, (win?.innerWidth ?? width) - width - 16);
			top = Math.max(8, (win?.innerHeight ?? height) - height - 16);
		}
		return { left, top, width, height };
	}

	function clampBox(box) {
		const win = state.window;
		if (!win) return box;
		const maxX = Math.max(8, win.innerWidth - 80);
		const maxY = Math.max(8, win.innerHeight - 60);
		return {
			left: Math.min(Math.max(box.left, 80 - box.width), maxX),
			top: Math.min(Math.max(box.top, 0), maxY),
			width: Math.min(Math.max(box.width, PANEL_MIN.width), win.innerWidth),
			height: Math.min(Math.max(box.height, PANEL_MIN.height), win.innerHeight),
		};
	}

	function applyBox(box) {
		const root = state.panel?.root;
		if (!root) return;
		root.style.left = `${box.left}px`;
		root.style.top = `${box.top}px`;
		root.style.width = `${box.width}px`;
		root.style.height = `${box.height}px`;
	}

	/** applyBox minus the height write while collapsed — a collapsed panel's
	 * height is auto until re-expanded, and setting it would un-collapse it. */
	function placePanel(box) {
		const root = state.panel?.root;
		if (!root) return;
		root.style.left = `${box.left}px`;
		root.style.top = `${box.top}px`;
		root.style.width = `${box.width}px`;
		if (!state.collapsed) root.style.height = `${box.height}px`;
	}

	/** Over half the panel outside the window? Snap it fully inside against
	 * the NEAREST edge (right/left, bottom/top). A position saved while the
	 * window was maximized (panel flush right) survives the window being
	 * restored smaller as an 80px sliver otherwise — clampBox deliberately
	 * allows mostly-offscreen parking during drags, so it can't fix this. */
	function snapBoxInside(box) {
		const win = state.window;
		if (!win) return box;
		const MARGIN = 16;
		const W = win.innerWidth;
		const H = win.innerHeight;
		const width = Math.max(PANEL_MIN.width, Math.min(box.width, W - 2 * MARGIN));
		const height = Math.max(PANEL_MIN.height, Math.min(box.height, H - 2 * MARGIN));
		let { left, top } = box;
		if (Math.min(left + width, W) - Math.max(left, 0) < width / 2) {
			// Panel centre right of the window centre → hug the right edge.
			left = (left + width / 2 >= W / 2) ? W - width - MARGIN : MARGIN;
		}
		if (Math.min(top + height, H) - Math.max(top, 0) < height / 2) {
			top = (top + height / 2 >= H / 2) ? H - height - MARGIN : MARGIN;
		}
		return { left, top, width, height };
	}

	/** Re-place the panel from its saved box: clamped to the window, and when
	 * more than half of it would sit outside, snapped fully inside against the
	 * nearest edge. Persists the moved position so the fix survives restarts. */
	function repositionPanel() {
		const before = currentBox();
		const after = clampBox(snapBoxInside(before));
		placePanel(after);
		if (!state.collapsed
			&& (before.left !== after.left || before.top !== after.top)) {
			saveBox();
		}
	}

	function saveBox() {
		const root = state.panel?.root;
		if (!root) return;
		prefSetJSON('panelBox', {
			left: parseFloat(root.style.left) || 0,
			top: parseFloat(root.style.top) || 0,
			width: parseFloat(root.style.width) || PANEL_DEFAULT.width,
			height: parseFloat(root.style.height) || PANEL_DEFAULT.height,
		});
	}

	/** Dragging the panel by its strip (buttons/menulist excluded). Non-passive
	 * + preventDefault: when the panel is parked at the window top the strip
	 * overlaps Zotero's custom-titlebar drag rows (#tab-bar-container is a
	 * full-width -moz-window-dragging:drag region), whose default mousedown
	 * starts a native window move loop that steals the whole gesture. */
	function startPanelDrag(event) {
		if (event.button !== 0) return;
		const target = event.target;
		if (target.closest && target.closest('button, toolbarbutton, menulist, menu, menuitem')) return;
		event.preventDefault();
		const win = state.window;
		const root = state.panel?.root;
		if (!win || !root) return;
		const rect = root.getBoundingClientRect();
		const grabX = event.clientX - rect.left;
		const grabY = event.clientY - rect.top;
		const move = (ev) => {
			applyBox(clampBox({
				left: ev.clientX - grabX,
				top: ev.clientY - grabY,
				width: rect.width,
				height: state.collapsed ? PANEL_MIN.height : rect.height,
			}));
		};
		const up = () => {
			win.removeEventListener('mousemove', move, true);
			win.removeEventListener('mouseup', up, true);
			saveBox();
		};
		win.addEventListener('mousemove', move, true);
		win.addEventListener('mouseup', up, true);
	}

	/** 8-direction resize: the styled grip is the SE corner; .dsh-panel-handle
	 * elements cover every other edge/corner (styles in dsh.css). The anchor is
	 * the opposite edge/corner of the gesture direction. */
	function startPanelResize(event, dir = 'se') {
		if (event.button !== 0) return;
		const win = state.window;
		const root = state.panel?.root;
		if (!win || !root) return;
		event.preventDefault();
		const rect = root.getBoundingClientRect();
		const startX = event.clientX;
		const startY = event.clientY;
		const collapsed = state.collapsed;
		const move = (ev) => {
			applyBox(resizeBox(rect, dir, ev.clientX - startX, ev.clientY - startY, collapsed));
		};
		const up = () => {
			win.removeEventListener('mousemove', move, true);
			win.removeEventListener('mouseup', up, true);
			saveBox();
		};
		win.addEventListener('mousemove', move, true);
		win.addEventListener('mouseup', up, true);
	}

	/** Candidate box for one resize gesture, clamped to the panel minimums and
	 * the window (a collapsed panel ignores vertical resize — its height is
	 * auto until re-expanded). */
	function resizeBox(rect, dir, dx, dy, collapsed) {
		const win = state.window;
		const W = Math.max(win?.innerWidth ?? 0, PANEL_MIN.width);
		const H = Math.max(win?.innerHeight ?? 0, PANEL_MIN.height);
		const right = rect.left + rect.width;
		const bottom = rect.top + rect.height;
		let left = rect.left;
		let top = rect.top;
		let width = rect.width;
		let height = rect.height;
		if (dir.includes('e')) {
			width = Math.min(Math.max(width + dx, PANEL_MIN.width), W - left);
		}
		if (dir.includes('w')) {
			width = Math.min(Math.max(width - dx, PANEL_MIN.width), right);
			left = right - width;
		}
		if (!collapsed) {
			if (dir.includes('s')) {
				height = Math.min(Math.max(height + dy, PANEL_MIN.height), H - top);
			}
			if (dir.includes('n')) {
				height = Math.min(Math.max(height - dy, PANEL_MIN.height), bottom);
				top = bottom - height;
			}
		}
		return clampBox({ left, top, width, height });
	}

	function toggleCollapse() {
		state.collapsed = !state.collapsed;
		const panel = state.panel;
		if (!panel) return;
		panel.root.setAttribute('data-collapsed', state.collapsed ? 'true' : 'false');
		// The strip keeps its single button while collapsed — only its glyph
		// (CSS: − → downward chevron) and hint flip to advertise re-expansion.
		panel.strip.root.querySelector('.dsh-collapse')
			?.setAttribute('tooltiptext', state.collapsed ? '展开（恢复悬浮窗）' : '收起为一条');
		if (state.collapsed) {
			panel.root.style.removeProperty('height');
		}
		else {
			const box = currentBox();
			panel.root.style.height = `${box.height}px`;
		}
	}

	function ensurePanel(win) {
		if (state.panel) return state.panel;
		wireTabFollowing();
		const doc = win.document;
		const root = doc.createXULElement('vbox');
		root.id = PANEL_HOST_ID;
		root.setAttribute('class', 'dsh-panel-host');
		const box = doc.createXULElement('vbox');
		box.setAttribute('class', 'dsh-panel');
		box.setAttribute('flex', '1');
		const strip = makeStrip(win, 'panel');
		const browser = makeBrowser(win);
		const grip = doc.createXULElement('hbox');
		grip.setAttribute('class', 'dsh-panel-grip');
		grip.addEventListener('mousedown', (event) => startPanelResize(event, 'se'));
		box.append(strip.root, browser);
		root.append(box, grip);
		// Edge + corner resize handles; the grip above already covers 'se'.
		// Vertical directions are marked so they can be hidden while collapsed.
		for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'sw']) {
			const handle = doc.createXULElement('hbox');
			const vert = dir.includes('n') || dir.includes('s') ? ' dsh-handle-vert' : '';
			handle.setAttribute('class', `dsh-panel-handle dsh-handle-${dir}${vert}`);
			handle.addEventListener('mousedown', (event) => startPanelResize(event, dir));
			root.appendChild(handle);
		}
		doc.documentElement.appendChild(root);
		state.panel = { root, box, strip, browser, grip };
		state.browser = state.browser ?? browser;
		root.setAttribute('hidden', 'true');
		root.style.display = 'none'; // see hidePanel: display beats the UA [hidden] rule
		root.setAttribute('data-collapsed', 'false');
		applyBox(clampBox(currentBox()));
		// Keep the panel on screen when the window shrinks — including the
		// maximized-then-restored case, where the saved position leaves most
		// of the panel outside and snapBoxInside pulls it back in.
		win.addEventListener('resize', () => {
			if (!state.panel || root.getAttribute('hidden') === 'true') return;
			repositionPanel();
		});
		return state.panel;
	}

	function showPanel() {
		const panel = state.panel;
		if (!panel) return;
		// Offscreen guard before revealing: a position saved in a bigger window
		// (e.g. maximized, panel flush against its right edge) can leave most
		// of the panel outside the current, smaller one — snap it inside first.
		repositionPanel();
		panel.root.removeAttribute('hidden');
		// Toggle display explicitly: the UA sheet's [hidden]{display:none} loses
		// to our own `.dsh-panel-host { display: flex }` (author > UA), so the
		// attribute alone never visually hid the panel.
		panel.root.style.display = 'flex';
	}

	function hidePanel() {
		const panel = state.panel;
		if (!panel) return;
		panel.root.setAttribute('hidden', 'true');
		panel.root.style.display = 'none';
	}

	// --- tab -------------------------------------------------------------------

	function ensureTab(win) {
		// Zotero persists tab types and, on restart, calls the restoreState hook
		// of each tab's content type — a missing hook makes restoreState throw
		// (destructuring undefined). parseTabType maps 'dsh-session' → 'dsh';
		// register a no-op so restarts stay clean. Our tab simply doesn't
		// re-open (the wake buttons bring it back in one click).
		try {
			const hooks = win.Zotero_Tabs.tabHooks;
			if (hooks && !hooks.restoreState) hooks.restoreState = {};
			if (hooks?.restoreState && !hooks.restoreState.dsh) {
				hooks.restoreState.dsh = async () => ({ itemID: null });
			}
		}
		catch (e) {
			log('restoreState hook registration failed', e?.message ?? e);
		}
		// Keep the tab out of the saved session: Zotero re-serializes every tab
		// via Zotero_Tabs.getState() on save, and an unknown tab type makes the
		// NEXT startup's restoreState throw (caught, but noisy and it aborts
		// restoring tabs after ours). Filter our type out at the source.
		const tabs = win.Zotero_Tabs;
		if (tabs && !tabs.__dshGetStatePatched) {
			const original = tabs.getState.bind(tabs);
			tabs.getState = () => original().filter(
				(tab) => tab.type !== TAB_TYPE && tab.type !== `${TAB_TYPE}-unloaded`
			);
			tabs.__dshGetStatePatched = true;
		}
		if (state.tab) return state.tab;
		const { id, container } = win.Zotero_Tabs.add({
			type: TAB_TYPE,
			title: 'DSH 会话',
			data: {},
			select: true,
			onClose: () => onTabClosed(),
		});
		const vbox = win.document.createXULElement('vbox');
		vbox.setAttribute('flex', '1');
		vbox.setAttribute('class', 'dsh-session-root');
		const strip = makeStrip(win, 'tab');
		const browser = makeBrowser(win);
		vbox.append(strip.root, browser);
		container.appendChild(vbox);
		state.tab = { id, strip, browser };
		return state.tab;
	}

	/** Zotero_Tabs.close calls onClose synchronously and removes the container
	 * in a later timeout — the browser elements are still alive here, so the
	 * live page can be swapped out before the tab dies. */
	function onTabClosed() {
		const tab = state.tab;
		state.tab = null;
		state.strips = state.strips.filter(s => s !== tab?.strip);
		if (state.browser === tab?.browser) {
			// The user closed the tab while the page lived in it — carry the
			// page back into the panel browser (shown briefly to RECEIVE the
			// swap — layers swapped into a hidden browser never repaint — then
			// re-hidden; the swap itself completed while visible).
			const panel = ensurePanel(state.window);
			showPanel();
			moveLiveSession(panel.browser);
			hidePanel();
			if (state.host === 'tab') state.host = null;
		}
	}

	function closeTabIfAny() {
		if (!state.tab || !state.window) return;
		try {
			state.window.Zotero_Tabs.close(state.tab.id);
		}
		catch (e) {
			log('tab close failed', e?.message ?? e);
		}
	}

	// --- details-pane section host (详情栏) --------------------------------------
	//
	// A custom item-pane section (paneID 'dsh-chat') is rendered by every
	// <item-details> instance Zotero creates — the library pane AND each reader
	// tab's context pane. Only the ACTIVE instance's body hosts the live page:
	// docking builds a fresh browser there and swaps the page into it, so the
	// live browser element is never reparented (that would reload it).

	function sectionSupported() {
		return typeof Zotero.ItemPaneManager?.registerSection === 'function';
	}

	/** The data-pane value Zotero actually stamps on our section elements:
	 * registerSection NAMESPACES the paneID with the plugin id (observed:
	 * `dsh-in-zotero\@dsh\.local-dsh-chat`), and itemDetails renders exactly
	 * that value into data-pane. DOM lookups must use the registered value —
	 * never the raw constant. */
	function sectionPaneAttr() {
		return ensureSectionRegistered.id || SECTION_PANE_ID;
	}

	/** All rendered section elements (any item pane instance). */
	function sectionElements() {
		const win = state.window ?? Zotero.getMainWindow();
		if (!win) return [];
		const pane = sectionPaneAttr();
		return [...win.document.querySelectorAll('item-pane-custom-section')]
			.filter(el => el.dataset.pane === pane);
	}

	/** Register once at startup. Hidden by default (setEnabled in
	 * onItemChange); appears in the details column only while the section
	 * host is active. The section header/sidenav labels come from
	 * locale/<lang>/dsh-in-zotero.ftl (resource id attached per window in
	 * index.js onMainWindowLoad). */
	function ensureSectionRegistered() {
		if (!sectionSupported() || ensureSectionRegistered.done) return;
		try {
			const registered = Zotero.ItemPaneManager.registerSection({
				paneID: SECTION_PANE_ID,
				pluginID: ctx.ID,
				header: { l10nID: 'section-dsh-chat', icon: 'chrome://dsh-in-zotero/content/icons/icon.svg' },
				sidenav: { l10nID: 'sidenav-dsh-chat', icon: 'chrome://dsh-in-zotero/content/icons/icon.svg' },
				// The section is per-item-pane-instance; enablement is global
				// (host-driven), not item-driven.
				onItemChange: ({ setEnabled }) => { setEnabled(state.host === 'section'); },
				onRender: (props) => handleSectionRender(props),
				onToggle: () => handleSectionToggle(),
			});
			// registerSection may return a namespaced id — unregisterSection
			// wants exactly that value back (elements still carry the raw
			// paneID in data-pane; queries key off the raw one).
			ensureSectionRegistered.id = registered;
			ensureSectionRegistered.done = registered !== false;
		}
		catch (e) {
			log('item pane section registration failed', e?.message ?? e);
		}
	}

	/** First render of a section body: build the slim strip. Zotero may render
	 * this for the library pane and for every reader tab — each gets its own
	 * strip (they all show the same session state), and dead ones are pruned
	 * from state.strips when their container goes away. */
	function handleSectionRender({ body }) {
		try {
			if (!body.dataset.dshBuilt) {
				body.dataset.dshBuilt = '1';
				const win = body.ownerDocument.defaultView;
				body.appendChild(makeStrip(win, 'section').root);
			}
		}
		catch (e) {
			log('section render failed', e?.message ?? e);
			return;
		}
		// Heal the dock: selection-driven renders can expose a new active
		// instance (e.g. the user picks an item while the no-selection fallback
		// is docked). The real section coming alive takes priority — restore
		// Zotero's own deck first, then move the page over.
		hideItemPaneFallback();
		if (state.host === 'section' && !state.sectionDocking) {
			void dockSectionIntoActive();
		}
	}

	function handleSectionToggle() {
		// User re-opened the section: make sure the live page is here.
		if (state.host === 'section' && !state.sectionDocking) {
			void dockSectionIntoActive();
		}
	}

	/** The section element belonging to the ACTIVE Zotero tab (library item
	 * pane, or the reader tab's context-pane item details). Zotero creates
	 * sections lazily as item panes render, so poll briefly. */
	async function findActiveSectionElement({ timeoutMs = 6000 } = {}) {
		const win = state.window ?? Zotero.getMainWindow();
		if (!win) return null;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const tabID = win.Zotero_Tabs.selectedID;
			const library = win.Zotero_Tabs.selectedType === 'library' || tabID === 'zotero-pane';
			for (const el of sectionElements()) {
				const details = el.closest('item-details');
				if (!details) continue;
				const active = library
					? details.id === 'zotero-item-details'
					: details.dataset?.tabId === String(tabID);
				if (active) return el;
			}
			if (Date.now() >= deadline) return null;
			await Zotero.Promise.delay(250);
		}
	}

	/** Un-hide the section element and everything around it that could hide
	 * it: the collapsible section itself, the library item pane, the reader
	 * context pane (splitters + box attrs — the pane is often collapsed). */
	function revealSectionElement(el) {
		const win = state.window ?? el.ownerDocument.defaultView;
		el.hidden = false;
		const sec = el.querySelector('collapsible-section');
		if (sec && !sec.open) sec.open = true;
		const details = el.closest('item-details');
		if (details && details.id === 'zotero-item-details') {
			const pane = win.document.getElementById('zotero-item-pane');
			try { if (pane?.collapsed) pane.collapsed = false; }
			catch (e) { log('item pane expand failed', e?.message ?? e); }
		}
		else {
			try { if (win.ZoteroContextPane?.collapsed) win.ZoteroContextPane.collapsed = false; }
			catch (e) { log('context pane expand failed', e?.message ?? e); }
		}
	}

	/** Visible height of the section element (0 = hidden somewhere up the
	 * ancestor chain). */
	function sectionRectHeight(el) {
		try { return el.getBoundingClientRect().height ?? 0; }
		catch (e) { return 0; }
	}

	/** 是否真正可见。几何高度之外还要确认 deck 叠放：详情栏宿主的 pkg 位于
	 * item-pane deck 的 item-details 里，切分类后 deck 会切到 message 面板
	 * ——叠放状态下几何测量仍报告正高度（实弹：rectH 594 而用户看到的是
	 * 消息面板），视觉上完全被覆盖。 */
	function dockVisible(pkg) {
		if (!pkg?.isConnected || sectionRectHeight(pkg) <= 0) return false;
		const deck = pkg.closest?.('deck');
		if (deck?.selectedPanel && !deck.selectedPanel.contains(pkg)) return false;
		return true;
	}

	/** True while the library tab is active (its item pane can host the
	 * no-selection fallback). */
	function activeIsLibrary() {
		const win = state.window ?? Zotero.getMainWindow();
		const tabs = win?.Zotero_Tabs;
		return !!tabs && (tabs.selectedType === 'library' || tabs.selectedID === 'zotero-pane');
	}

	/** Persist the host the user last chose — surface() restores it after a
	 * restart, so a details-pane user pressing the wake button lands back in
	 * the details pane instead of the default floating panel. Gecko flushes
	 * prefs lazily — without an explicit savePrefFile a force-kill (deploy
	 * loop!) loses the write entirely (实弹：lastHost 键在 prefs.js 里消失). */
	function rememberHost(host) {
		state.lastHost = host;
		try { prefSet('lastHost', host); }
		catch (e) { log('lastHost prefSet failed', e?.message ?? e); }
		try { Services.prefs.savePrefFile(null); }
		catch (e) { log('prefs flush failed', e?.message ?? e); }
	}

	function rememberedHost() {
		return state.lastHost || String(prefGet('lastHost', '') || '') || null;
	}

	// --- no-selection fallback (文库页未选中条目时的详情栏宿主) --------------------
	//
	// The registered section only EXISTS once <item-details> renders with an
	// item (render() gates on this.item and renderCustomSections runs inside).
	// With nothing selected Zotero shows its message pane instead — so the
	// fallback is a plain vbox we own inside #zotero-item-pane: shown = our
	// chat fills the pane while Zotero's own deck is hidden. Selecting an item
	// later makes the real section render (onRender heal) and the fallback
	// hands the page over and retires.

	function ensureItemPaneFallback(win) {
		const pane = win.document.getElementById('zotero-item-pane');
		if (!pane) return null;
		let fb = pane.querySelector(':scope > .dsh-itempane-fallback');
		if (!fb) {
			fb = win.document.createXULElement('vbox');
			fb.setAttribute('class', 'dsh-itempane-fallback');
			fb.setAttribute('flex', '1');
			fb.hidden = true;
			// Before the sidenav so Zotero's pin/order column stays in place.
			const sidenav = pane.querySelector(':scope > item-pane-sidenav');
			if (sidenav) pane.insertBefore(fb, sidenav);
			else pane.appendChild(fb);
		}
		return fb;
	}

	function showItemPaneFallback(fb) {
		fb.hidden = false;
		const deck = fb.ownerDocument.getElementById('zotero-item-pane-content');
		if (deck) deck.hidden = true;
	}

	/** Restore Zotero's own item pane (deck visible, fallback hidden). */
	function hideItemPaneFallback() {
		const win = state.window ?? Zotero.getMainWindow();
		const fb = win?.document?.querySelector('#zotero-item-pane > .dsh-itempane-fallback');
		if (!fb) return;
		fb.hidden = true;
		const deck = win.document.getElementById('zotero-item-pane-content');
		if (deck) deck.hidden = false;
	}

	function teardownItemPaneFallback() {
		const win = state.window ?? Zotero.getMainWindow();
		const fb = win?.document?.querySelector('#zotero-item-pane > .dsh-itempane-fallback');
		if (!fb) return;
		fb.remove();
		const deck = win.document.getElementById('zotero-item-pane-content');
		if (deck) deck.hidden = false;
	}

	/** After a fresh dock into a real section, scroll the details column so
	 * the chat is on screen — the section sits at the BOTTOM of the scroll
	 * order (after info/abstract/attachments/…), and landing on the column
	 * top reads as "nothing happened". scrollToPane is the exact call behind
	 * Zotero's own「钉住该栏目」menu item; the paneID is the namespaced
	 * data-pane value registerSection returned. */
	function scrollSectionIntoView(el) {
		try {
			const details = el.closest('item-details');
			const paneID = sectionPaneAttr();
			if (details?.getPane?.(paneID)) details.scrollToPane?.(paneID, 'smooth');
		}
		catch (e) {
			log('section scroll failed', e?.message ?? e);
		}
	}

	/** Height of the docked chat inside the scrolling details column (pref so
	 * users can tune it; no resize handle on sections by design). */
	function sectionHeight() {
		return Math.min(Math.max(Number(prefGet('sectionHeight', 560)) || 560, 280), 1600);
	}

	/** Build a fresh package (strip + browser) in `bodyEl` and swap the live
	 * page into it. A strip already rendered into this body (onRender) is
	 * reused; the retired package (now holding about:blank) is removed AFTER
	 * the swap — its browser never carries content we need at that point. */
	function dockSectionInto(bodyEl) {
		const win = bodyEl.ownerDocument.defaultView;
		const prev = state.section;
		let strip = null;
		const existing = bodyEl.querySelector(':scope > .dsh-strip-section');
		if (existing) {
			strip = state.strips.find(s => s.root === existing) ?? null;
			if (!strip) existing.remove(); // stale/unregistered — rebuild below
		}
		if (!strip) strip = makeStrip(win, 'section');
		const browser = makeBrowser(win);
		const pkg = win.document.createXULElement('vbox');
		pkg.setAttribute('class', 'dsh-section-package');
		pkg.style.height = `${sectionHeight()}px`;
		pkg.append(strip.root, browser);
		bodyEl.appendChild(pkg);
		// onRender guards on this flag — the strip above must not be doubled.
		bodyEl.dataset.dshBuilt = '1';
		moveLiveSession(browser);
		if (prev?.pkg) prev.pkg.remove();
		state.section = { pkg, browser, strip };
		refreshStatus();
		void refreshSelector();
	}

	/** Dock the live page into the ACTIVE tab's section body — the real
	 * item-pane section when one is rendered and visible, otherwise (library
	 * tab, nothing selected) the fallback home inside #zotero-item-pane.
	 * Returns false when there is nowhere to dock — callers decide whether to
	 * toast and stay. `reveal:false` (background health checks) only docks
	 * into already-visible bodies; it never yanks open panes the user closed. */
	async function dockSectionIntoActive({ reveal = true } = {}) {
		if (!sectionSupported()) return false;
		const seq = ++state.sectionSeq;
		state.sectionDocking = true;
		try {
			const win = state.window ?? Zotero.getMainWindow();
			// Library tab where the section was never yet rendered (no item
			// selected since registration): skip the render wait entirely —
			// the fallback is the destination.
			let el = null;
			if (!(activeIsLibrary() && sectionElements().length === 0)) {
				el = await findActiveSectionElement();
				if (seq !== state.sectionSeq) return true; // superseded — not a failure
			}
			if (el) {
				const bodyEl = el.querySelector('[data-type="body"]');
				const dockedHere = bodyEl && state.section?.pkg?.isConnected
					&& bodyEl.contains(state.section.browser);
				const dockedVisible = dockedHere && dockVisible(state.section.pkg);
				if (dockedVisible) {
					hideItemPaneFallback(); // belt & suspenders: keep Zotero's deck live
					// 空白宿主兜底 + 回到当前会话（见 ensurePageAndSession）
					void ensurePageAndSession();
					return true;
				}
				if (bodyEl && !dockedHere) {
					if (reveal) revealSectionElement(el);
					// Rendered-visibility gate: expansions (collapsible section,
					// reader context pane splitters, library deck) settle over a
					// few frames, and the library pane hides item-details behind
					// its deck while nothing is selected. Docking into a
					// display:none body swaps the live page into a hidden browser
					// — blank + poisoned future swaps (same failure mode as the
					// hidden panel). Wait up to ~2s for real boxes, re-asserting
					// the expansion.
					let rectH = 0;
					for (let i = 0; i < 20; i++) {
						rectH = sectionRectHeight(el);
						if (rectH > 0) break;
						await Zotero.Promise.delay(100);
						if (seq !== state.sectionSeq) return true;
						if (reveal && i % 4 === 3) revealSectionElement(el);
					}
					state.lastDockProbe = {
						ts: Date.now(),
						target: 'section',
						rectH: Math.round(rectH),
						hidden: !!el.hidden,
						ctxCollapsed: (() => {
							try { return !!Zotero.getMainWindow()?.ZoteroContextPane?.collapsed; }
							catch (e) { return null; }
						})(),
					};
					if (rectH > 0) {
						if (seq !== state.sectionSeq) return true;
						dockSectionInto(bodyEl);
						// `sec.open = true` ran while the body held only the strip,
						// so collapsible-section's --open-height measured ~34px; the
						// 560px package inserted now would be clipped to nothing
						// (no height change → no transition → no transitionend
						// reset). Release the clamp explicitly.
						el.querySelector('collapsible-section')
							?.style.setProperty('--open-height', 'auto');
						teardownItemPaneFallback(); // the fallback handed the page over
						scrollSectionIntoView(el);
						void ensurePageAndSession();
						return true;
					}
					// Real section unreachable — on the library tab the fallback
					// below may still work; anywhere else, give up.
					if (!activeIsLibrary()) return false;
				}
			}
			// No usable section element: on the library tab dock the fallback
			// home — this is what makes the switch work with NOTHING selected
			// (the real section needs a rendered item).
			if (activeIsLibrary()) {
				const fb = ensureItemPaneFallback(win);
				if (!fb) return false;
				const already = state.section?.pkg?.isConnected && fb.contains(state.section.browser);
				if (!already) {
					showItemPaneFallback(fb);
					const pane = win.document.getElementById('zotero-item-pane');
					try { if (reveal && pane?.collapsed) pane.collapsed = false; }
					catch (e) { /* cosmetic */ }
					let rectH = 0;
					for (let i = 0; i < 10; i++) {
						rectH = sectionRectHeight(fb);
						if (rectH > 0) break;
						await Zotero.Promise.delay(100);
						if (seq !== state.sectionSeq) return true;
					}
					state.lastDockProbe = { ts: Date.now(), target: 'fallback', rectH: Math.round(rectH) };
					if (rectH <= 0) return false;
					if (seq !== state.sectionSeq) return true;
					dockSectionInto(fb);
					void ensurePageAndSession();
				}
				return true;
			}
			return false;
		}
		catch (e) {
			log('section dock failed', e?.message ?? e);
			return false;
		}
		finally {
			state.sectionDocking = false;
		}
	}

	/** Show/hide every section instance (the section appears in the details
	 * column of the library pane and of every reader tab while active). */
	function setSectionsVisible(visible) {
		for (const el of sectionElements()) {
			el.hidden = !visible;
		}
	}

	/** 页面加载 + 回到当前会话：dock 链路的完整恢复。空白宿主兜底——dock 可能
	 * 先于 sidecar 就绪落地（ensurePageLoaded 当时因 apiBase 为空静默放弃），
	 * 布局层面一切"健康"但浏览器停在 about:blank；sidecar 起来后由这里补加载，
	 * 加载成功后把嵌入页带回当前会话（否则用户看到的是 dsh 首页而非对话）。
	 * 幂等：页面已加载时只做导航（navigateToSession 自带同哈希快速路径）。 */
	function ensurePageAndSession() {
		return ensurePageLoaded()
			.then((ok) => {
				if (ok && state.current?.sessionId) return navigateToSession(state.current.sessionId);
				return ok;
			})
			.catch(() => false);
	}

	/** 唤醒按钮在详情栏宿主的语义：点击 = 快速定位。不切换宿主、不隐藏——
	 * 确保 live 页面 dock 在激活视图的栏目里（不在则重新 dock，含展开被收起
	 * 的面板）并滚动到栏目位置。幂等：连点每次都是定位。「健康」必须包含
	 * 页面已加载——sidecar 冷启动窗口期停靠的宿主是 about:blank 空白，布局
	 * 全"健康"但点一百次也没有内容；不健康路径与 ensurePageAndSession 都会
	 * 补加载并把嵌入页带回当前会话。 */
	async function focusSection() {
		if (state.host !== 'section') return false;
		const pageLoaded = (state.browser?.currentURI?.spec ?? 'about:blank') !== 'about:blank';
		const healthy = pageLoaded
			&& state.section?.pkg?.isConnected
			&& dockVisible(state.section.pkg);
		if (!healthy) {
			const ok = await dockSectionIntoActive({ reveal: true });
			if (!ok) {
				toast('DSH', '未能定位到右侧详情栏（请重试）');
				return false;
			}
		}
		void ensurePageAndSession();
		const el = await findActiveSectionElement({ timeoutMs: 3000 });
		if (el && state.section?.pkg && el.contains(state.section.browser)) {
			// 聊天在真 section 里才滚动定位；fallback 宿主占满整栏，无滚动可言
			scrollSectionIntoView(el);
		}
		hidePanel(); // 双保险：详情栏宿主下面板必须不可见
		return true;
	}

	/** Leave the section host: the caller must have already swapped the live
	 * page elsewhere (the retired package holds only about:blank here). The
	 * seq bump aborts any in-flight dock before it can swap the page back
	 * into a section browser behind our back. The fallback home (if docked)
	 * retires too — Zotero's own item pane must come back fully. */
	function teardownSection() {
		state.sectionSeq++;
		const prev = state.section;
		state.section = null;
		prev?.pkg?.remove();
		teardownItemPaneFallback();
		setSectionsVisible(false);
	}

	/** A Zotero tab just closed. Tab-following normally re-docks the live page
	 * into the newly selected tab BEFORE the old container dies ('select'
	 * fires first inside Zotero_Tabs.close); this covers the race where the
	 * browser is still inside a doomed item-details — carry the page back into
	 * the panel garage (shown briefly to receive the swap, then re-hidden;
	 * layers swapped into a hidden browser never repaint). Reader-tab item
	 * panes are NOT inside their tab container: they live in the shared
	 * context-pane deck under id `<tabID>-context`, and Zotero's own observer
	 * (priority 20) removes that element right after us (priority 10). */
	function rescueSectionFromClosedTabs(ids) {
		if (state.host !== 'section') return;
		const browser = state.section?.browser;
		if (!browser) return;
		const closed = (ids ?? []).map(String);
		const details = browser.closest('item-details');
		if (!details) return;
		const doomed = closed.some(id => details.id === id || details.id === `${id}-context`);
		if (!doomed) return;
		const panel = ensurePanel(state.window);
		showPanel();
		moveLiveSession(panel.browser);
		hidePanel();
		teardownSection();
		state.host = null;
		refreshStatus();
		void refreshSelector();
	}

	// --- host switching ----------------------------------------------------------

	/** Carry the live dsh page from one host browser to the other without a
	 * reload (browser.swapBrowsers, the tab-detach machinery). */
	function moveLiveSession(targetBrowser) {
		const from = state.browser;
		if (!from || !targetBrowser || from === targetBrowser) {
			if (targetBrowser) {
				state.browser = targetBrowser;
				activateDocShell(targetBrowser);
			}
			return;
		}
		const spec = from.currentURI?.spec ?? '';
		try {
			if (typeof from.swapBrowsers === 'function') {
				from.swapBrowsers(targetBrowser);
				state.browser = targetBrowser;
				// Our browsers are never Zotero tabs, so nothing maintains their
				// docShell activity — a swapped-into browser stays inactive and
				// Gecko THROTTLES ITS TIMERS (reader.js: "an inactive docShell
				// throttles rAF and timers"), freezing the page's ui.report
				// heartbeat within seconds. The session surface is always a
				// visible host — keep it fully awake in all of them.
				activateDocShell(targetBrowser);
				log(`live session swapped to ${targetBrowser.className || 'browser'} (${spec})`);
				return;
			}
		}
		catch (e) {
			log('swapBrowsers failed', e?.message ?? e);
		}
		// Fallback: plain re-load into the target (page reloads, still correct).
		log('swapBrowsers unavailable — falling back to re-navigation');
		state.browser = targetBrowser;
		activateDocShell(targetBrowser);
		if (spec && spec !== 'about:blank') {
			loadBrowser(stripHash(spec), { fragmentOnly: false });
		}
	}

	/** Set <browser>.docShellIsActive (the reader's own mechanism, reader.js
	 * _updateDocShellActivity). */
	function activateDocShell(browser) {
		try { browser.docShellIsActive = true; }
		catch (e) { log('docShell activation failed', e?.message ?? e); }
	}

	function setHost(host) {
		const win = state.window ?? Zotero.getMainWindow();
		if (!win) return;
		state.window = win;
		// Every call (including concurrent ones — opDebugOpen's setHost followed
		// by open()'s surface() re-target) invalidates older in-flight switches.
		const hostSeq = ++state.hostSeq;
		// pendingHost covers the whole 'section' switch window — including the
		// fast path where the dock finished but this body hasn't resumed yet
		// (a synchronous surface() in between must still see the section coming).
		state.pendingHost = host === 'section' ? 'section' : null;
		// Adding/closing tabs fires Notifier 'select' events for OTHER tabs
		// (closing ours selects the previous one) — the follow logic must not
		// hijack the conversation mid-switch.
		state.suppressFollow = true;
		try {
			if (host === 'tab') {
				ensurePanel(win); // keeps a warm home for when the tab closes
				ensureTab(win); // adds AND selects → tab container visible
				moveLiveSession(state.tab.browser); // both hosts visible here
				hidePanel();
				teardownSection(); // after the swap — the retired pkg holds about:blank
				state.host = 'tab';
				rememberHost('tab');
				win.Zotero_Tabs.select(state.tab.id);
			}
			else if (host === 'panel') {
				const panel = ensurePanel(win);
				// Show BEFORE the swap: layers swapped into a display:none
				// remote browser never repaint (blank panel + poisoned future
				// swaps). Hide-after-swap is safe; swap-into-hidden is not.
				showPanel();
				moveLiveSession(panel.browser);
				closeTabIfAny();
				teardownSection();
				state.host = 'panel';
				rememberHost('panel');
			}
			else if (host === 'section') {
				ensurePanel(win); // warm garage for the fallback / later swaps
				const prevHost = state.host;
				const seq = hostSeq;
				// Docking is async (Zotero renders section bodies lazily); the
				// suppression is released by the async body below.
				void (async () => {
					try {
						const ok = await dockSectionIntoActive();
						// A newer setHost (e.g. open()'s surface() re-targeting the
						// panel mid-switch) owns the surface now — leave quietly.
						if (seq !== state.hostSeq) return;
						// ok can also mean "superseded": verify the dock actually
						// landed, else we'd end host='section' with no pkg in the
						// DOM and the live page stranded in the hidden garage.
						if (!ok || !state.section?.pkg?.isConnected) {
							// Nowhere to dock (typically: library tab without a
							// selected item). Keep the current host — the panel
							// stays visible so the chat never silently vanishes.
							// Undo the partial reveal dockSectionIntoActive may
							// have performed (but never hide a section that is
							// already the live host).
							if (prevHost !== 'section') setSectionsVisible(false);
							toast('DSH', '未能停靠到右侧详情栏（请重试）');
							return;
						}
						hidePanel();
						closeTabIfAny();
						setSectionsVisible(true);
						state.host = 'section';
						rememberHost('section');
					}
					catch (e) {
						log(`setHost(section) failed`, e?.message ?? e);
						toast('DSH', `切换到详情栏失败：${e.message}`);
					}
					finally {
						void Zotero.Promise.delay(100).then(() => { state.suppressFollow = false; });
					}
					refreshStatus();
					void refreshSelector();
				})();
				return;
			}
			else { // hidden — panel browser keeps the page alive in the garage
				const panel = ensurePanel(win);
				showPanel();
				moveLiveSession(panel.browser);
				closeTabIfAny();
				hidePanel();
				teardownSection();
				state.host = null;
			}
		}
		catch (e) {
			log(`setHost(${host}) failed`, e?.message ?? e);
			toast('DSH', `切换显示模式失败：${e.message}`);
		}
		finally {
			// Release the suppression once any synchronous select events have
			// settled (delay keeps the flag alive past the same-turn triggers).
			void Zotero.Promise.delay(100).then(() => { state.suppressFollow = false; });
		}
		refreshStatus();
		void refreshSelector();
	}

	// --- status / selector ---------------------------------------------------------

	function refreshStatus() {
		// Section strips die with their item-pane containers (reader tabs) —
		// prune detached ones so we never touch stale nodes.
		state.strips = state.strips.filter(s => s.root.isConnected);
		if (!state.strips.length) return;
		const sidecar = DSH.Sidecar.state;
		const phase = DSH.Sidecar.getPhase();
		let text = {
			ready: '',
			starting: DSH.Sidecar.withColdHint('dsh 启动中…'),
			installing: DSH.Sidecar.withColdHint('安装 dsh 运行时中…'),
			stopped: 'dsh 已停止',
			failed: 'dsh 启动失败（点击新建会话重试）',
		}[phase] ?? '';
		if (phase === 'ready' && sidecar.attached) text = degraded() ? '外部实例（无桥接，仅对话）' : '外部 dsh 实例';
		else if (phase === 'ready' && degraded()) text = '桥插件未响应（仅对话）';
		for (const strip of state.strips) {
			strip.status.setAttribute('value', text);
			if (strip.kind === 'section') strip.status.hidden = !text;
		}
	}

	// --- embedded UI driving (hash navigation + ui.state polling) ----------------

	/** Last session-id list the embedded UI reported through the host route. */
	async function pageSessionIds() {
		try {
			const result = await DSH.Sidecar.plugin('ui.state', {}, { timeoutMs: 10_000 });
			const fresh = Date.now() - Number(result?.at ?? 0) < 15_000;
			if (!fresh) return null;
			return Array.isArray(result.sessionIds) ? result.sessionIds : [];
		}
		catch (e) {
			return null;
		}
	}

	/** Wait until the embedded page is reporting (its client plugin is live). */
	async function waitForPage(tries = 90) {
		for (let i = 0; i < tries; i++) {
			const ids = await pageSessionIds();
			if (ids !== null) return true;
			await Zotero.Promise.delay(500);
		}
		return false;
	}

	/**
	 * Make sure the live browser shows the dsh web UI at all. At most one full
	 * load happens per sidecar run, and it uses the LAUNCH URL (with ?token=)
	 * so the REMOTE content process can authenticate on the first request.
	 * Concurrent callers share one in-flight promise; the sidecar-not-ready
	 * case (no apiBase yet) returns false SILENTLY so dock paths can retry on
	 * a later health tick — a dock that lands before the sidecar boots must
	 * not stay a blank browser forever.
	 *
	 * Why not the bare URL: dsh's browser cookie is SameSite=Strict and named
	 * `dsh-auth-<sha256(host:port)>`. `connectAuth` mints it in the CHROME
	 * process via XHR, but a top-level navigation chrome:// → http://127.0.0.1
	 * is cross-site, so the isolated content process never sends a Strict
	 * cookie and dsh answers 401 "dsh web authentication required" — which
	 * used to flash for ~30 s while waitForPage polled before a token fallback.
	 * The launch URL lets dsh verify the token IN the content process, mint the
	 * cookie there, and 303 to "./"; from then on the same-site page is fine.
	 *
	 * Hash safety: this URL carries NO #fragment (the 303 drops the query but
	 * would also drop a fragment). The session hash is attached afterwards by
	 * navigateToSession() with a fragment-only navigation, so nothing is lost.
	 * Cookie bloat is kept in check by connectAuth's pruneAuthCookies().
	 */
	let ensurePageInflight = null;
	async function ensurePageLoaded() {
		const browser = state.browser;
		if (!browser) return false;
		const apiBase = DSH.Sidecar.state.apiBase;
		if (!apiBase) return false;
		const onOrigin = () => (browser.currentURI?.spec ?? '').startsWith(apiBase);
		if (onOrigin()) {
			if (degraded()) return true; // no client plugin will ever report
			const ids = await pageSessionIds();
			if (ids !== null) return true; // page alive and reporting
		}
		if (ensurePageInflight) return ensurePageInflight;
		ensurePageInflight = (async () => {
			try {
				const launchUrl = DSH.Sidecar.state.token
					? (DSH.Sidecar.state.url || `${apiBase}/?token=${encodeURIComponent(DSH.Sidecar.state.token)}`)
					: `${apiBase}/`; // attach URL with no token: existing cookies only
				log(`ensurePageLoaded: full load via launch URL (${degraded() ? 'degraded attach' : 'bundled'})`);
				loadBrowser(launchUrl);
				if (degraded()) {
					// Nothing will ever report back — settle for the document landing.
					for (let i = 0; i < 40 && !onOrigin(); i++) {
						await Zotero.Promise.delay(300);
					}
					await Zotero.Promise.delay(800); // give the SPA a beat to paint
					return onOrigin();
				}
				if (await waitForPage(90)) return true;
				throw new Error('dsh 页面加载超时（嵌入式界面无响应）');
			}
			finally {
				ensurePageInflight = null;
			}
		})();
		return ensurePageInflight;
	}

	/**
	 * Navigate the live page to a session; optionally prefill the composer
	 * with `askText` WITHOUT sending (the「问 AI」flow): the hash carries
	 * `&ask=<text>&n=<nonce>` and the embedded client half types it into the
	 * composer after the session view mounts. Returns true on confirmation
	 * (nav for plain switches, composer-typed for asks).
	 */
	async function navigateToSession(sessionId, { askText } = {}) {
		if (!state.browser) return false;
		if (degraded()) {
			await ensurePageLoaded();
			return false; // no client half → ask prefill impossible
		}
		const nonce = askText ? Date.now().toString(36) : null;
		const targetHash = `#session=${encodeURIComponent(sessionId)}${nonce
			? `&ask=${encodeURIComponent(String(askText).slice(0, 1500))}&n=${nonce}`
			: ''}`;
		// Already on this session (hash equal + the page confirmed it via its
		// last report)? A repeated loadBrowser of the SAME hash fires no
		// hashchange, so the full loop below would just poll for 30 s — skip.
		// (Asks never hit this fast path: the nonce differs every click.)
		if (!nonce && (state.browser.currentURI?.spec ?? '').endsWith(targetHash)) {
			try {
				const ui = await DSH.Sidecar.plugin('ui.state', {}, { timeoutMs: 10_000 });
				if (ui?.lastNav === sessionId) return true;
			}
			catch (e) { /* fall through to the full flow */ }
		}
		const seq = ++state.navSeq;
		state.navigating = true;
		try {
			await ensurePageLoaded();
			// Fragment-only navigation: no reload, the client plugin's hash
			// watcher drives uiWorkspace.openSession inside the SPA.
			const docUrl = stripHash(state.browser.currentURI.spec);
			for (let attempt = 0; attempt < 3; attempt++) {
				if (seq !== state.navSeq) return false; // superseded by a newer switch
				loadBrowser(`${docUrl}${targetHash}`, { fragmentOnly: true });
				for (let i = 0; i < 20; i++) {
					if (seq !== state.navSeq) return false;
					try {
						const ui = await DSH.Sidecar.plugin('ui.state', {}, { timeoutMs: 10_000 });
						// Asks confirm on the client's composer-fill report, not
						// just navigation — a typed-but-unsent input is the point.
						const confirmed = nonce
							? (ui?.lastAsk?.nonce === nonce && ui?.lastAsk?.ok === true)
							: (ui?.lastNav === sessionId);
						if (confirmed) return true;
						// Ask processed but the composer never appeared: stop
						// retrying (the session itself is open — partial success).
						if (nonce && ui?.lastAsk?.nonce === nonce) return false;
					}
					catch (e) { /* page may still be booting its client plugin */ }
					await Zotero.Promise.delay(500);
				}
				log(`session nav not confirmed (attempt ${attempt + 1})`);
			}
			return false;
		}
		finally {
			if (seq === state.navSeq) state.navigating = false;
		}
	}

	/**
	 * Watch for sessions created inside the dsh UI itself (its own new-chat
	 * button). In reader mode a newly created session rebinds the article —
	 * the UI is already showing it, so no navigation happens. Switching to an
	 * existing session via the sidebar never rebinds (by design).
	 */
	function startObserving() {
		if (state.observeTimer || degraded()) return;
		let known = null;
		let busy = false;
		let tick = 0;
		state.observeTimer = setInterval(async () => {
			if (busy || !state.browser || !state.current) return;
			if (state.navigating) return;
				busy = true;
				try {
					// Section-host health (≤ 2 s recovery): if the docked package
					// collapsed to zero (e.g. the user deselected → the library
					// deck moved off item-details), re-dock — the fallback home
					// inside the item pane takes over until an item is selected
					// again. The page-missing clause covers the dock-before-sidecar
					// boot race (blank browser in a "healthy" body). reveal:false:
					// never yank open panes the user closed.
					const pageMissing = (state.browser?.currentURI?.spec ?? 'about:blank') === 'about:blank';
					if (state.host === 'section' && !state.sectionDocking
						&& (pageMissing
							|| !(state.section?.pkg?.isConnected && dockVisible(state.section.pkg)))) {
						void dockSectionIntoActive({ reveal: false });
					}
					// Collection watch (every tick ≈ 2 s): when the user moves around
				// the collection tree, the injected guidance follows within one
				// tick — the stored context must reflect where they are NOW.
				const colSig = JSON.stringify(collectionContext() ?? null);
				if (colSig !== state.collectionSig) {
					state.collectionSig = colSig;
					void pushChatContext();
				}
				// Title watch (every 3rd tick ≈ 6 s): pick up dsh's auto-rename
				// of the current session so the dropdown and tab label follow
				// within seconds of the first exchange.
				if (tick % 3 === 0) await pollCurrentTitle();
				tick++;
				const listed = await pageSessionIds();
				if (!listed || listed.length === 0) return;
				if (known === null) {
					// Baseline tick: adopt whatever exists without acting.
					known = new Set(listed);
					known.add(String(state.current.sessionId));
					return;
				}
				for (const id of listed) {
					if (known.has(id)) continue;
					known.add(id);
					if (state.current.mode === 'reader' && state.current.itemID) {
						// Silent by design: the UI already shows the new session.
						log(`UI-created session ${id} -> rebinding item ${state.current.itemID}`);
						setBinding(state.current.itemID, id);
						state.current.sessionId = id;
						state.current.title = ''; // refilled by the title poll
						void pushChatContext();
						refreshSelector();
					}
					break;
				}
			}
			finally {
				busy = false;
			}
		}, 2000);
	}

	// --- tab following -----------------------------------------------------------
	//
	// While the surface is on screen the conversation follows the ACTIVE Zotero
	// tab: selecting a reader tab shows that article's bound session (silently
	// creating and binding one when absent); selecting the library tab keeps the
	// current conversation but re-targets the guidance context to list mode.
	// Everything here is deliberately SILENT — no rebinding toasts.

	let tabObserverWired = false;

	/** Notifier 'select' events on 'tab' fire on every tab activation, with the
	 * tab type in extraData ([tabID]: {type}); Zotero 10's Zotero_Tabs has no
	 * listener API, and patching select() is unnecessary with this. */
	function wireTabFollowing() {
		if (tabObserverWired) return;
		try {
			Zotero.Notifier.registerObserver(
				{
					notify(event, type, ids, extraData) {
						if (type !== 'tab' || !ids?.length) return;
						try {
							if (event === 'close') {
								rescueSectionFromClosedTabs(ids);
								return;
							}
							if (event !== 'select') return;
							void followActiveTab(ids[0], extraData?.[ids[0]]?.type);
						}
						catch (e) {
							log('tab follow dispatch failed', e?.message ?? e);
						}
					},
				},
				['tab'],
				'dsh-in-zotero-tabs',
				// Priority 10: must run BEFORE Zotero's context-pane observer
				// (priority 20), whose tab-close handler REMOVES the reader tab's
				// item-details element — with our docked browser still inside it.
				// Rescuing the live page first keeps the session alive.
				10
			);
			tabObserverWired = true;
		}
		catch (e) {
			log('tab observer registration failed', e?.message ?? e);
		}
	}

	/** Follow only while the surface is visible ('panel'/'tab'/'section') and
	 * no host switch is in flight: a hidden panel keeps its session, and
	 * background tab switches must not yank the sidecar up or fight the
	 * guided navigation. */
	function followEligible() {
		if (state.suppressFollow) return false;
		return (state.host === 'panel' || state.host === 'tab' || state.host === 'section')
			&& DSH.Sidecar.isReady()
			&& !degraded()
			&& !!state.current;
	}

	async function followActiveTab(tabID, tabType) {
		if (tabType === TAB_TYPE) return; // our own session tab — keep showing
		if (!followEligible()) return;
		if (tabType === 'library') {
			followLibrary();
		}
		else if (typeof tabType === 'string' && tabType.startsWith('reader')) {
			const itemID = Zotero.Reader.getByTabID(tabID)?.itemID
				?? state.window?.Zotero_Tabs?.getTab?.(tabID)?.data?.itemID;
			if (itemID) await followReader(Number(itemID));
		}
		// Section host: carry the live page into the newly active view's
		// section body (the old body's container may be dying right now —
		// rescueSectionFromClosedTabs handles the race if this misses it).
		if (state.host === 'section' && !state.sectionDocking) {
			void dockSectionIntoActive();
		}
	}

	async function followReader(itemID) {
		const seq = ++state.followSeq;
		const cur = state.current;
		if (cur?.mode === 'reader' && cur?.itemID === itemID) return;
		// Follow the article's binding; create (and bind) one silently if none.
		let sessionId = null;
		const bound = getBinding(itemID);
		if (bound && await resolveSession(bound)) {
			sessionId = bound;
		}
		else {
			try {
				// Article title when we have one (deliberate pin); otherwise leave
				// untitled — a placeholder rename would pin it and disable the
				// engine's auto-titling for this session.
				sessionId = await createSession(itemTitle(itemID) || '');
				setBinding(itemID, sessionId);
			}
			catch (e) {
				log('tab-follow session create failed', e?.message ?? e);
				return;
			}
		}
		if (seq !== state.followSeq) return; // another tab was selected meanwhile
		state.current = { mode: 'reader', itemID, sessionId, title: '' };
		log(`tab-follow: reader item ${itemID} -> session ${sessionId}`);
		refreshStatus();
		void refreshSelector();
		void pushChatContext();
		void navigateToSession(sessionId);
	}

	function followLibrary() {
		const cur = state.current;
		if (cur?.mode === 'list') return; // already a library conversation
		// Keep the current conversation — re-creating one per visit would litter
		// the session list; only the guidance context retargets to list mode.
		state.current = { mode: 'list', itemID: null, sessionId: cur?.sessionId ?? null, title: cur?.title ?? '' };
		log('tab-follow: library (context retargeted to list mode)');
		void pushChatContext();
		refreshSelector();
	}

	/** Push the current surface context into the sidecar so the system prompt's
	 * Zotero guidance reflects what the user is actually looking at — keyed by
	 * session id, so every conversation keeps the context it was opened with.
	 * attachmentID = the concrete PDF attachment the reader tools should target
	 * (in reader flows itemID usually already IS the attachment; normalize to
	 * the best attachment so a regular-item id works too). */
	async function pushChatContext() {
		const cur = state.current;
		if (!cur || degraded()) return;
		try {
			const isReader = cur.mode === 'reader' && cur.itemID;
			let attachmentID;
			if (isReader) {
				try {
					const item = Zotero.Items.get(cur.itemID);
					const att = item?.isRegularItem?.() ? await item.getBestAttachment() : item;
					attachmentID = att?.id ?? undefined;
				}
				catch (e) { /* keep undefined */ }
			}
			await DSH.Sidecar.plugin('chat.context', {
				sessionId: cur.sessionId ?? undefined,
				mode: cur.mode === 'reader' ? 'reader' : 'list',
				itemID: cur.itemID ?? undefined,
				attachmentID,
				itemTitle: isReader ? itemTitle(cur.itemID) : undefined,
				itemMeta: isReader ? itemMeta(cur.itemID) : undefined,
				collection: collectionContext(),
			});
		}
		catch (e) {
			log('chat.context push failed', e?.message ?? e);
		}
	}

	function applyCurrentSession(sessionId, { fromUI = false } = {}) {
		if (!state.current) return;
		state.current.sessionId = sessionId;
		state.current.title = ''; // refilled by the title poll
		if (state.current.mode === 'reader' && state.current.itemID) {
			setBinding(state.current.itemID, sessionId);
		}
		void pushChatContext();
		if (!fromUI) {
			void navigateToSession(sessionId);
		}
		refreshSelector();
	}

	async function refreshSelector() {
		state.strips = state.strips.filter(s => s.root.isConnected);
		if (!state.strips.length) return;
		try {
			const current = state.current?.sessionId ?? '';
			const all = degraded() ? [] : await listSessions();
			// This dropdown is the ZOTERO workspace's conversation list: only its
			// live sessions belong here — not archived ones, not other
			// workspaces' (the desktop dsh shares the engine), and not blank
			// (never-used) placeholders. The session currently on screen always
			// stays visible so the selector never looks empty while showing it.
			const sessions = all.filter(s => s.sessionId === current
				|| (s.zotero === true && s.archived !== true && s.blank !== true));
			for (const strip of state.strips) {
				const { selector, popup } = strip;
				while (popup.firstChild) popup.removeChild(popup.firstChild);
				const doc = popup.ownerDocument;
				let selectedValue = '';
				if (degraded()) {
					const item = doc.createXULElement('menuitem');
					item.setAttribute('label', '（外部实例，无桥接）');
					item.setAttribute('disabled', 'true');
					popup.appendChild(item);
					selector.setAttribute('disabled', 'true');
				}
				else {
					selector.removeAttribute('disabled');
					for (const session of sessions) {
						const item = doc.createXULElement('menuitem');
						item.setAttribute('label', sessionLabel(session));
						item.setAttribute('value', session.sessionId);
						popup.appendChild(item);
						if (session.sessionId === current) selectedValue = session.sessionId;
					}
				}
				selector.value = selectedValue;
				if (!degraded() && state.current?.mode === 'reader' && state.current.itemID) {
					const title = itemTitle(state.current.itemID);
					selector.setAttribute('tooltiptext', `已绑定当前文献《${title}》的会话；新建会话将改绑到新会话`);
				}
				else {
					selector.setAttribute('tooltiptext', '切换会话（也可在左侧 dsh 界面中浏览全部会话）');
				}
			}
		}
		catch (e) {
			log('refreshSelector failed', e?.message ?? e);
		}
	}

	async function newSessionForCurrentMode() {
		try {
			// List-mode sessions are created UNTITLED: dsh's title service names
			// them after the first exchange. Renaming at creation would pin the
			// title (source 'user') and permanently disable auto-titling — that's
			// how every session used to sit on "Zotero 会话" forever. Reader
			// sessions keep the article title as a deliberate pin.
			const title = state.current?.mode === 'reader' && state.current.itemID
				? (itemTitle(state.current.itemID) || '')
				: '';
			const sessionId = await createSession(title);
			applyCurrentSession(sessionId);
			state.current.title = title; // refilled by the title poll once dsh names it
			void refreshSelector();
			void sweepEmptySessions();
		}
		catch (e) {
			toast('DSH', `新建会话失败：${e.message}`);
		}
	}

	async function switchSession(sessionId) {
		try {
			applyCurrentSession(sessionId);
		}
		catch (e) {
			toast('DSH', `切换会话失败：${e.message}`);
		}
	}

	// --- title watch & empty-session sweep --------------------------------------

	/**
	 * Refresh the current session's stored title from the host list. dsh's
	 * title service renames sessions shortly after their first exchange
	 * ("Zotero会话" → a real summary); without this watch the dropdown and the
	 * tab label would sit on the placeholder forever. Runs on the observer's
	 * tick — cheap, and the next tick retries on failure.
	 */
	async function pollCurrentTitle() {
		const cur = state.current;
		if (!cur?.sessionId || degraded()) return;
		try {
			const row = (await listSessions()).find(s => s.sessionId === cur.sessionId);
			const title = String(row?.title ?? '').trim();
			if (!title || title === cur.title) return;
			cur.title = title;
			void refreshSelector();
			refreshTabTitle(title);
		}
		catch (e) { /* transient — retried on the next tick */ }
	}

	/** Mirror the refreshed session title onto the Zotero tab label (tab host). */
	function refreshTabTitle(title) {
		if (!state.tab || !state.window) return;
		try {
			void state.window.Zotero_Tabs.rename(state.tab.id, `DSH · ${title}`);
		}
		catch (e) {
			log('tab title refresh failed', e?.message ?? e);
		}
	}

	// Every placeholder this plugin ever stamped on a fresh session (historical
	// spellings included — old sessions out there carry both variants).
	const PLACEHOLDER_TITLES = new Set(['Zotero会话', 'Zotero 会话', 'Zotero 文献会话']);

	/**
	 * Archive leftover empty placeholder sessions. Every list-mode open mints
	 * one "Zotero会话"; the unused ones pile up in the dsh sidebar. They carry
	 * no conversation (dsh marks never-used sessions blank), so sweep them
	 * through dsh's own workspace registry — its soft archive, reversible from
	 * the dsh UI. Skips anything an article binding references and the session
	 * currently on screen.
	 */
	async function sweepEmptySessions() {
		if (degraded()) return;
		try {
			const current = state.current?.sessionId ?? '';
			const bound = new Set(Object.values(bindings()).map(String));
			const stale = (await listSessions()).filter(s =>
				s.zotero === true
				&& s.blank === true
				&& s.archived !== true // already swept — don't re-archive
				&& s.sessionId !== current
				&& !bound.has(String(s.sessionId))
				&& (PLACEHOLDER_TITLES.has(String(s.title ?? '').trim())
					|| !String(s.title ?? '').trim()))
				.map(s => s.sessionId);
			if (!stale.length) return;
			await DSH.Sidecar.plugin('session.archive', { sessionIds: stale });
			log(`swept ${stale.length} empty placeholder session(s)`);
			void refreshSelector();
		}
		catch (e) {
			log('empty-session sweep failed', e?.message ?? e);
		}
	}

	// --- entry points ---------------------------------------------------------------

	/** Bring the session surface on screen. Host priority: the live host → a
	 * section switch still in flight → **the last non-hidden host** (重启/隐藏
	 * 后点按钮回到用户上次的宿主——详情栏用户不会再被扔回浮窗) → panel. */
	function surface({ preferTab = false } = {}) {
		const win = Zotero.getMainWindow();
		if (!win) return;
		state.window = win;
		const sectionPending = state.host === 'section' || state.pendingHost === 'section';
		if (preferTab) {
			setHost('tab');
		}
		else if (sectionPending) {
			setHost('section'); // re-docks into the now-active view (idempotent)
		}
		else if (state.host === 'tab') {
			setHost('tab');
		}
		else if (state.host === 'panel') {
			setHost('panel');
		}
		else if (rememberedHost() === 'section') {
			setHost('section'); // user's preferred home (persists restarts) — docks, fallback included
		}
		else {
			setHost('panel');
		}
	}

	/**
	 * Open (or reveal) the session surface.
	 * @param {'list'|'reader'} mode
	 * @param {number|null} itemID - the article the reader tab shows.
	 * @param {object} [options]
	 * @param {string} [options.askText] - prefill the composer with this text
	 *   WITHOUT sending (「问 AI」flow; reader mode only in practice).
	 * @returns {Promise<boolean>} whether the ask prefill was confirmed
	 *   (true also for plain opens once navigation confirmed; false when the
	 *   prefill/navigation could not be confirmed — degraded instances etc.).
	 */
	async function open(mode, itemID = null, { onStatus = null, askText = null } = {}) {
		const win = Zotero.getMainWindow();
		if (!win) return false;
		state.window = win;
		ensurePanel(win);
		surface();

		if (degraded()) {
			// External instance without the bridge: chat-only, native UI flow.
			state.current = { mode, itemID, sessionId: null, title: '' };
			refreshStatus();
			void refreshSelector();
			try {
				await ensurePageLoaded();
			}
			catch (e) {
				log('degraded page load failed', e?.message ?? e);
			}
			return false;
		}

		// Resolve the session for this open.
		let sessionId = null;
		// Only reader sessions get a creation-time title (the article name, a
		// deliberate pin). List-mode sessions stay untitled so dsh's title
		// service can name them after the first exchange — a rename here would
		// pin the title and permanently disable auto-titling.
		let title = '';
		if (mode === 'reader' && itemID) {
			const bound = getBinding(itemID);
			if (bound && await resolveSession(bound)) {
				sessionId = bound;
			}
		}
		if (!sessionId) {
			if (mode === 'reader' && itemID) title = itemTitle(itemID) || '';
			sessionId = await createSession(title);
			if (mode === 'reader' && itemID) setBinding(itemID, sessionId);
		}

		state.current = { mode, itemID, sessionId, title };

		// Ground the assistant's system-prompt guidance in what the user is
		// looking at (reader mode names the open article). Await so the very
		// first message of the session already carries the right context.
		await pushChatContext();

		refreshStatus();
		void refreshSelector();
		void sweepEmptySessions(); // clear the placeholders this open displaced
		const navOk = await navigateToSession(sessionId, { askText: askText || null });
		startObserving();
		return navOk;
	}

	/** Open the surface focused on a specific existing session (e.g. the refetch assistant). */
	async function openOnSession(sessionId, { title = null } = {}) {
		const win = Zotero.getMainWindow();
		if (!win) return;
		state.window = win;
		ensurePanel(win);
		surface();
		state.current = { mode: 'list', itemID: null, sessionId, title: title ?? '' };
		void pushChatContext();
		refreshStatus();
		void refreshSelector();
		await navigateToSession(sessionId);
		startObserving();
	}

	function close() {
		setHost(null);
	}

	return {
		open, openOnSession, close, createSession, listSessions, setHost,
		ensureSectionRegistered, focusSection, state,
	};
})();
