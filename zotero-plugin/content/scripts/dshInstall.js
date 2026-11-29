// dsh-in-zotero — push the dsh bridge payload (the zotero_* tool bundle
// "dsh-in-zotero") into the user's STANDARD dsh installs, so their
// everyday dsh — the desktop app (profile `desktop`) or npm `dsh web`
// (profile `web`) — gains the Zotero tools and auto-connects back to this
// running Zotero. This is the "reverse" direction of the embedded sidecar:
// no process is spawned here, only files plus one registration write.
//
// Registration writes BOTH, in one package.json edit:
//   * `dsh.profile.bundles` row  — what the engine actually loads;
//   * `dependencies["dsh-in-zotero"] = "^<version>"` — REQUIRED for
//     dsh's plugin manager to classify the bundle as INSTALLED (its test is
//     literally `dependencies.includes(name)`; a bundles-only registration
//     lands the plugin in the "built-in" group and shows it as not
//     installed). The package is published to npm (release CI, trusted
//     publisher), so any later pnpm run inside the profile resolves the
//     entry instead of fighting it.
//
// The payload itself is still physically copied into
// <profile>/node_modules/dsh-in-zotero/ (version-stamped): instant,
// offline, no pnpm/Node dependency. When pnpm later (re)installs the
// registry copy over it, that is the same package — the heal pass only
// re-seeds in the UPGRADE direction and never downgrades an npm-delivered
// newer payload.
//
// Mechanism (verified against deepseek-harness packages/boot/app-boot/src/
// profile.ts — loadProfileDirectory / resolveBundleDir / initProfile — and
// packages/boot/plugin-manager readBundles):
//   * a profile is ~/.dsh/profiles/<name>; its package.json's
//     dsh.profile.bundles array IS the engine-side plugin registry;
//   * a bundle resolves from <profile>/node_modules/<pkg>/ BY NAME —
//     dependencies only matter to pnpm and the plugin manager UI;
//   * the desktop Host runs with HMR watching the profile's package.json —
//     the registration edit hot-loads the bundle into a RUNNING desktop dsh;
//     the CLI (`dsh web`) has no HMR and picks it up on next start;
//   * a bundle dir that vanishes anyway (e.g. a pnpm prune) is only SKIPPED
//     with a stderr warning — never a boot failure — and the startup heal
//     pass re-seeds it.
//
// Disk state IS the management state — there is no on/off pref: the settings
// pane's Install button writes files + registration (and the profile is
// managed from then on), Uninstall removes both (and it is unmanaged).
// ensure() only ever version-syncs profiles that already REGISTER the
// bundle; it never adds or removes a registration on its own.
//
// The standard dsh home is always the real ~/.dsh: the dshHome PREF only
// isolates the embedded sidecar and never relocates the user's own dsh.

DSH.DshInstall = (() => {
	const BUNDLE = 'dsh-in-zotero';
	// The 0.1.30 pre-rename registration ("dsh-in-zotero-bridge"). Profiles
	// carrying it are migrated to BUNDLE by install()/ensure(); uninstall()
	// strips both. The legacy payload dir is removed by copyPayload.
	const LEGACY_BUNDLE = 'dsh-in-zotero-bridge';
	const TARGETS = ['desktop', 'web'];

	// Byte-compatible with the engine's own initProfile templates (profile.ts
	// PROFILE_PATCH_TEMPLATE / PROFILE_PNPM_WORKSPACE) so a pre-created `web`
	// profile is indistinguishable from one dsh initialized itself.
	const PROFILE_PATCH_TEMPLATE = [
		'# Your patch layer for this dsh profile, applied after every bundle layer:',
		'# a top-level YAML array of loader patch entries (id-targeted config',
		'# overrides, disables, and insert lists; `!!js` expressions allowed).',
		'[]',
		'',
	].join('\n');
	const PROFILE_PNPM_WORKSPACE = [
		'packages:',
		'  - .',
		'',
		'nodeLinker: hoisted',
		'autoInstallPeers: false',
		'',
	].join('\n');

	function standardHome() {
		return DSH.Util.joinPath(DSH.Util.homeDir(), '.dsh');
	}

	function profileDir(name) {
		return DSH.Util.joinPath(standardHome(), 'profiles', name);
	}

	function bundleDir(dir) {
		return DSH.Util.joinPath(dir, 'node_modules', BUNDLE);
	}

	function legacyBundleDir(dir) {
		return DSH.Util.joinPath(dir, 'node_modules', LEGACY_BUNDLE);
	}

	/** Validate a target name → its profile dir (existence rules differ:
	 * `web` may be pre-created from the engine template on explicit install;
	 * `desktop` belongs to the desktop app and is never created here). */
	async function resolveTargetDir(name) {
		if (!TARGETS.includes(name)) {
			throw new Error(`未知 dsh 目标: ${name}（可选 desktop / web）`);
		}
		if (!(await DSH.Util.pathExists(standardHome()))) {
			throw new Error('未检测到本机 dsh（~/.dsh 不存在）。请先安装并运行一次 dsh 桌面版或 dsh web，再安装连接插件。');
		}
		if (name === 'desktop'
			&& !(await DSH.Util.pathExists(DSH.Util.joinPath(profileDir('desktop'), 'package.json')))) {
			throw new Error('未检测到 dsh 桌面版 profile（~/.dsh/profiles/desktop）。请先安装并至少运行一次 dsh 桌面版，或改选 dsh web。');
		}
		return profileDir(name);
	}

	/** Create the web-profile skeleton exactly the way the engine would
	 * (official `web` template: base + web-app). Our bundle row is NOT part of
	 * the skeleton — install() adds it explicitly AFTER the payload files
	 * land (the files-first, manifest-after discipline). */
	async function initProfileDir(dir) {
		const manifestPath = DSH.Util.joinPath(dir, 'package.json');
		if (!(await DSH.Util.pathExists(manifestPath))) {
			await DSH.Util.writeTextFile(manifestPath, JSON.stringify({
				name: 'dsh-profile-web',
				private: true,
				dependencies: {},
				dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
			}, null, 2) + '\n');
		}
		if (!(await DSH.Util.pathExists(DSH.Util.joinPath(dir, 'cordis.patch.yml')))) {
			await DSH.Util.writeTextFile(DSH.Util.joinPath(dir, 'cordis.patch.yml'), PROFILE_PATCH_TEMPLATE);
		}
		if (!(await DSH.Util.pathExists(DSH.Util.joinPath(dir, 'pnpm-workspace.yaml')))) {
			await DSH.Util.writeTextFile(DSH.Util.joinPath(dir, 'pnpm-workspace.yaml'), PROFILE_PNPM_WORKSPACE);
		}
	}

	async function readManifest(dir) {
		const manifest = JSON.parse(await DSH.Util.readTextFile(DSH.Util.joinPath(dir, 'package.json')));
		if (!manifest || typeof manifest !== 'object') {
			throw new Error(`dsh profile 的 package.json 不是 JSON 对象（${dir}）`);
		}
		return manifest;
	}

	/** Add/remove the full registration (bundle row + dependencies entry) in
	 * one package.json write, preserving every other field. The dependencies
	 * entry is what dsh's plugin manager reads to classify the bundle as
	 * INSTALLED — without it the plugin shows up under「内置插件」. Returns
	 * whether the manifest changed. */
	async function upsertRegistration(dir, add, version) {
		const manifestPath = DSH.Util.joinPath(dir, 'package.json');
		const manifest = await readManifest(dir);
		const bundles = manifest?.dsh?.profile?.bundles;
		if (!Array.isArray(bundles)) {
			throw new Error(`dsh profile 的 package.json 缺少 dsh.profile.bundles 数组（${dir}），为避免破坏未知结构未做改动`);
		}
		let changed = false;
		if (add) {
			// Migrate a pre-rename row: the legacy name comes off, ours goes on.
			const legacyIndex = bundles.indexOf(LEGACY_BUNDLE);
			if (legacyIndex >= 0) {
				bundles.splice(legacyIndex, 1);
				changed = true;
			}
			if (!bundles.includes(BUNDLE)) {
				bundles.push(BUNDLE);
				changed = true;
			}
			if (!manifest.dependencies || typeof manifest.dependencies !== 'object') manifest.dependencies = {};
			if (Object.prototype.hasOwnProperty.call(manifest.dependencies, LEGACY_BUNDLE)) {
				delete manifest.dependencies[LEGACY_BUNDLE];
				changed = true;
			}
			// Pin the dependency ONLY when absent or non-registry: never
			// rewrite whatever pnpm recorded for an existing install (it
			// could be a git/link spec the user deliberately chose).
			const existing = manifest.dependencies[BUNDLE];
			if (existing === undefined || (!String(existing).startsWith('^') && !String(existing).startsWith('~'))) {
				manifest.dependencies[BUNDLE] = `^${version}`;
				changed = true;
			}
		}
		else {
			const filtered = bundles.filter((name) => name !== BUNDLE && name !== LEGACY_BUNDLE);
			if (filtered.length !== bundles.length) {
				manifest.dsh.profile.bundles = filtered;
				changed = true;
			}
			for (const key of [BUNDLE, LEGACY_BUNDLE]) {
				if (manifest.dependencies && Object.prototype.hasOwnProperty.call(manifest.dependencies, key)) {
					delete manifest.dependencies[key];
					changed = true;
				}
			}
		}
		if (changed) {
			await DSH.Util.writeTextFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
		}
		return changed;
	}

	/** Copy the payload out of the xpi's data-dir copy into the profile's
	 * node_modules (version-stamped; re-copies only when the version moved).
	 * The registry copy the npm package provides is the same content — an
	 * install only ever overwrites an OLDER payload, never a newer one. */
	async function copyPayload(dir, version = `${ctx.VERSION}`) {
		const target = bundleDir(dir);
		const marker = DSH.Util.joinPath(target, '.version');
		let fresh = false;
		try {
			if (await DSH.Util.pathExists(marker)) {
				fresh = (await DSH.Util.readTextFile(marker)).trim() === version;
			}
		}
		catch (e) { fresh = false; }
		if (!fresh) {
			const source = DSH.Sidecar.pluginDir();
			for (const rel of DSH.Sidecar.PLUGIN_FILES) {
				await DSH.Util.writeTextFile(
					DSH.Util.joinPath(target, rel),
					await DSH.Util.readTextFile(DSH.Util.joinPath(source, rel))
				);
			}
			await DSH.Util.writeTextFile(marker, version);
		}
		// Housekeeping: the pre-rename payload dir is dead weight once the
		// current name is seeded — its registration rows are migrated by
		// upsertRegistration()/ensure().
		if (await DSH.Util.pathExists(legacyBundleDir(dir))) {
			await DSH.Sidecar.removeDirRetry(legacyBundleDir(dir));
		}
		return !fresh;
	}

	/** Installed payload version in one profile dir (null when absent). */
	async function installedVersion(dir) {
		try {
			const marker = DSH.Util.joinPath(bundleDir(dir), '.version');
			if (!(await DSH.Util.pathExists(marker))) return null;
			return (await DSH.Util.readTextFile(marker)).trim() || null;
		}
		catch (e) { return null; }
	}

	async function bundleRegistered(dir) {
		try {
			const manifest = await readManifest(dir);
			const bundles = manifest?.dsh?.profile?.bundles ?? [];
			// A legacy-name row counts too — ensure()/install() migrate it.
			return bundles.includes(BUNDLE) || bundles.includes(LEGACY_BUNDLE);
		}
		catch (e) { return false; }
	}

	/** Compare dotted numeric versions ('0.1.2'); 1 = a>b, -1 = a<b, 0 = eq. */
	function compareVersions(a, b) {
		const pa = String(a ?? '').split('.').map(n => parseInt(n, 10) || 0);
		const pb = String(b ?? '').split('.').map(n => parseInt(n, 10) || 0);
		for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
			const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
			if (diff !== 0) return diff > 0 ? 1 : -1;
		}
		return 0;
	}

	/**
	 * Install into ONE named profile ('desktop' default | 'web'). The web
	 * profile is pre-created from the engine's own template when missing;
	 * desktop must already exist (the app owns its lifecycle). Installing
	 * never touches the other profile.
	 */
	async function install(name = 'desktop') {
		const dir = await resolveTargetDir(name);
		// The payload copy in the data dir comes from the xpi — make sure it
		// exists even if the embedded sidecar has never been started.
		await DSH.Sidecar.seedPlugin(ctx.rootURI);
		if (name === 'web' && !(await DSH.Util.pathExists(DSH.Util.joinPath(dir, 'package.json')))) {
			await initProfileDir(dir);
		}
		// Files FIRST, registration after: a running desktop dsh reconciles
		// the package.json change through HMR and must see a complete install.
		const filesUpdated = await copyPayload(dir);
		const registrationChanged = await upsertRegistration(dir, true, `${ctx.VERSION}`);
		DSH.Util.log(`standard-dsh bridge: ${name} ${filesUpdated || registrationChanged ? 'installed/updated' : 'up to date'} (v${ctx.VERSION})`);
		return {
			ok: true,
			target: name,
			dir,
			filesUpdated,
			registrationChanged,
			// false + installed:true = everything was already in place (the
			// startup heal may have adopted the registration moments earlier).
			alreadyInstalled: !filesUpdated && !registrationChanged,
			version: `${ctx.VERSION}`,
		};
	}

	/** Uninstall from ONE named profile (no-op when it was never installed). */
	async function uninstall(name = 'desktop') {
		if (!TARGETS.includes(name)) {
			throw new Error(`未知 dsh 目标: ${name}（可选 desktop / web）`);
		}
		const dir = profileDir(name);
		if (!(await DSH.Util.pathExists(DSH.Util.joinPath(dir, 'package.json')))) {
			return { ok: true, target: name, dir, gone: true };
		}
		// Registration FIRST (a running dsh's HMR unloads the row), files after.
		let registrationRemoved = false;
		try { registrationRemoved = await upsertRegistration(dir, false); }
		catch (e) { DSH.Util.log(`standard-dsh uninstall: manifest update failed (${name})`, e?.message ?? e); }
		const filesRemoved = await DSH.Sidecar.removeDirRetry(bundleDir(dir));
		// A pre-rename payload dir (if any) goes with it.
		await DSH.Sidecar.removeDirRetry(legacyBundleDir(dir));
		DSH.Util.log(`standard-dsh bridge: ${name} uninstalled (registration ${registrationRemoved ? 'removed' : 'absent'}, files ${filesRemoved ? 'removed' : 'absent'})`);
		return { ok: true, target: name, dir, registrationRemoved, filesRemoved };
	}

	/** Status snapshot for the settings pane / debug endpoint. */
	async function info() {
		const homeExists = await DSH.Util.pathExists(standardHome());
		const targets = [];
		for (const name of TARGETS) {
			const dir = profileDir(name);
			const exists = await DSH.Util.pathExists(DSH.Util.joinPath(dir, 'package.json'));
			if (!exists) {
				targets.push({
					profile: name,
					dir,
					exists: false,
					// web is offerable (pre-created on explicit install); desktop
					// belongs to the desktop app and must be initialized by it.
					installable: name === 'web' && homeExists,
					installed: false,
					version: null,
				});
				continue;
			}
			const version = await installedVersion(dir);
			const registered = await bundleRegistered(dir);
			targets.push({
				profile: name,
				dir,
				exists: true,
				installable: true,
				installed: registered && version !== null,
				// Stale = registered but payload version ≠ the Zotero plugin's —
				// the startup heal re-seeds it on the next Zotero launch.
				stale: registered && version !== null && version !== `${ctx.VERSION}`,
				version,
			});
		}
		return { home: standardHome(), homeExists, targets };
	}

	/** Startup heal: every standard profile that REGISTERS the bundle gets
	 * its payload re-seeded to the current version (self-heals pruned copies
	 * and version drift after plugin updates) and a missing dependencies
	 * entry adopted (0.1.30's bundles-only installs). Never adds or removes
	 * registrations — the disk state is the user's choice — and never
	 * overwrites a NEWER npm-delivered payload. Silent and cheap (two
	 * manifest reads). */
	async function ensure() {
		try {
			for (const name of TARGETS) {
				const dir = profileDir(name);
				if (!(await DSH.Util.pathExists(DSH.Util.joinPath(dir, 'package.json')))) continue;
				if (!(await bundleRegistered(dir))) continue;
				const current = `${ctx.VERSION}`;
				const have = await installedVersion(dir);
				// Upgrade-direction only: an npm-installed NEWER payload
				// stays (the user updated the package in dsh itself).
				if (have === null || compareVersions(have, current) <= 0) {
					await copyPayload(dir, current);
				}
				// Adopt a missing dependencies entry (the plugin manager's
				// installed-classification depends on it).
				try { await upsertRegistration(dir, true, current); }
				catch (e) { DSH.Util.log(`standard-dsh bridge heal: registration adoption failed (${name})`, e?.message ?? e); }
			}
		}
		catch (e) {
			DSH.Util.log(`standard-dsh bridge heal failed: ${e?.message ?? e}`);
		}
	}

	return { install, uninstall, info, ensure };
})();
