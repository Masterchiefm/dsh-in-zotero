#!/usr/bin/env node
// Install / repair / verify the Zotero-side plugin in the local Zotero profile.
//
// WHY THIS SCRIPT EXISTS (0.1.33)
// ------------------------------
// The old playbook told agents to "copy the .xpi into
// <profile>/extensions/dsh-in-zotero@dsh.local.xpi and start Zotero". On
// Zotero 10 that is a silent no-op: the add-on manager no longer adopts an
// .xpi that merely appears in the profile's extensions/ directory. Nothing is
// written to extensions.json, so the plugin is never loaded, /dsh-bridge/*
// keeps answering 404 — while the *stale* <profile>/dsh-in-zotero/bridge-token
// left over from an earlier install still looks like progress. That combination
// is what turns "install a plugin" into a 20-minute restart loop.
//
// The extensions.json record is the part that actually makes Zotero load the
// plugin. This script does download + copy + registration + verification in one
// deterministic step, and can be re-run safely (idempotent).
//
// It ships INSIDE the dsh-in-zotero payload, so an agent that is already
// disconnected can run it straight from the installed plugin directory — no
// extra download of the installer itself.
//
// Usage:
//   node scripts/install-to-zotero.mjs [--download] [--xpi <file.xpi>]
//                                      [--profile <dir>] [--check] [--force] [--json]
//
// Exit codes:
//   0  installed (or, with --check: registered + bridge answering)
//   1  error (no profile / unreadable xpi / malformed extensions.json / download failed)
//   2  Zotero is running — quit it first (extensions.json is only read at start-up)
//   3  --check found a problem (not registered, or Zotero needs a restart)
//
// Zero dependencies: plain Node (the repo builds with nothing installed).

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isWsl, wslZoteroHomes } from '../src/platform.js'
export { isWsl, wslZoteroHomes } // re-exported for the offline tests

export const ADDON_ID = 'dsh-in-zotero@dsh.local'
export const TOKEN_HEADER = 'x-dsh-in-zotero-token'
export const REPO = 'Masterchiefm/dsh-in-zotero'
export const UPDATE_URL = `https://raw.githubusercontent.com/${REPO}/main/update.json`
export const XPI_FILE_NAME = `${ADDON_ID}.xpi`
const DEFAULT_PORT = 23119
const PORT_SCAN = 13

// Mirror-first on purpose: on mainland-China networks github.com is slow or
// throttled while these proxies are fast (measured 2026-11: gh-proxy.com 1.9s,
// ghfast.top 2.9s for a release asset, GitHub direct 7.8s). Only fall back to
// GitHub itself after every mirror failed.
export const ASSET_MIRRORS = [
	{ name: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
	{ name: 'ghfast.top', prefix: 'https://ghfast.top/' },
	{ name: 'ghproxy.net', prefix: 'https://ghproxy.net/' },
	{ name: 'github.com', prefix: '' },
]
// Lightweight files (update.json) — plus jsDelivr, which caches repo files.
export const RAW_MIRRORS = [
	{ name: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
	{ name: 'ghfast.top', prefix: 'https://ghfast.top/' },
	{ name: 'jsdelivr', prefix: null },
	{ name: 'github.com', prefix: '' },
]

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// ---------------------------------------------------------------- profiles

/** Candidate "Zotero home" directories (the one that holds profiles.ini).
 * ZOTERO_PROFILES_DIR (pointing at the Profiles dir itself) wins — that is the
 * same override the dsh payload uses for tests. On Linux inside WSL the
 * Windows install is also probed (profiles readable via /mnt/c; mirrored
 * networking reaches its HTTP server at 127.0.0.1) — keep the connection
 * resolver's zoteroProfilesDirs() in the same shape (src/platform.js). */
export function zoteroHomes({ platform = process.platform, env = process.env, home = os.homedir(), wsl = isWsl({ platform }), wslMount = '/mnt/c', wslUsers } = {}) {
	if (env.ZOTERO_PROFILES_DIR) return [path.dirname(env.ZOTERO_PROFILES_DIR)]
	if (platform === 'win32') {
		const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming')
		return [path.join(appData, 'Zotero', 'Zotero')]
	}
	if (platform === 'darwin') return [path.join(home, 'Library', 'Application Support', 'Zotero')]
	const homes = [path.join(home, '.zotero', 'zotero'), path.join(home, '.var', 'app', 'org.zotero.Zotero', '.zotero', 'zotero')]
	if (wsl) homes.push(...wslZoteroHomes({ mount: wslMount, users: wslUsers }))
	return homes
}

/** Parse profiles.ini (Firefox/Zotero format) into profile records.
 * @returns {{name:string, path:string, isRelative:boolean, isDefault:boolean}[]} */
export function parseProfilesIni(text) {
	const out = []
	let current = null
	for (const rawLine of String(text ?? '').split(/\r?\n/)) {
		const line = rawLine.trim()
		if (!line || line.startsWith(';') || line.startsWith('#')) continue
		const section = /^\[(.+)\]$/.exec(line)
		if (section) {
			current = /^Profile\d+$/i.test(section[1]) ? { name: '', path: '', isRelative: true, isDefault: false } : null
			if (current) out.push(current)
			continue
		}
		if (!current) continue
		const eq = line.indexOf('=')
		if (eq < 0) continue
		const key = line.slice(0, eq).trim()
		const value = line.slice(eq + 1).trim()
		if (key === 'Name') current.name = value
		else if (key === 'Path') current.path = value
		else if (key === 'IsRelative') current.isRelative = value !== '0'
		else if (key === 'Default') current.isDefault = value === '1'
	}
	return out.filter(p => p.path)
}

/** Resolve the profile directory Zotero actually uses.
 * @returns {{profileDir:string, source:string}|null} */
export function resolveProfile(zoteroHome) {
	const iniPath = path.join(zoteroHome, 'profiles.ini')
	if (fs.existsSync(iniPath)) {
		const profiles = parseProfilesIni(fs.readFileSync(iniPath, 'utf8'))
		const chosen = profiles.find(p => p.isDefault) ?? profiles[0]
		if (chosen) {
			const dir = chosen.isRelative ? path.join(zoteroHome, chosen.path) : chosen.path
			return { profileDir: dir, source: `${iniPath} (${chosen.name || 'default'})` }
		}
	}
	// No usable profiles.ini: fall back to the newest *.default* directory.
	const profilesDir = path.join(zoteroHome, 'Profiles')
	if (fs.existsSync(profilesDir)) {
		const candidates = fs.readdirSync(profilesDir, { withFileTypes: true })
			.filter(entry => entry.isDirectory() && /\.default/.test(entry.name))
			.map(entry => {
				const dir = path.join(profilesDir, entry.name)
				let at = 0
				try { at = fs.statSync(path.join(dir, 'prefs.js')).mtimeMs } catch { /* keep 0 */ }
				return { dir, at }
			})
			.sort((a, b) => b.at - a.at)
		if (candidates[0]) return { profileDir: candidates[0].dir, source: `${profilesDir} (newest profile)` }
	}
	return null
}

// ---------------------------------------------------------------- download

/** Release asset URL for one version through one mirror. */
export function assetUrl(version, mirror, repo = REPO) {
	const direct = `https://github.com/${repo}/releases/download/v${version}/dsh-in-zotero-${version}.xpi`
	return mirror.prefix === null ? direct : `${mirror.prefix}${direct}`
}

/** The newest released version: GitHub API first, then update.json through the
 * raw mirrors (the API is the most commonly blocked endpoint). */
export async function latestVersion({ fetchImpl = fetch, timeoutMs = 15000 } = {}) {
	try {
		const response = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
			headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-in-zotero-installer' },
			signal: AbortSignal.timeout(timeoutMs),
		})
		if (response.ok) {
			const body = await response.json()
			if (body?.tag_name) return { version: String(body.tag_name).replace(/^v/, ''), source: 'api.github.com' }
		}
	}
	catch { /* fall through to update.json */ }
	for (const mirror of RAW_MIRRORS) {
		const url = mirror.prefix === null
			? `https://cdn.jsdelivr.net/gh/${REPO}@main/update.json`
			: `${mirror.prefix}${UPDATE_URL}`
		try {
			const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
			if (!response.ok) continue
			const body = await response.json()
			const updates = body?.addons?.[ADDON_ID]?.updates ?? []
			const versions = updates.map(item => String(item?.version ?? '')).filter(Boolean)
			versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
			if (versions.length) return { version: versions.at(-1), source: `${mirror.name} update.json` }
		}
		catch { /* try the next mirror */ }
	}
	throw new Error('cannot determine the newest version (GitHub API and every update.json mirror failed)')
}

/** Download the release xpi, trying the mirrors in order. Verifies that the
 * payload really is a zip before accepting it (proxies love returning HTML). */
export async function downloadXpi({ version, out, fetchImpl = fetch, mirrors = ASSET_MIRRORS, minBytes = 20000 } = {}) {
	const target = path.resolve(out ?? path.join(ROOT, `dsh-in-zotero-${version}.xpi`))
	const attempts = []
	for (const mirror of mirrors) {
		const url = assetUrl(version, mirror)
		const started = Date.now()
		try {
			const response = await fetchImpl(url, {
				headers: { 'user-agent': 'dsh-in-zotero-installer' },
				signal: AbortSignal.timeout(180000),
			})
			if (!response.ok) {
				attempts.push(`${mirror.name}: HTTP ${response.status}`)
				continue
			}
			const buffer = Buffer.from(await response.arrayBuffer())
			if (buffer.length < minBytes || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
				attempts.push(`${mirror.name}: not a zip (${buffer.length} bytes)`)
				continue
			}
			fs.mkdirSync(path.dirname(target), { recursive: true })
			fs.writeFileSync(target, buffer)
			return { path: target, mirror: mirror.name, bytes: buffer.length, ms: Date.now() - started, attempts }
		}
		catch (error) {
			attempts.push(`${mirror.name}: ${error?.message ?? error}`)
		}
	}
	throw new Error(`download failed on every mirror —\n  ${attempts.join('\n  ')}`)
}

// ---------------------------------------------------------------- xpi / zip

/** Read one entry out of a zip (the .xpi) without any dependency. Supports the
 * stored/deflate entries our build script writes as well as the data-descriptor
 * variant some zippers emit. */
export function readZipEntry(buffer, wanted) {
	let offset = 0
	const name = String(wanted)
	while (offset + 30 <= buffer.length) {
		if (buffer.readUInt32LE(offset) !== 0x04034b50) break
		const flags = buffer.readUInt16LE(offset + 6)
		const method = buffer.readUInt16LE(offset + 8)
		let compressed = buffer.readUInt32LE(offset + 18)
		const nameLen = buffer.readUInt16LE(offset + 26)
		const extraLen = buffer.readUInt16LE(offset + 28)
		const nameStart = offset + 30
		const entryName = buffer.toString('utf8', nameStart, nameStart + nameLen)
		const dataStart = nameStart + nameLen + extraLen
		// Bit 3: sizes live in a trailing data descriptor.
		if (flags & 0x08) {
			const next = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), dataStart)
			if (next < 0) break
			compressed = buffer.readUInt32LE(next + 4)
			offset = next + 16
		}
		else {
			offset = dataStart + compressed
		}
		if (entryName !== name) continue
		const slice = buffer.subarray(dataStart, dataStart + compressed)
		if (method === 0) return slice
		if (method === 8) return zlib.inflateRawSync(slice)
		throw new Error(`unsupported zip compression method ${method} for ${name}`)
	}
	return null
}

/** The plugin version declared by the .xpi's manifest.json. */
export function readXpiVersion(xpiPath) {
	const entry = readZipEntry(fs.readFileSync(xpiPath), 'manifest.json')
	if (!entry) throw new Error(`${xpiPath}: manifest.json not found — not a dsh-in-zotero xpi?`)
	const manifest = JSON.parse(entry.toString('utf8').replace(/^\uFEFF/, ''))
	const id = manifest?.applications?.zotero?.id ?? manifest?.browser_specific_settings?.gecko?.id
	if (id && id !== ADDON_ID) throw new Error(`${xpiPath}: add-on id is ${id}, expected ${ADDON_ID}`)
	if (!manifest.version) throw new Error(`${xpiPath}: manifest.json has no version`)
	return { version: String(manifest.version), name: manifest.name || 'dsh-in-zotero' }
}

// ---------------------------------------------------------------- addon record

/** A fresh extensions.json record. Only used when the profile has no other
 * add-on to copy the schema shape from. */
function skeletonEntry() {
	return {
		syncGUID: `{${crypto.randomUUID()}}`,
		type: 'extension',
		loader: null,
		installOrigins: null,
		manifestVersion: 2,
		optionsURL: null,
		optionsType: null,
		optionsBrowserStyle: true,
		aboutURL: null,
		defaultLocale: { name: '', description: '', creator: '', homepageURL: '', developers: null, translators: null, contributors: null },
		visible: true,
		active: true,
		userDisabled: false,
		appDisabled: false,
		embedderDisabled: false,
		installDate: 0,
		updateDate: 0,
		applyBackgroundUpdates: 1,
		skinnable: false,
		sourceURI: null,
		releaseNotesURI: null,
		softDisabled: false,
		foreignInstall: true,
		strictCompatibility: true,
		locales: [],
		targetPlatforms: [],
		signedState: 0,
		signedTypes: [],
		signedDate: null,
		seen: true,
		dependencies: [],
		incognito: 'spanning',
		userPermissions: { permissions: [], origins: [], data_collection: [] },
		optionalPermissions: { permissions: [], origins: [], data_collection: [] },
		requestedPermissions: { permissions: [], origins: [], data_collection: [] },
		icons: {},
		iconURL: null,
		blocklistAttentionDismissed: false,
		blocklistState: 0,
		blocklistURL: null,
		startupData: null,
		hidden: false,
		installTelemetryInfo: null,
		recommendationState: null,
	}
}

/** The extensions.json record that makes Zotero actually load the plugin. */
export function buildAddonEntry({ xpiPath, version, name = 'dsh-in-zotero', now = Date.now() }) {
	const absolute = path.resolve(xpiPath)
	const entry = skeletonEntry()
	entry.id = ADDON_ID
	entry.version = String(version)
	entry.path = absolute
	entry.rootURI = `jar:${pathToFileURL(absolute).href}!/`
	entry.location = 'app-profile'
	entry.updateURL = UPDATE_URL
	entry.installDate = now
	entry.updateDate = now
	entry.targetApplications = [{ id: 'zotero@zotero.org', minVersion: '6.999', maxVersion: '99.*' }]
	entry.defaultLocale = {
		...entry.defaultLocale,
		name,
		description: 'DeepSeek Harness integration for Zotero',
		homepageURL: 'https://github.com/deepseek-harness/dsh-in-zotero',
	}
	return entry
}

/** Insert or update the record in an extensions.json document (pure).
 * Copies the first existing record as the schema template so the written shape
 * always matches this machine's Zotero build. */
export function upsertAddonEntry(db, entry) {
	const document = db && typeof db === 'object' ? db : {}
	const addons = Array.isArray(document.addons) ? document.addons.slice() : []
	const index = addons.findIndex(item => item?.id === ADDON_ID)
	const template = index >= 0 ? addons[index] : addons[0]
	const record = { ...(template ? { ...skeletonEntry(), ...template } : skeletonEntry()), ...entry }
	if (index >= 0) {
		// Preserve identity/install bookkeeping from the existing record.
		record.syncGUID = addons[index].syncGUID ?? record.syncGUID
		record.installDate = addons[index].installDate ?? record.installDate
		addons[index] = record
		return { db: { ...document, addons }, action: 'updated' }
	}
	addons.push(record)
	return { db: { ...document, addons }, action: 'added' }
}

export function readExtensionsDb(profileDir) {
	const file = path.join(profileDir, 'extensions.json')
	if (!fs.existsSync(file)) return { file, db: { schemaVersion: databaseSchema(profileDir), addons: [] }, missing: true }
	const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
	const db = raw.trim() ? JSON.parse(raw) : { addons: [] }
	if (!Array.isArray(db.addons)) db.addons = []
	return { file, db, missing: false }
}

function databaseSchema(profileDir) {
	try {
		const prefs = fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8')
		const match = /extensions\.databaseSchema",\s*(\d+)/.exec(prefs)
		if (match) return Number(match[1])
	}
	catch { /* keep default */ }
	return 37
}

/** Copy the xpi into the profile and register it in extensions.json.
 * @returns {{profileDir:string, xpiPath:string, version:string, action:string, backup:string|null}} */
export function installIntoProfile({ xpiPath, profileDir }) {
	if (!fs.existsSync(xpiPath)) throw new Error(`xpi not found: ${xpiPath}`)
	if (!fs.existsSync(profileDir)) throw new Error(`Zotero profile not found: ${profileDir}`)
	const { version, name } = readXpiVersion(xpiPath)

	const extensionsDir = path.join(profileDir, 'extensions')
	fs.mkdirSync(extensionsDir, { recursive: true })
	const target = path.join(extensionsDir, XPI_FILE_NAME)
	fs.copyFileSync(xpiPath, target)

	const { file, db, missing } = readExtensionsDb(profileDir)
	let backup = null
	if (!missing) {
		backup = `${file}.bak-${Date.now()}`
		fs.copyFileSync(file, backup)
	}
	const entry = buildAddonEntry({ xpiPath: target, version, name })
	const { db: next, action } = upsertAddonEntry(db, entry)
	fs.writeFileSync(file, Buffer.from(JSON.stringify(next), 'utf8'))
	return { profileDir, xpiPath: target, version, action, backup }
}

// ---------------------------------------------------------------- zotero probe

function readPort(profileDir) {
	try {
		const prefs = fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8')
		// httpServer.port is only written when it differs from the default.
		const match = /extensions\.zotero\.httpServer\.port",\s*(\d+)/.exec(prefs)
		if (match) return Number(match[1])
	}
	catch { /* default */ }
	return DEFAULT_PORT
}

export function readToken(profileDir) {
	try {
		const token = fs.readFileSync(path.join(profileDir, 'dsh-in-zotero', 'bridge-token'), 'utf8').trim()
		return token || null
	}
	catch { return null }
}

/** Probe the bridge WITHOUT ever being confused by a stale token file:
 * 'connected' | 'bad-token' | 'no-bridge' (endpoint 404) | 'no-zotero'. */
export async function probeProfile(profileDir, { fetchImpl = fetch, timeoutMs = 3000 } = {}) {
	const token = readToken(profileDir)
	const first = readPort(profileDir)
	const ports = [first, ...Array.from({ length: PORT_SCAN }, (_, i) => first + i + 1)]
	let sawServer = false
	for (const port of ports) {
		try {
			const response = await fetchImpl(`http://127.0.0.1:${port}/dsh-bridge/ping`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...(token ? { [TOKEN_HEADER]: token } : {}) },
				body: '{}',
				signal: AbortSignal.timeout(timeoutMs),
			})
			sawServer = true
			if (response.status === 403) return { state: 'bad-token', port }
			if (response.status === 404) return { state: 'no-bridge', port }
			const body = await response.json().catch(() => ({}))
			if (body?.ok) return { state: 'connected', port, version: body.version ?? null, zoteroVersion: body.zoteroVersion ?? null }
			return { state: 'no-bridge', port }
		}
		catch {
			// Connection refused on this port: try the next one.
		}
	}
	return { state: sawServer ? 'no-bridge' : 'no-zotero', port: first }
}

/** Is the plugin registered in the profile, and at which version? */
export function registeredVersion(profileDir) {
	try {
		const { db } = readExtensionsDb(profileDir)
		const record = (db.addons ?? []).find(item => item?.id === ADDON_ID)
		return record ? String(record.version ?? '') : null
	}
	catch { return null }
}

// ---------------------------------------------------------------- cli

export function parseArgs(argv) {
	const args = { xpi: path.resolve('dsh-in-zotero.xpi'), profile: null, check: false, force: false, json: false, download: false }
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i]
		if (token === '--check') args.check = true
		else if (token === '--force') args.force = true
		else if (token === '--json') args.json = true
		else if (token === '--download') args.download = true
		else if (token === '--xpi') args.xpi = path.resolve(argv[++i] ?? '')
		else if (token === '--profile') args.profile = path.resolve(argv[++i] ?? '')
		else if (token === '--help' || token === '-h') args.help = true
		else if (token.startsWith('--')) throw new Error(`unknown option: ${token}`)
		else args.xpi = path.resolve(token)
	}
	return args
}

const HELP = `Install the dsh-in-zotero plugin into your local Zotero profile.

  node scripts/install-to-zotero.mjs [--download] [--xpi <file.xpi>]
                                     [--profile <dir>] [--check] [--force] [--json]

  --download  fetch the newest release xpi first (github.com via gh-proxy.com /
              ghfast.top / ghproxy.net, GitHub last)
  --xpi       .xpi to install (default: ./dsh-in-zotero.xpi)
  --profile   Zotero profile directory (default: the Default=1 entry in profiles.ini)
  --check     report state only (profile, registration, bridge) — changes nothing
  --force     install even if Zotero looks like it is running
  --json      machine-readable output

Quit Zotero completely before installing: extensions.json is only read at start-up.`

function quitHint(platform = process.platform) {
	if (platform === 'win32') return 'taskkill /IM zotero.exe    (without /F)'
	if (platform === 'darwin') return 'osascript -e \'quit app "Zotero"\''
	return 'pkill -TERM zotero'
}

function locateProfile(explicit) {
	if (explicit) return { profileDir: path.resolve(explicit), source: '--profile' }
	for (const home of zoteroHomes()) {
		if (!fs.existsSync(home)) continue
		const found = resolveProfile(home)
		if (found && fs.existsSync(found.profileDir)) return found
	}
	return null
}

async function main(argv) {
	const args = parseArgs(argv)
	if (args.help) {
		console.log(HELP)
		return 0
	}
	const profile = locateProfile(args.profile)
	if (!profile) {
		console.error('✗ no Zotero profile found. Pass --profile <dir> (Zotero: Help → Troubleshooting Information → Profile Directory).')
		return 1
	}
	const probe = await probeProfile(profile.profileDir)
	const running = probe.state !== 'no-zotero'
	const registered = registeredVersion(profile.profileDir)

	if (args.check) {
		const report = {
			profileDir: profile.profileDir,
			profileSource: profile.source,
			registered,
			zoteroRunning: running,
			bridge: probe.state,
			bridgePort: probe.port,
			bridgeVersion: probe.version ?? null,
			staleTokenFile: Boolean(readToken(profile.profileDir)),
		}
		if (args.json) {
			console.log(JSON.stringify(report, null, 2))
		}
		else {
			console.log(`profile    ${report.profileDir}  [${profile.source}]`)
			console.log(`registered ${registered ? `v${registered}` : `NO — extensions.json has no ${ADDON_ID} record`}`)
			console.log(`zotero     ${running ? `running (port ${report.bridgePort})` : 'not running (or its HTTP server is off)'}`)
			console.log(`bridge     ${probe.state}${probe.version ? ` (plugin v${probe.version})` : ''}`)
			console.log(`token file ${report.staleTokenFile ? 'present — IGNORE IT, a stale token survives an unloaded plugin' : 'absent'}`)
		}
		if (probe.state === 'connected') return 0
		if (!registered) {
			console.log('\n→ not installed yet: run this script without --check (add --download to fetch the newest xpi)')
			return 3
		}
		console.log('\n→ registered but the bridge does not answer: start Zotero (extensions.json is read at start-up) and run --check again')
		return 3
	}

	if (running && !args.force) {
		console.error(`✗ Zotero is running (port ${probe.port}). Quit it completely first, then re-run:\n    ${quitHint()}\n`
			+ '  Reason: extensions.json is only read when Zotero starts; registering while it runs changes nothing.')
		return 2
	}

	let xpiPath = args.xpi
	let download = null
	if (args.download) {
		const latest = await latestVersion()
		download = await downloadXpi({ version: latest.version, out: xpiPath })
		xpiPath = download.path
		console.error(`· downloaded v${latest.version} via ${download.mirror} (${(download.bytes / 1024).toFixed(0)} KB, ${download.ms} ms) — version source: ${latest.source}`)
	}

	const result = installIntoProfile({ xpiPath, profileDir: profile.profileDir })
	const payload = { ...result, profileSource: profile.source, downloaded: download }
	if (args.json) {
		console.log(JSON.stringify(payload, null, 2))
	}
	else {
		console.log(`✓ profile    ${result.profileDir}`)
		console.log(`✓ xpi        ${result.xpiPath}  (v${result.version})`)
		console.log(`✓ addon db   ${result.action} ${ADDON_ID} in extensions.json${result.backup ? `\n             backup: ${result.backup}` : ''}`)
		console.log('\nNext: start Zotero, wait ~20s, then verify with:')
		console.log(`    node scripts/install-to-zotero.mjs --check --profile "${result.profileDir}"`)
	}
	return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then(code => process.exit(code)).catch((error) => {
		console.error(`✗ ${error?.message ?? error}`)
		process.exit(1)
	})
}
