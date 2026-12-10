// dsh-in-zotero — plugin entry. Wires the wake buttons (items toolbar + reader
// toolbar), the context-menu action, the bridge endpoints, and the reader
// translate popup, then keeps everything alive until shutdown.

DSH.UI = (() => {
	const { log } = DSH.Util;

	const TOOLBAR_BUTTON_ID = 'zotero-tb-dsh-open';
	const READER_BUTTON_TITLE = 'DSH 会话（本文献）';
	const PREFS_PANE_ID = 'dsh-in-zotero';

	/** Register the settings pane; Zotero.PreferencePanes may not exist yet
	 * during early plugin startup, so callers retry until it sticks. */
	function registerPrefsPaneOnce() {
		try {
			if (typeof Zotero.PreferencePanes?.register !== 'function') return false;
			Zotero.PreferencePanes.register({
				id: PREFS_PANE_ID,
				pluginID: ctx.ID,
				src: ctx.rootURI + 'content/prefsPane.xhtml',
				scripts: [ctx.rootURI + 'content/prefsPane.js'],
				label: 'dsh-in-zotero',
				defaultXUL: true, // fragment uses bare XUL (html: prefix for HTML)
			});
			log('preference pane registered');
			return true;
		}
		catch (e) {
			log('preference pane register failed', e?.message ?? String(e), (e?.stack ?? '').slice(0, 400));
			return true; // it exists but refused us — retrying won't help
		}
	}

	async function ensurePrefsPane() {
		for (let tries = 0; tries < 20; tries++) {
			if (registerPrefsPaneOnce()) return;
			await Zotero.Promise.delay(3000);
		}
		log('preference pane never became available');
	}

	// --- items toolbar wake button ---------------------------------------------

	function ensureToolbarButton(win) {
		const doc = win.document;
		if (doc.getElementById(TOOLBAR_BUTTON_ID)) return;
		const toolbar = doc.getElementById('zotero-items-toolbar');
		if (!toolbar) {
			log('items toolbar not found yet');
			return;
		}
		const button = doc.createXULElement('toolbarbutton');
		button.id = TOOLBAR_BUTTON_ID;
		button.className = 'zotero-tb-button';
		button.setAttribute('tooltiptext', '打开 DSH 会话界面');
		button.setAttribute('style', 'list-style-image: url(chrome://dsh-in-zotero/content/icons/icon.svg)');
		button.addEventListener('command', () => {
			// 按宿主分派：详情栏 = 快速定位（连点都是定位，不隐藏不切宿主——
			// 隐藏走栏目自身的宿主切换按钮）；悬浮窗 = 显示/隐藏 toggle（页面 +
			// sidecar 保活，下次秒开）；其他 = 打开（section 在途时 surface 会
			// 落回详情栏）。
			const s = DSH.SessionWindow.state;
			if (s.host === 'section') {
				void DSH.SessionWindow.focusSection();
			}
			else if (s.host === 'panel') {
				DSH.SessionWindow.close();
			}
			else {
				void openSessionWindow('list');
			}
			// Tooltip 跟随本次点击后的语义（下次 hover 生效）。
			const host = DSH.SessionWindow.state.host;
			button.setAttribute('tooltiptext',
				host === 'section' ? '定位 DSH 会话栏目（详情栏显示中，点击滚动到位）'
					: host === 'panel' ? '收起 DSH 悬浮对话窗（dsh 继续在后台运行）'
						: '打开 DSH 会话界面');
		});
		// "在『新建条目』『通过标识符添加条目』那条按钮组的最后"：append after the
		// note-add button, before the flexible spacer / search box.
		const noteAdd = doc.getElementById('zotero-tb-note-add');
		if (noteAdd && noteAdd.nextSibling) {
			toolbar.insertBefore(button, noteAdd.nextSibling);
		}
		else if (noteAdd) {
			toolbar.appendChild(button);
		}
		else {
			toolbar.appendChild(button);
		}
		log('toolbar button added');
	}

	// --- reader wake button (left of 外观 / Appearance) ----------------------------

	const READER_BUTTON_STYLE = `
.dsh-reader-button {
	position: relative;
	display: inline-flex; align-items: center; justify-content: center;
	width: 28px; height: 28px; margin-inline-end: 2px;
	border: none; border-radius: 5px; background: transparent;
	cursor: pointer; padding: 0;
}
.dsh-reader-button:hover { background: var(--fill-quinary); }
.dsh-reader-button svg { width: 18px; height: 18px; display: block; }
`;

	function ensureReaderButtonStyle(doc) {
		if (doc.getElementById('dsh-reader-button-style')) return;
		const style = doc.createElement('style');
		style.id = 'dsh-reader-button-style';
		style.textContent = READER_BUTTON_STYLE;
		doc.documentElement.appendChild(style);
	}

	function onRenderToolbar(event) {
		const { doc, append } = event;
		try {
			ensureReaderButtonStyle(doc);
			const button = doc.createElement('button');
			button.className = 'toolbar-button dsh-reader-button';
			button.title = READER_BUTTON_TITLE;
			button.innerHTML = `<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">
				<rect x="0.75" y="0.75" width="14.5" height="14.5" rx="3.25" fill="#4D6BFE" stroke="#3a54cc" stroke-width="0.6"/>
				<path d="M8 3.1c-2.7 0-4.9 1.95-4.9 4.35 0 1.3.65 2.47 1.68 3.25l-.43 1.9 2.02-1.02c.51.14 1.06.22 1.63.22 2.7 0 4.9-1.95 4.9-4.35S10.7 3.1 8 3.1z" fill="#fff"/>
				<path d="M6.55 5.5v4.1h.92c1.05 0 1.7-.72 1.7-2.05 0-1.34-.65-2.05-1.7-2.05zm.75.72h.11c.6 0 .93.37.93 1.33s-.33 1.33-.93 1.33h-.11z" fill="#4D6BFE"/>
			</svg>`;
			button.addEventListener('click', () => {
				const reader = event.reader;
				const itemID = reader?.itemID ?? reader?._item?.id ?? null;
				void openSessionWindow('reader', itemID);
			});
			append(button);
		}
		catch (e) {
			log('reader toolbar render failed', e);
		}
	}

	// --- session window opening -------------------------------------------------

	async function openSessionWindow(mode, itemID = null) {
		// When dsh is already warm the open is instant — stay silent instead of
		// flashing a "starting" toast over the panel.
		const warm = DSH.Sidecar.isReady();
		const progress = warm ? null : DSH.Util.toast('DSH', '正在启动 dsh…');
		try {
			await DSH.Sidecar.ensureStarted({
				onStatus: (s) => progress?.update(s),
			});
			await DSH.SessionWindow.open(mode, itemID, { onStatus: (s) => progress?.update(s) });
			progress?.done('DSH 就绪');
		}
		catch (e) {
			log(`openSessionWindow failed: ${e?.message ?? e}\n${e?.stack ?? ''}`);
			progress?.error(`启动失败：${e.message}`);
			if (!progress) DSH.Util.toast('DSH', `打开失败：${e.message}`);
		}
	}

	// --- settings ----------------------------------------------------------------

	function openSettings() {
		try {
			Zotero.Utilities.Internal.openPreferences(PREFS_PANE_ID);
		}
		catch (e) {
			log('openPreferences failed', e?.message ?? e);
			try {
				Zotero.Utilities.Internal.openPreferences();
			}
			catch (e2) {
				DSH.Util.toast('DSH', '请在 Zotero 设置中查找 dsh-in-zotero');
			}
		}
	}

	return { ensureToolbarButton, onRenderToolbar, openSessionWindow, openSettings, ensurePrefsPane };
})();

// --- Zotero HTTP server prerequisite -----------------------------------------

// Zotero's HTTP server (the「允许其他程序与 Zotero 通信」toggle) is the only
// channel the sidecar's tools have into the library — every zotero_* tool
// calls back over /dsh-bridge/* on 127.0.0.1:<port>. Zotero gates it solely
// at startup (`if (Prefs.get('httpServer.enabled')) await Zotero.Server.init()`
// in xpcom/zotero.js) and ships no runtime pref observer; even Zotero's own
// prefs UI enables it by setting the pref and then quitting the app. The
// safe read is DSH.Util.httpServerPort() (the port getter throws while the
// server is down — see util.js); null here means "tools cannot reach us".

/** One-click enable: persist the pref (what Zotero itself would save), then
 * start the listener through Zotero.Server.init() — the exact call startup
 * makes when the pref is on, and idempotent. Resolves to the listening port,
 * or null when the bind failed. Toasts the outcome (also the debug path's
 * visible feedback).
 *
 * Zotero.Server.init() swallows bind errors (it just leaves the server off),
 * and the default port 23119 is commonly squatted by other Zotero-aware tools
 * that start before Zotero does — so when the preferred port fails, try the
 * rest of Zotero's official port range (23119–23131): the Connector and the
 * WPS add-in both probe it. The pref itself is left alone, so Zotero goes back
 * to its default port as soon as it is free again. */
const HTTP_PORT_RANGE = Array.from({ length: 13 }, (_, i) => 23119 + i);

async function enableHttpServer() {
	try {
		Zotero.Prefs.set('httpServer.enabled', true);
	}
	catch (e) {
		DSH.Util.log('httpServer.enabled pref set failed', e?.message ?? e);
	}
	const preferred = Number(Zotero.Prefs.get('httpServer.port')) || 23119;
	let usedPort = null;
	for (const port of [preferred, ...HTTP_PORT_RANGE.filter((p) => p !== preferred)]) {
		try {
			await Zotero.Server.init(port);
		}
		catch (e) {
			DSH.Util.log(`Zotero.Server.init(${port}) failed`, e?.message ?? e);
		}
		if (DSH.Util.httpServerPort() != null) {
			usedPort = port;
			break;
		}
	}
	if (usedPort != null) {
		DSH.Util.toast('DSH', usedPort === preferred
			? `已启用 Zotero 本地通信服务（端口 ${usedPort}），AI 功能现在可用`
			: `已启用 Zotero 本地通信服务：默认端口 ${preferred} 被其他程序占用，已改用端口 ${usedPort}（AI 功能现在可用）`);
	}
	else {
		DSH.Util.toast('DSH', '启用未生效（端口可能被占用），请重启 Zotero 后重试');
	}
	return usedPort;
}

/** Startup check: when the HTTP server is not listening, explain what breaks
 * and offer one-click enable. Runs once per session from onStartup (delayed
 * so it never fights boot); 「不再提示」 persists suppressHttpServerPrompt.
 *
 * If the pref is ON but nothing is listening, the user never turned the server
 * off — Zotero just failed to bind its port at startup (another program
 * squatting 23119). That is repaired silently here instead of being reported
 * as "未开启", and never shows a prompt. */
async function checkHttpServerPrereq() {
	try {
		if (DSH.Util.httpServerPort() != null) return; // listening — nothing to do
		if (Zotero.Prefs.get('httpServer.enabled')) {
			DSH.Util.log('http server pref is on but nothing is listening (port taken?) — starting it');
			await enableHttpServer();
			return;
		}
		if (DSH.Util.prefGet('suppressHttpServerPrompt', false)) return;
		const win = Zotero.getMainWindow();
		if (!win || typeof Services.prompt?.confirmEx !== 'function') {
			DSH.Util.log('http server off: no main window / prompt service, skipping');
			return;
		}
		const ps = Services.prompt;
		const port = Zotero.Prefs.get('httpServer.port') ?? 23119;
		const flags = ps.BUTTON_POS_0 * ps.BUTTON_TITLE_IS_STRING
			+ ps.BUTTON_POS_1 * ps.BUTTON_TITLE_IS_STRING;
		const check = { value: false };
		const pick = ps.confirmEx(win, 'dsh-in-zotero',
			`Zotero 的本地通信服务未开启（HTTP 服务器，端口 ${port}）。`
			+ '本插件的 AI 功能依赖它读写文库——会话里的检索/入库/改条目/定位高亮、'
			+ '「AI 重新获取元数据」都将无法使用（划词翻译和纯聊天不受影响）。\n\n'
			+ '要现在启用吗？立即生效，无需重启 Zotero；该服务只监听本机 127.0.0.1，不对外开放。',
			flags, '启用', '暂不', null, '不再提示', check);
		if (check.value) DSH.Util.prefSet('suppressHttpServerPrompt', true);
		if (pick !== 0) {
			DSH.Util.log('http server off: user declined enable');
			return;
		}
		await enableHttpServer();
	}
	catch (e) {
		DSH.Util.log('http server prereq check failed', e?.message ?? e);
	}
}

// ---------------------------------------------------------------------------- hooks

Zotero.DSHinZotero = {
	/** Stop the sidecar now; the next open restarts it under current prefs
	 * (used by the cleanup flows, where a restart would immediately re-spawn
	 * the runtime that was just uninstalled). */
	async restartSidecar() {
		try {
			DSH.Sidecar.stop();
			DSH.Util.toast('DSH', '已停止 dsh 服务；下次打开时按新设置启动');
		}
		catch (e) {
			DSH.Util.log('restartSidecar failed', e);
		}
	},
	/** Stop AND restart right away under current prefs (the settings pane's
	 * 「保存设置并重启服务」 button). onStatus receives start-sequence lines
	 * so the pane can show progress. Throws when the restart fails. */
	async restartNow({ onStatus } = {}) {
		DSH.Sidecar.stop();
		await DSH.Sidecar.ensureStarted({ onStatus });
		DSH.Util.toast('DSH', '已按新设置重启 dsh 服务');
	},
	/** Detection snapshot for the settings pane (desktop install, bundled
	 * runtime readiness, effective mode). */
	dshSourceInfo() {
		return DSH.Sidecar.sourceInfo();
	},
	dshPluginDir() {
		return DSH.Sidecar.pluginDir();
	},
	/** Cleanup snapshot for the settings pane (what this plugin installed). */
	dshCleanupInfo() {
		return DSH.Sidecar.cleanupInfo();
	},
	/** One-click uninstall of the npm runtime the plugin installed. */
	uninstallBundledRuntime() {
		return DSH.Sidecar.removeBundledRuntime();
	},
	/** Install the npm runtime on demand (counterpart of the uninstall button).
	 * onStatus receives progress lines; resolves when installed or already
	 * present. */
	installBundledRuntime(onStatus) {
		return DSH.Sidecar.ensureRuntime(onStatus, true);
	},
	/** Open a folder picker from the settings pane and return the chosen path
	 * (or null on cancel). The pane passes its own window as the parent. */
	pickFolder(win, title) {
		return DSH.Sidecar.pickFolder(win, title);
	},
	/** Open the wish/bugfix session (settings pane's 「新功能许愿 / bug 修复」
	 * button): a fresh dsh session whose opening briefing points the agent at
	 * this plugin's own repo (ask what the user wants → implement → offer a
	 * PR). Surfaced as the floating panel over the main window. */
	async openWishSession() {
		const warm = DSH.Sidecar.isReady();
		const progress = warm ? null : DSH.Util.toast('DSH', DSH.Sidecar.withColdHint('正在启动 dsh…'));
		try {
			await DSH.Sidecar.ensureStarted({ onStatus: (s) => progress?.update(s) });
			const result = await DSH.Sidecar.plugin('task.wish', {});
			progress?.done('DSH 就绪');
			await DSH.SessionWindow.openOnSession(result.sessionId, { title: result.title });
			// The settings pane is its own window — raise the main window so the
			// floating panel it just opened is actually in front of the user.
			Zotero.getMainWindow()?.focus();
		}
		catch (e) {
			DSH.Util.log('openWishSession failed', e);
			progress?.error(`打开失败：${e.message}`);
			if (!progress) DSH.Util.toast('DSH', `打开许愿会话失败：${e.message}`);
		}
	},
	/** Remove the configured local dsh package dir (and its reference). */
	uninstallCustomDir() {
		return DSH.Sidecar.removeCustomDir();
	},
	/** Registered dsh models (settings pane's translate-model picker). */
	listModels() {
		return DSH.Sidecar.listModels();
	},
	/** Installed plugin version (settings pane's update section shows it next
	 * to the remote latest). */
	version() {
		return ctx.VERSION;
	},
	/** Check GitHub for a newer release; opts.install downloads & installs it.
	 * opts.forceVersion fakes the installed version (debug/testing). */
	checkUpdate(opts = {}) {
		return DSH.Update.check(opts);
	},
	/** Zotero HTTP server state for diagnostics (debug.httpserver): listening
	 * port (null = not running), and what the pref says. */
	httpServerStatus() {
		const port = DSH.Util.httpServerPort();
		return { listening: port != null, port, pref: !!Zotero.Prefs.get('httpServer.enabled') };
	},
	/** One-click enable of Zotero's HTTP server (debug/settings flows). See
	 * enableHttpServer() — live effect, no restart. */
	enableHttpServer() {
		return enableHttpServer();
	},
	/** 把 dsh 桥插件装进一个标准 dsh profile（target: 'desktop'（默认）|
	 * 'web'）——设置面板「标准 dsh 连接」安装按钮的执行端。 */
	installBridgeToDsh(target = 'desktop') {
		return DSH.DshInstall.install(target);
	},
	/** 从一个标准 dsh profile 卸载 dsh 桥插件（target 同上）。 */
	uninstallBridgeFromDsh(target = 'desktop') {
		return DSH.DshInstall.uninstall(target);
	},
	/** 标准 dsh 安装状态快照（设置面板显示用）。 */
	dshInstallInfo() {
		return DSH.DshInstall.info();
	},
	hooks: {
		onStartup() {
			DSH.Util.log('starting', ctx.VERSION);

			// Bridge endpoints must exist before the sidecar starts (its tools
			// call back into them).
			try {
				DSH.Bridge.register();
			}
			catch (e) {
				DSH.Util.log('bridge register failed', e);
			}

			// Word citation formatting endpoints (headless citeproc driver for
			// the zotero_word_* agent tools). Independent of the sidecar.
			try {
				DSH.Word.register();
			}
			catch (e) {
				DSH.Util.log('word bridge register failed', e);
			}

			// Prerequisite: Zotero's HTTP server must be on for the tools to
			// reach the bridge. Delayed past boot so the dialog never interrupts
			// startup; toast-level feedback only.
			Zotero.Promise.delay(8000).then(() => checkHttpServerPrereq()).catch(() => {});

			// Weekly update check (GitHub releases; CDN download fallback).
			try {
				DSH.Update.register();
			}
			catch (e) {
				DSH.Util.log('update register failed', e);
			}

			// Standard-dsh bridge heal: every profile that REGISTERS the
			// bundle (installed via the settings-pane buttons, or by hand
			// following the README) gets its payload version-synced with this
			// plugin on every startup — self-heals pruned copies and post-
			// update drift. Never adds/removes rows: disk state is the choice.
			// Delayed past boot; silent; cheap when nothing is registered.
			Zotero.Promise.delay(15000).then(() => DSH.DshInstall.ensure()).catch(() => {});

			// Settings pane (dsh source: bundled runtime / local install /
			// attach to a running instance; node path; translate options).
			void DSH.UI.ensurePrefsPane();

			// Item-pane custom section (详情栏 host): registering at startup
			// makes the section exist in every item pane Zotero renders (library
			// + reader tabs). It stays hidden until the session surface is
			// switched there.
			try {
				DSH.SessionWindow.ensureSectionRegistered();
			}
			catch (e) {
				DSH.Util.log('section register failed', e);
			}

			// Reader hooks: wake button (renders left of 外观) + 译 popup.
			try {
				Zotero.Reader.registerEventListener('renderToolbar', DSH.UI.onRenderToolbar, ctx.ID);
			}
			catch (e) {
				DSH.Util.log('renderToolbar listener failed', e);
			}
			try {
				DSH.Translate.register();
			}
			catch (e) {
				DSH.Util.log('translate register failed', e);
			}

			// Windows already open at plugin startup never receive Zotero's
			// onMainWindowLoad (it only fires for windows opened later), so wire
			// them here — idempotent via the button-id guard inside.
			for (const win of Zotero.getMainWindows()) {
				try {
					Zotero.DSHinZotero.hooks.onMainWindowLoad(win);
				}
				catch (e) {
					DSH.Util.log('existing window wiring failed', e);
				}
			}

			// Stop the sidecar when Zotero exits.
			Zotero.addShutdownListener(() => {
				try { DSH.Sidecar.stop(); } catch (e) { /* best effort */ }
			});

			// Background pre-warm: boot the engine while Zotero is idle so the
			// first wake click / selection-translate is instant instead of paying
			// the ~4 s engine start on the user's critical path. Deliberately
			// delayed past startup; skipped when the source is not yet determined
			// (would pop the first-run choice dialog), keepRunning is off (nothing
			// would persist), or the user disabled it. Failures stay silent — a
			// later real action retries through ensureStarted. No UI callbacks:
			// onStatus is a no-op so no strip/popup chatter appears on boot.
			if (DSH.Util.prefGet('warmStart', true) && DSH.Util.prefGet('keepRunning', true)) {
				void (async () => {
					try {
						await Zotero.Promise.delay(2500);
						if (DSH.Sidecar.isReady()) return;
						if (!(await DSH.Sidecar.hasReadySource())) {
							DSH.Util.log('warm start skipped: dsh source not determined yet');
							return;
						}
						DSH.Util.log('warm start: booting dsh in background');
						await DSH.Sidecar.ensureStarted({ rootURI, onStatus: () => {} });
						DSH.Util.log('warm start: sidecar ready');
					}
					catch (e) {
						DSH.Util.log('warm start failed (will retry on demand)', e?.message ?? e);
					}
				})();
			}

			// Persist the bridge token next to the plugin data (same local trust
			// boundary as the Zotero prefs it already lives in) so local test
			// harnesses and diagnostics can find it deterministically.
			void (async () => {
				try {
					await DSH.Util.writeTextFile(
						DSH.Util.joinPath(DSH.Sidecar.dataDir(), 'bridge-token'),
						DSH.Sidecar.bridgeToken()
					);
				}
				catch (e) {
					DSH.Util.log('token file write failed', `${e?.name ?? '?'}: ${e?.message ?? e}`, (e?.stack ?? '').split('\n').slice(0, 3).join(' | '));
				}
			})();
		},

		/** Called by bootstrap.js only in e2e mode (DSH_IN_ZOTERO_E2E=1). */
		onE2E() {
			try { DSH.E2E.register(); }
			catch (e) { DSH.Util.log('e2e hook register failed', e); }
		},

		onMainWindowLoad(win) {
			try {
				DSH.UI.ensureToolbarButton(win);
			}
			catch (e) {
				DSH.Util.log('toolbar button failed', e);
			}
			try {
				DSH.Refetch.ensureMenuItem(win);
			}
			catch (e) {
				DSH.Util.log('context menu failed', e);
			}
			// The items toolbar is built dynamically in some layouts; retry briefly.
			let tries = 0;
			const timer = win.setInterval(() => {
				tries += 1;
				if (win.document.getElementById('zotero-tb-dsh-open') || tries > 20) {
					win.clearInterval(timer);
					return;
				}
				try { DSH.UI.ensureToolbarButton(win); } catch (e) { /* retry */ }
			}, 500);

			// Load the stylesheet for the session window strip.
			try {
				const link = win.document.createElement('link');
				link.rel = 'stylesheet';
				link.href = 'chrome://dsh-in-zotero/content/dsh.css';
				win.document.documentElement.appendChild(link);
			}
			catch (e) {
				DSH.Util.log('stylesheet failed', e);
			}

			// Fluent strings for the details-pane section header/sidenav: Zotero
			// registers locale/<lang>/*.ftl into the unified plugin L10n source,
			// but the window document must list the resource id to resolve the
			// ids (section-dsh-chat / sidenav-dsh-chat / pane-dsh-chat).
			try {
				win.document.l10n?.addResourceIds?.(['dsh-in-zotero.ftl']);
			}
			catch (e) {
				DSH.Util.log('l10n resource failed', e);
			}
		},

		onMainWindowUnload(win) {
			try {
				const button = win.document.getElementById('zotero-tb-dsh-open');
				button?.remove();
				win.document.getElementById('dsh-in-zotero-refetch-menu')?.remove();
				win.document.getElementById('dsh-in-zotero-refetch-menu-separator')?.remove();
				try { win.document.l10n?.removeResourceIds?.(['dsh-in-zotero.ftl']); } catch (e) { /* cosmetic */ }
			}
			catch (e) { /* window is closing anyway */ }
		},

		onShutdown() {
			try { DSH.Sidecar.stop(); } catch (e) { /* best effort */ }
		try { DSH.Bridge.unregister(); } catch (e) { /* best effort */ }
		try { DSH.Word.unregister(); } catch (e) { /* best effort */ }
			try { DSH.E2E?.unregister(); } catch (e) { /* only present in e2e mode */ }
			try { Zotero.Reader.unregisterEventListener?.('renderToolbar', DSH.UI.onRenderToolbar); } catch (e) { /* best effort */ }
			try { Zotero.Notifier.unregisterObserver('dsh-in-zotero-tabs'); } catch (e) { /* best effort */ }
			// Tear down the session surface (tab first: its onClose swaps the
			// page back, then the whole panel tree goes away with the browser;
			// the details-pane package/fallback and the section registration
			// follow).
			try {
				const s = DSH.SessionWindow.state;
				if (s.tab && s.window) s.window.Zotero_Tabs.close(s.tab.id);
				if (s.observeTimer) clearInterval(s.observeTimer);
				s.section?.pkg?.remove();
				s.panel?.root?.remove();
				// No-selection fallback home must never outlive the plugin —
				// Zotero's own deck has to come back.
				const win = Zotero.getMainWindow();
				win?.document?.querySelector('#zotero-item-pane > .dsh-itempane-fallback')?.remove();
				const deck = win?.document?.getElementById('zotero-item-pane-content');
				if (deck) deck.hidden = false;
				const sectionId = DSH.SessionWindow.ensureSectionRegistered?.id;
				if (sectionId) Zotero.ItemPaneManager?.unregisterSection?.(sectionId);
			}
			catch (e) { /* window may already be gone */ }
			delete Zotero.DSHinZotero;
		},
	},
};
