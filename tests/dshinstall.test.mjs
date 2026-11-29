// Tests for the Zotero-side standard-dsh installer
// (zotero-plugin/content/scripts/dshInstall.js) — the module behind the
// settings pane's 「标准 dsh 连接」 target selector + install/uninstall buttons.
// It runs inside the Zotero chrome sandbox; here the small DSH.Util/
// DSH.Sidecar surface it touches is shimmed with node:fs so the manifest
// surgery (targeted install/uninstall, bundle-row upsert, version stamping,
// web-profile template pre-creation, idempotency, the adopt-on-disk heal
// pass) is covered without a live Zotero.
//
// Semantics under test (0.1.30): install/uninstall act on ONE named profile
// (desktop default / web); there is no management pref — a profile that
// REGISTERS the bundle is version-synced by ensure() on every startup, an
// unregistered one is never touched.
//
// Usage: node tests/dshinstall.test.mjs

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const INSTALLER = fs.readFileSync(path.join(ROOT, 'zotero-plugin', 'content', 'scripts', 'dshInstall.js'), 'utf8')
const PAYLOAD_DIR = path.join(ROOT, 'dsh-plugin')
const PLUGIN_FILES = ['package.json', 'cordis.patch.yml', 'index.js', 'client.js', 'src/version.js', 'src/connection.js', 'src/platform.js', 'src/zoteroClient.js', 'src/metadata.js', 'src/prompts.js', 'src/sessions.js', 'src/translate.js', 'src/tools.js', 'src/word/zip.js', 'src/word/xml.js', 'src/word/htmlruns.js', 'src/word/docx.js', 'src/word/index.js']

let failed = 0
const check = (name, condition, detail = '') => {
	const mark = condition ? 'PASS' : 'FAIL'
	if (!condition) failed += 1
	console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** Load dshInstall.js against a fake sandbox rooted at <userHome>. */
function loadInstaller(userHome, dataDir, version) {
	const DSH = {}
	DSH.Util = {
		joinPath: (...parts) => path.join(...parts.flatMap(p => String(p).split('/')).filter(Boolean)),
		homeDir: () => userHome,
		pathExists: async (p) => fs.existsSync(p),
		readTextFile: async (p) => fs.readFileSync(p, 'utf8'),
		writeTextFile: async (p, text) => {
			fs.mkdirSync(path.dirname(p), { recursive: true })
			fs.writeFileSync(p, text)
		},
		log: () => {},
	}
	DSH.Sidecar = {
		PLUGIN_FILES,
		pluginDir: () => dataDir,
		removeDirRetry: async (p) => {
			fs.rmSync(p, { recursive: true, force: true })
			return !fs.existsSync(p)
		},
		seedPlugin: async () => { /* dataDir pre-populated by the test */ },
	}
	const ctx = { VERSION: version, rootURI: '' }
	const factory = new Function('DSH', 'ctx', `${INSTALLER}\nreturn DSH.DshInstall;`)
	return factory(DSH, ctx)
}

function writeProfile(dir, manifest) {
	fs.mkdirSync(dir, { recursive: true })
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
}

function seedDataDir(dataDir) {
	for (const rel of PLUGIN_FILES) {
		fs.mkdirSync(path.dirname(path.join(dataDir, rel)), { recursive: true })
		fs.copyFileSync(path.join(PAYLOAD_DIR, rel), path.join(dataDir, rel))
	}
}

async function main() {
	// --- world: desktop profile exists, web does not ---------------------------
	const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dshinstall-home-'))
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshinstall-data-'))
	seedDataDir(dataDir)
	const dshRoot = path.join(userHome, '.dsh')
	const desktopDir = path.join(dshRoot, 'profiles', 'desktop')
	const webDir = path.join(dshRoot, 'profiles', 'web')
	// A realistic desktop profile: pnpm-managed deps + user bundles.
	writeProfile(desktopDir, {
		name: 'dsh-profile-desktop',
		private: true,
		dependencies: { 'dsh-pet': '^0.4.8', 'dsh-zot-library': 'link:C:/somewhere/dsh-library' },
		dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-pet'] } },
	})

	const installer = loadInstaller(userHome, dataDir, '0.1.30')
	const bundleDir = (dir) => path.join(dir, 'node_modules', 'dsh-in-zotero')
	const readManifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))

	// --- status before install ----------------------------------------------------
	let info = await installer.info()
	const desk0 = info.targets.find((t) => t.profile === 'desktop')
	const web0 = info.targets.find((t) => t.profile === 'web')
	check('info: desktop exists, not installed', info.homeExists === true
		&& desk0.exists === true && desk0.installed === false && desk0.installable === true)
	check('info: web profile absent but installable (pre-creatable)',
		web0.exists === false && web0.installable === true && web0.installed === false)

	// --- targeted install: desktop only ---------------------------------------------
	const r1 = await installer.install('desktop')
	check('install(desktop) touches only desktop', r1.ok === true && r1.target === 'desktop'
		&& r1.filesUpdated === true && r1.registrationChanged === true)
	check('install(desktop) leaves web absent', !fs.existsSync(webDir))
	const desktopManifest = readManifest(desktopDir)
	check('desktop manifest: bundle row + dependencies entry appended, rest preserved',
		JSON.stringify(desktopManifest.dependencies) === JSON.stringify({ 'dsh-pet': '^0.4.8', 'dsh-zot-library': 'link:C:/somewhere/dsh-library', 'dsh-in-zotero': '^0.1.30' })
		&& desktopManifest.dsh.profile.bundles.length === 4
		&& desktopManifest.dsh.profile.bundles[3] === 'dsh-in-zotero'
		&& desktopManifest.dsh.profile.bundles[0] === '@deepseek-ai/dsh-base'
		&& desktopManifest.name === 'dsh-profile-desktop',
		JSON.stringify(desktopManifest.dependencies))
	check('payload copied into desktop node_modules', fs.existsSync(path.join(bundleDir(desktopDir), 'index.js'))
		&& fs.existsSync(path.join(bundleDir(desktopDir), 'src', 'connection.js'))
		&& fs.readFileSync(path.join(bundleDir(desktopDir), '.version'), 'utf8').trim() === '0.1.30')

	// --- idempotency -------------------------------------------------------------------
	const again = await installer.install('desktop')
	check('re-install(desktop) is a no-op', again.filesUpdated === false && again.registrationChanged === false)

	// --- default target is desktop -------------------------------------------------------
	const defaultCall = await installer.install()
	check('install() defaults to desktop', defaultCall.target === 'desktop' && defaultCall.registrationChanged === false)

	// --- version sync on install ----------------------------------------------------------
	const bumped = loadInstaller(userHome, dataDir, '0.1.31')
	const synced = await bumped.install('desktop')
	check('payload version change re-copies', synced.filesUpdated === true && synced.registrationChanged === false)
	check('dependencies entry re-pinned to the new version',
		String(readManifest(desktopDir).dependencies['dsh-in-zotero']).startsWith('^'),
		readManifest(desktopDir).dependencies['dsh-in-zotero'])
	check('version marker follows', fs.readFileSync(path.join(bundleDir(desktopDir), '.version'), 'utf8').trim() === '0.1.31')

	// --- info reflects installed state -----------------------------------------------------
	info = await bumped.info()
	const desk1 = info.targets.find((t) => t.profile === 'desktop')
	check('info: desktop installed with version', desk1.installed === true && desk1.version === '0.1.31' && desk1.stale === false)

	// --- uninstall desktop: row + files gone, rest preserved ---------------------------------
	await installer.uninstall('desktop')
	const afterDesktop = readManifest(desktopDir)
	check('uninstall(desktop) removes registration + files, preserves the rest',
		afterDesktop.dsh.profile.bundles.length === 3
		&& !afterDesktop.dsh.profile.bundles.includes('dsh-in-zotero')
		&& !Object.hasOwn(afterDesktop.dependencies, 'dsh-in-zotero')
		&& afterDesktop.dependencies['dsh-pet'] === '^0.4.8'
		&& !fs.existsSync(bundleDir(desktopDir)))

	// --- targeted install: web (pre-created from the engine template) ------------------------
	const r3 = await installer.install('web')
	check('install(web) pre-creates the profile and installs', r3.ok === true && r3.target === 'web'
		&& r3.filesUpdated === true && r3.registrationChanged === true)
	const webManifest = readManifest(webDir)
	check('web profile created from the engine template',
		webManifest.name === 'dsh-profile-web'
		&& webManifest.dsh.profile.bundles.length === 3
		&& webManifest.dsh.profile.bundles[2] === 'dsh-in-zotero'
		&& fs.existsSync(path.join(webDir, 'cordis.patch.yml'))
		&& fs.readFileSync(path.join(webDir, 'pnpm-workspace.yaml'), 'utf8').includes('nodeLinker: hoisted'))
	check('install(web) does not resurrect desktop', !fs.existsSync(bundleDir(desktopDir)))

	// --- heal pass: re-seeds registered profiles, adopts deps, never adds rows ------------
	// Legacy 0.1.30 state: bundles row WITHOUT a dependencies entry (the
	// plugin manager misclassified it as built-in) — ensure must adopt it.
	const webLegacy = readManifest(webDir)
	delete webLegacy.dependencies['dsh-in-zotero']
	fs.writeFileSync(path.join(webDir, 'package.json'), JSON.stringify(webLegacy, null, 2) + '\n')
	await installer.ensure()
	check('ensure adopts a missing dependencies entry (built-in → installed)',
		readManifest(webDir).dependencies['dsh-in-zotero'] === '^0.1.30')
	// Simulate a pnpm prune: payload dir gone, registration still there.
	fs.rmSync(bundleDir(webDir), { recursive: true, force: true })
	await installer.ensure()
	check('ensure re-seeds a pruned payload when registered',
		fs.existsSync(path.join(bundleDir(webDir), 'index.js'))
		&& fs.readFileSync(path.join(bundleDir(webDir), '.version'), 'utf8').trim() === '0.1.30')
	// Version drift: stale payload synced to the CURRENT plugin version.
	fs.writeFileSync(path.join(bundleDir(webDir), '.version'), '0.0.1')
	await bumped.ensure()
	check('ensure version-syncs a stale payload', fs.readFileSync(path.join(bundleDir(webDir), '.version'), 'utf8').trim() === '0.1.31')
	// An npm-delivered NEWER payload (user updated the package inside dsh)
	// is never overwritten by the heal pass.
	fs.writeFileSync(path.join(bundleDir(webDir), '.version'), '9.9.9')
	fs.writeFileSync(path.join(bundleDir(webDir), 'npm-marker.txt'), 'from npm')
	await bumped.ensure()
	check('ensure never downgrades a newer npm-delivered payload',
		fs.readFileSync(path.join(bundleDir(webDir), '.version'), 'utf8').trim() === '9.9.9'
		&& fs.existsSync(path.join(bundleDir(webDir), 'npm-marker.txt')))
	// A profile WITHOUT the row is never touched by ensure.
	const untouchedDir = path.join(dshRoot, 'profiles', 'untouched')
	writeProfile(untouchedDir, {
		name: 'dsh-profile-untouched',
		private: true,
		dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
	})
	await bumped.ensure()
	check('ensure never installs what was not registered', !fs.existsSync(bundleDir(untouchedDir)))
	const untouchedManifest = readManifest(untouchedDir)
	check('ensure never adds a row', untouchedManifest.dsh.profile.bundles.length === 1)

	// --- uninstall web: row + files removed, template skeleton stays --------------------------
	await installer.uninstall('web')
	check('uninstall(web) removes registration + payload, keeps the profile skeleton',
		!fs.existsSync(bundleDir(webDir))
		&& !readManifest(webDir).dsh.profile.bundles.includes('dsh-in-zotero')
		&& !Object.hasOwn(readManifest(webDir).dependencies, 'dsh-in-zotero')
		&& fs.existsSync(path.join(webDir, 'cordis.patch.yml')))

	// --- desktop profile missing: clear refusal ------------------------------------------------
	const home3 = fs.mkdtempSync(path.join(os.tmpdir(), 'dshinstall-h3-'))
	fs.mkdirSync(path.join(home3, '.dsh', 'profiles'), { recursive: true }) // dsh home, no profiles
	const installer3 = loadInstaller(home3, dataDir, '0.1.30')
	let desktopMissing = null
	try { await installer3.install('desktop') }
	catch (error) { desktopMissing = error }
	check('install(desktop) without the desktop profile fails with guidance',
		desktopMissing !== null && /未检测到 dsh 桌面版/.test(String(desktopMissing?.message)),
		String(desktopMissing?.message ?? '').slice(0, 50))
	const webCreated = await installer3.install('web')
	check('install(web) still works there (template pre-creation)',
		webCreated.ok === true && webCreated.registrationChanged === true)

	// --- no dsh at all ---------------------------------------------------------------------------
	const home4 = fs.mkdtempSync(path.join(os.tmpdir(), 'dshinstall-h4-'))
	const installer4 = loadInstaller(home4, dataDir, '0.1.30')
	let noDsh = null
	try { await installer4.install('web') }
	catch (error) { noDsh = error }
	check('install without ~/.dsh fails with a clear message',
		noDsh !== null && /未检测到本机 dsh/.test(String(noDsh?.message)),
		String(noDsh?.message ?? '').slice(0, 40))

	fs.rmSync(userHome, { recursive: true, force: true })
	fs.rmSync(dataDir, { recursive: true, force: true })
	fs.rmSync(home3, { recursive: true, force: true })
	fs.rmSync(home4, { recursive: true, force: true })
	console.log(failed === 0 ? '\nall dsh-install checks passed' : `\n${failed} check(s) FAILED`)
	process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
	console.error(error)
	process.exit(1)
})
