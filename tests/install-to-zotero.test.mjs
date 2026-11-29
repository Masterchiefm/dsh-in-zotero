// Offline tests for dsh-plugin/scripts/install-to-zotero.mjs — the installer
// that replaced the "just copy the xpi" playbook.
//
// The behaviour under test is the one that cost a 20-minute install loop on
// Zotero 10: an .xpi sitting in <profile>/extensions/ is not loaded unless
// extensions.json carries a record for it. So the assertions are about the
// record (shape, idempotency, no collateral damage to other add-ons) and about
// the download fallback chain (mirrors first, GitHub last, HTML rejected).
//
// No Zotero, no network, no node_modules: node tests/install-to-zotero.test.mjs

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const INSTALLER = path.join(ROOT, 'dsh-plugin', 'scripts', 'install-to-zotero.mjs')

let failed = 0
const check = (name, condition, detail = '') => {
	const mark = condition ? 'PASS' : 'FAIL'
	if (!condition) failed += 1
	console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** Minimal single-or-multi entry zip (stored or deflate), enough for the
 * installer's reader. Local headers + central directory + EOCD. */
function makeZip(entries) {
	const locals = []
	const central = []
	let offset = 0
	for (const [name, content] of entries) {
		const nameBytes = Buffer.from(name, 'utf8')
		const data = Buffer.from(content)
		const deflated = zlib.deflateRawSync(data, { level: 9 })
		const useDeflate = deflated.length < data.length
		const payload = useDeflate ? deflated : data
		const method = useDeflate ? 8 : 0
		const local = Buffer.alloc(30)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(20, 4)
		local.writeUInt16LE(0, 6)
		local.writeUInt16LE(method, 8)
		local.writeUInt32LE(0, 10)
		local.writeUInt32LE(0, 14)
		local.writeUInt32LE(payload.length, 18)
		local.writeUInt32LE(data.length, 22)
		local.writeUInt16LE(nameBytes.length, 26)
		local.writeUInt16LE(0, 28)
		locals.push(local, nameBytes, payload)
		const dir = Buffer.alloc(46)
		dir.writeUInt32LE(0x02014b50, 0)
		dir.writeUInt16LE(20, 4)
		dir.writeUInt16LE(20, 6)
		dir.writeUInt16LE(0, 8)
		dir.writeUInt16LE(method, 10)
		dir.writeUInt32LE(0, 12)
		dir.writeUInt32LE(0, 16)
		dir.writeUInt32LE(payload.length, 20)
		dir.writeUInt32LE(data.length, 24)
		dir.writeUInt16LE(nameBytes.length, 28)
		dir.writeUInt32LE(0, 30)
		dir.writeUInt32LE(0, 34)
		dir.writeUInt32LE(offset, 42)
		central.push(dir, nameBytes)
		offset += local.length + nameBytes.length + payload.length
	}
	const centralBuffer = Buffer.concat(central)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries.length, 8)
	end.writeUInt16LE(entries.length, 10)
	end.writeUInt32LE(centralBuffer.length, 12)
	end.writeUInt32LE(offset, 16)
	return Buffer.concat([...locals, centralBuffer, end])
}

const XPI_VERSION = '9.9.9'
const xpiBytes = makeZip([
	['manifest.json', JSON.stringify({
		manifest_version: 2,
		name: 'dsh-in-zotero',
		version: XPI_VERSION,
		applications: { zotero: { id: 'dsh-in-zotero@dsh.local', strict_min_version: '6.999', strict_max_version: '99.*' } },
	}, null, 2)],
	['bootstrap.js', '// stub\n'],
])

function makeXpi(dir, name = 'dsh-in-zotero.xpi') {
	const file = path.join(dir, name)
	fs.writeFileSync(file, xpiBytes)
	return file
}

/** A throwaway Zotero home + profile with an unrelated add-on already in the
 * database, so collateral damage shows up. */
function makeZoteroHome() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-installer-'))
	const profile = path.join(home, 'Profiles', 'abc.default')
	fs.mkdirSync(path.join(profile, 'extensions'), { recursive: true })
	fs.writeFileSync(path.join(home, 'profiles.ini'), [
		'[Profile0]',
		'Name=default',
		'IsRelative=1',
		'Path=Profiles/abc.default',
		'Default=1',
		'',
		'[General]',
		'StartWithLastProfile=1',
		'Version=2',
		'',
	].join('\n'))
	fs.writeFileSync(path.join(profile, 'prefs.js'), 'user_pref("extensions.databaseSchema", 37);\n')
	fs.writeFileSync(path.join(profile, 'extensions.json'), JSON.stringify({
		schemaVersion: 37,
		addons: [{
			id: 'other@example.org',
			syncGUID: '{11111111-1111-1111-1111-111111111111}',
			version: '1.0.0',
			type: 'extension',
			active: true,
			installDate: 1700000000000,
			path: path.join(profile, 'extensions', 'other.xpi'),
			location: 'app-profile',
			targetApplications: [{ id: 'zotero@zotero.org', minVersion: '6.999', maxVersion: '99.*' }],
		}],
	}))
	return { home, profile }
}

async function main() {
	const mod = await import(pathToFileURL(INSTALLER).href)
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-installer-xpi-'))
	const xpi = makeXpi(tmp)

	// --- profiles.ini ---------------------------------------------------------
	const { home, profile } = makeZoteroHome()
	check('resolveProfile honours Default=1 in profiles.ini',
		mod.resolveProfile(home)?.profileDir === profile, mod.resolveProfile(home)?.source ?? 'null')

	const multi = mod.parseProfilesIni([
		'[Profile0]', 'Name=work', 'IsRelative=0', 'Path=/abs/work', '',
		'[Profile1]', 'Name=default', 'IsRelative=1', 'Path=Profiles/x.default', 'Default=1',
	].join('\n'))
	check('parseProfilesIni reads both profiles', multi.length === 2 && multi[1].isDefault && multi[0].path === '/abs/work',
		JSON.stringify(multi))

	const noIni = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-installer-noini-'))
	fs.mkdirSync(path.join(noIni, 'Profiles', 'zz.default'), { recursive: true })
	fs.writeFileSync(path.join(noIni, 'Profiles', 'zz.default', 'prefs.js'), '')
	check('resolveProfile falls back to the newest *.default when profiles.ini is missing',
		mod.resolveProfile(noIni)?.profileDir === path.join(noIni, 'Profiles', 'zz.default'))

	check('zoteroHomes honours ZOTERO_PROFILES_DIR',
		mod.zoteroHomes({ env: { ZOTERO_PROFILES_DIR: '/tmp/x/Profiles' } })[0] === '/tmp/x')
	check('zoteroHomes win32 uses APPDATA (or a home fallback)',
		JSON.stringify(mod.zoteroHomes({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' } }))
			=== JSON.stringify([path.join('C:\\Users\\u\\AppData\\Roaming', 'Zotero', 'Zotero')])
		&& mod.zoteroHomes({ platform: 'win32', env: {}, home: 'H' })[0] === path.join('H', 'AppData', 'Roaming', 'Zotero', 'Zotero'))
	check('zoteroHomes darwin reads the Library path',
		mod.zoteroHomes({ platform: 'darwin', env: {}, home: 'H' })[0] === path.join('H', 'Library', 'Application Support', 'Zotero'))
	check('zoteroHomes linux returns ~/.zotero + the Flatpak path',
		JSON.stringify(mod.zoteroHomes({ platform: 'linux', env: {}, home: 'H' }))
			=== JSON.stringify([path.join('H', '.zotero', 'zotero'), path.join('H', '.var', 'app', 'org.zotero.Zotero', '.zotero', 'zotero')]))
	check('zoteroHomes linux+WSL stub appends the Windows users via the mount',
		JSON.stringify(mod.zoteroHomes({ platform: 'linux', env: {}, home: 'H', wsl: true, wslUsers: ['alice'] }))
			=== JSON.stringify([
				path.join('H', '.zotero', 'zotero'),
				path.join('H', '.var', 'app', 'org.zotero.Zotero', '.zotero', 'zotero'),
				path.join('/mnt/c', 'Users', 'alice', 'AppData', 'Roaming', 'Zotero', 'Zotero'),
			]))
	check('zoteroHomes wsl users can be scanned from a mount root (stubbed dir)', (() => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsl-mount-'))
		for (const user of ['realuser', 'Public', 'Default User']) fs.mkdirSync(path.join(root, 'Users', user), { recursive: true })
		fs.writeFileSync(path.join(root, 'Users', 'desktop.ini'), '')
		const homes = mod.zoteroHomes({ platform: 'linux', env: {}, home: 'H', wsl: true, wslMount: root })
		return homes.length === 3 && homes[2] === path.join(root, 'Users', 'realuser', 'AppData', 'Roaming', 'Zotero', 'Zotero')
	})())
	check('isWsl detects WSL from /proc/version text and rejects native linux',
		mod.isWsl({ platform: 'linux', procVersion: 'Linux version 5.15.153.1-microsoft-standard-WSL2' })
		&& mod.isWsl({ platform: 'linux', procVersion: 'Linux version 4.4.0-19041-Microsoft Microsoft Windows' })
		&& !mod.isWsl({ platform: 'linux', procVersion: 'Linux version 6.5.0-generic' })
		&& !mod.isWsl({ platform: 'win32' }))

	// --- xpi reading ----------------------------------------------------------
	check('readXpiVersion reads manifest.json out of the zip', mod.readXpiVersion(xpi).version === XPI_VERSION)
	const foreign = path.join(tmp, 'foreign.xpi')
	fs.writeFileSync(foreign, makeZip([['manifest.json', JSON.stringify({ version: '1', applications: { zotero: { id: 'nope@x' } } })]]))
	let rejected = false
	try { mod.readXpiVersion(foreign) } catch { rejected = true }
	check('readXpiVersion rejects an xpi for another add-on id', rejected)
	check('readZipEntry returns null for a missing entry', mod.readZipEntry(xpiBytes, 'nope.js') === null)

	// --- addon record ---------------------------------------------------------
	const entry = mod.buildAddonEntry({ xpiPath: xpi, version: XPI_VERSION })
	check('addon entry is active and registered as app-profile',
		entry.active === true && entry.userDisabled === false && entry.appDisabled === false
		&& entry.location === 'app-profile' && entry.id === 'dsh-in-zotero@dsh.local')
	check('addon entry points at the xpi with a jar: rootURI',
		entry.path === path.resolve(xpi) && entry.rootURI === `jar:${pathToFileURL(path.resolve(xpi)).href}!/`,
		entry.rootURI)
	check('addon entry declares the Zotero target application',
		entry.targetApplications[0].id === 'zotero@zotero.org')

	const db = { schemaVersion: 37, addons: [{ id: 'other@example.org', syncGUID: '{abc}', installDate: 1 }] }
	const added = mod.upsertAddonEntry(db, entry)
	check('upsertAddonEntry appends a new record and keeps the other add-on',
		added.action === 'added' && added.db.addons.length === 2 && added.db.addons[0].id === 'other@example.org')
	const bumped = mod.upsertAddonEntry(added.db, { ...entry, version: '9.9.10' })
	check('upsertAddonEntry updates in place (no duplicate, version bumped)',
		bumped.action === 'updated' && bumped.db.addons.length === 2
		&& bumped.db.addons[1].version === '9.9.10' && bumped.db.addons[1].syncGUID === added.db.addons[1].syncGUID)

	// --- install into a real profile -----------------------------------------
	const first = mod.installIntoProfile({ xpiPath: xpi, profileDir: profile })
	const written = JSON.parse(fs.readFileSync(path.join(profile, 'extensions.json'), 'utf8'))
	const record = written.addons.find(item => item.id === 'dsh-in-zotero@dsh.local')
	check('install writes the add-on record', first.action === 'added' && record?.version === XPI_VERSION)
	check('install copies the xpi into <profile>/extensions/',
		fs.existsSync(path.join(profile, 'extensions', 'dsh-in-zotero@dsh.local.xpi')))
	check('install keeps the pre-existing add-on intact', written.addons.some(item => item.id === 'other@example.org'))
	check('record path/rootURI point at the profile copy',
		record.path === path.join(profile, 'extensions', 'dsh-in-zotero@dsh.local.xpi')
		&& record.rootURI.endsWith('dsh-in-zotero@dsh.local.xpi!/'))
	check('registeredVersion reports the installed version', mod.registeredVersion(profile) === XPI_VERSION)

	const second = mod.installIntoProfile({ xpiPath: xpi, profileDir: profile })
	const rewritten = JSON.parse(fs.readFileSync(path.join(profile, 'extensions.json'), 'utf8'))
	check('re-running install is idempotent (updated, one record, backup kept)',
		second.action === 'updated' && rewritten.addons.filter(item => item.id === 'dsh-in-zotero@dsh.local').length === 1
		&& Boolean(second.backup) && fs.existsSync(second.backup))
	check('install never touches a malformed database silently', (() => {
		const broken = path.join(os.tmpdir(), `dsh-broken-${Date.now()}`)
		fs.mkdirSync(path.join(broken, 'extensions'), { recursive: true })
		fs.writeFileSync(path.join(broken, 'extensions.json'), '{not json')
		try { mod.installIntoProfile({ xpiPath: xpi, profileDir: broken }); return false }
		catch { return true }
	})())

	// --- mirrors --------------------------------------------------------------
	check('every asset mirror builds a github release URL',
		mod.ASSET_MIRRORS.every(mirror => mod.assetUrl('1.2.3', mirror).includes('github.com/Masterchiefm/dsh-in-zotero/releases/download/v1.2.3/dsh-in-zotero-1.2.3.xpi')))
	check('mirrors come before github direct',
		mod.ASSET_MIRRORS[0].prefix.includes('gh-proxy') && mod.ASSET_MIRRORS.at(-1).prefix === '')

	const calls = []
	const apiDown = async (url) => {
		calls.push(url)
		if (url.includes('api.github.com')) throw new Error('blocked')
		if (url.includes('update.json')) {
			return { ok: true, status: 200, json: async () => ({ addons: { 'dsh-in-zotero@dsh.local': { updates: [
				{ version: '0.1.9' }, { version: '0.1.32' }, { version: '0.1.10' },
			] } } }) }
		}
		throw new Error(`unexpected ${url}`)
	}
	const latest = await mod.latestVersion({ fetchImpl: apiDown })
	check('latestVersion falls back to update.json when the API is blocked', latest.version === '0.1.32', `${latest.version} via ${latest.source}`)

	const downloadCalls = []
	const halfBroken = async (url) => {
		downloadCalls.push(url)
		if (url.startsWith('https://gh-proxy.com/')) {
			return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('<html>proxy error</html>') }
		}
		if (url.startsWith('https://ghfast.top/')) {
			return { ok: true, status: 200, arrayBuffer: async () => xpiBytes }
		}
		throw new Error(`should not reach ${url}`)
	}
	const out = path.join(tmp, 'downloaded.xpi')
	const download = await mod.downloadXpi({ version: XPI_VERSION, out, fetchImpl: halfBroken, minBytes: 100 })
	check('downloadXpi skips a mirror that returns HTML and uses the next one',
		download.mirror === 'ghfast.top' && fs.existsSync(out) && download.bytes === xpiBytes.length,
		`${download.mirror}, attempts: ${download.attempts.join(' | ')}`)
	check('downloadXpi stops before github direct once a mirror worked',
		!downloadCalls.some(url => url.startsWith('https://github.com/')))

	const allBroken = async () => ({ ok: false, status: 429 })
	let failedHard = false
	try { await mod.downloadXpi({ version: '0.0.0', out: path.join(tmp, 'nope.xpi'), fetchImpl: allBroken }) }
	catch (error) { failedHard = String(error.message).includes('every mirror') }
	check('downloadXpi reports every mirror failure', failedHard)

	// --- probe: a stale token must not look like success ----------------------
	const stale = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stale-'))
	fs.mkdirSync(path.join(stale, 'dsh-in-zotero'), { recursive: true })
	fs.writeFileSync(path.join(stale, 'dsh-in-zotero', 'bridge-token'), 'stale-token')
	fs.writeFileSync(path.join(stale, 'prefs.js'), '')
	const notFound = async () => ({ status: 404, ok: false, json: async () => ({}) })
	const probe = await mod.probeProfile(stale, { fetchImpl: notFound, timeoutMs: 200 })
	check('probeProfile reports no-bridge even when a stale token exists',
		probe.state === 'no-bridge' && Boolean(mod.readToken(stale)), probe.state)

	fs.rmSync(tmp, { recursive: true, force: true })
	fs.rmSync(home, { recursive: true, force: true })
	fs.rmSync(noIni, { recursive: true, force: true })
	fs.rmSync(stale, { recursive: true, force: true })

	if (failed > 0) {
		console.error(`\n${failed} check(s) failed`)
		process.exit(1)
	}
	console.log('\nall installer checks passed')
}

main().catch((error) => {
	console.error(error)
	process.exit(1)
})
