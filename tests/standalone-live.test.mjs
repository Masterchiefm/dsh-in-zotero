// LIVE standalone test — real engine, real Zotero, real model:
//
// Boots the user's REAL `web` profile (the one the settings-pane installer /
// dshInstall seeds with dsh-in-zotero) WITHOUT the DSH_ZOTERO_* env
// pair — exactly how a standard `dsh web` runs the payload — then:
//   1. verifies boot-time bundle activation (the /api/zotero routes answer),
//   2. dispatches an AI metadata refetch on a sacrificial item whose title
//      matches the real paper (the playbook's same-source guardrail passes,
//      so the write-back actually runs),
//   3. waits for the turn via session.list's running flag,
//   4. verifies the write-back landed in the REAL library (abstract, Chinese
//      shortTitle, journal, real authors),
//   5. enumerates the agent's tool calls from the session archive
//      (multi-frame zstd — see AGENTS.md pit #41).
//
// The test item is created first and deleted after.
// Requires: .dsh-runtime installed, Zotero running with the plugin + HTTP
// server on, the `web` profile carrying the payload (debug.dshinstall
// install), model credentials in ~/.dsh.
// Usage: node tests/standalone-live.test.mjs

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const DSH_BIN = path.join(ROOT, '.dsh-runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const PROFILE = process.argv.includes('--profile') ? process.argv[process.argv.indexOf('--profile') + 1] : 'web'
const TURN_TIMEOUT = 420000
const REAL_TITLE = 'Single-molecule sequencing of the desiccation-tolerant grass Oropetium thomaeum'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let failed = 0
const check = (name, condition, detail = '') => {
	const mark = condition ? 'PASS' : 'FAIL'
	if (!condition) failed += 1
	console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** The default Zotero profile directory (from profiles.ini). */
function defaultZoteroProfile() {
	const root = process.platform === 'win32'
		? path.join(process.env.APPDATA, 'Zotero', 'Zotero', 'Profiles')
		: process.platform === 'darwin'
			? path.join(os.homedir(), 'Library', 'Application Support', 'Zotero', 'Profiles')
			: path.join(os.homedir(), '.zotero', 'zotero', 'Profiles')
	try {
		const ini = fs.readFileSync(path.join(root, 'profiles.ini'), 'utf8')
		const sections = ini.split(/^\[(?![^]]*\])/m).filter(Boolean)
		const def = sections.find(s => /^Default=1$/m.test(s))
		const entry = def ?? sections.find(s => /^Path=/m.test(s)) ?? ''
		const rel = /^Path=(.+)$/m.exec(entry)?.[1]?.trim()
		if (rel) return path.join(root, rel)
	}
	catch { /* fall through to the token-file scan */ }
	for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
		if (dir.isDirectory() && fs.existsSync(path.join(root, dir.name, 'dsh-in-zotero', 'bridge-token'))) {
			return path.join(root, dir.name)
		}
	}
	throw new Error(`no Zotero profile with a bridge token under ${root}`)
}

const ZOTERO_PROFILE = defaultZoteroProfile()

async function bridge(op, payload) {
	const token = fs.readFileSync(path.join(ZOTERO_PROFILE, 'dsh-in-zotero', 'bridge-token'), 'utf8').trim()
	const response = await fetch(`http://127.0.0.1:23119/dsh-bridge/${op}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-dsh-in-zotero-token': token },
		body: JSON.stringify(payload ?? {}),
		signal: AbortSignal.timeout(60000),
	})
	return response.json()
}

/** Enumerate the tool calls inside a session archive (multi-frame zstd). */
function archiveToolCalls(sessionId) {
	const sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')
	const dir = fs.readdirSync(sessionsRoot).find(name => fs.existsSync(path.join(sessionsRoot, name, sessionId, 'session.v4.jsonl.zstd')))
	if (!dir) return null
	const file = path.join(sessionsRoot, dir, sessionId, 'session.v4.jsonl.zstd')
	const calls = []
	let buf = fs.readFileSync(file)
	while (buf.length >= 5) {
		if (buf[0] !== 0x28 || buf[1] !== 0xB5 || buf[2] !== 0x2F || buf[3] !== 0xFD) break
		const fhd = buf[4]
		const singleSegment = (fhd & 0x20) !== 0
		const fcsFlag = fhd >>> 6
		const checksum = (fhd & 0x04) !== 0
		const dictFlag = fhd & 0x03
		let i = 5
		if (!singleSegment) i += 1
		i += [0, 1, 2, 4][dictFlag]
		i += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
		let last = false
		while (!last && i + 3 <= buf.length) {
			const h = buf.readUIntLE(i, 3)
			last = (h & 1) === 1
			i += 3 + (h >>> 3)
		}
		if (checksum) i += 4
		const frame = buf.subarray(0, i)
		buf = buf.subarray(i)
		try {
			const text = zstdDecompressSync(frame).toString('utf8')
			for (const line of text.split('\n')) {
				if (!line.trim()) continue
				try {
					// Archive records are top-level {type, data}; tolerate an
					// .event wrapper too (older/other writers).
					const rec = JSON.parse(line)
					const type = rec?.type ?? rec?.event?.type
					const data = rec?.data ?? rec?.event?.data
					if (type === 'tool/call') calls.push(String(data?.name ?? ''))
				}
				catch { /* non-JSON line */ }
			}
		}
		catch { /* undecodable frame */ }
	}
	return calls
}

async function main() {
	if (!fs.existsSync(DSH_BIN)) {
		console.error('runtime missing — run scripts/install-runtime.mjs')
		process.exit(2)
	}
	const manifest = path.join(os.homedir(), '.dsh', 'profiles', PROFILE, 'package.json')
	if (!fs.existsSync(manifest) || !JSON.parse(fs.readFileSync(manifest, 'utf8'))?.dsh?.profile?.bundles?.includes('dsh-in-zotero')) {
		console.error(`profile "${PROFILE}" does not carry dsh-in-zotero — install it first (Zotero settings toggle, or POST /dsh-bridge/debug.dshinstall {"action":"install"})`)
		process.exit(2)
	}

	// --- seed a realistic stub: real title + DOI, everything else missing -------
	const created = await bridge('add', {
		itemType: 'journalArticle',
		fields: { title: REAL_TITLE, DOI: '10.1038/nature15714' },
	})
	check('test item created in the real library', created.ok === true, `id ${created?.item?.id}`)
	if (!created.ok) process.exit(1)
	const itemId = created.item.id
	let engine = null
	let archiveSessionId = null
	try {
		// --- boot the profile WITHOUT the env pair (standalone activation) -------
		const env = { ...process.env }
		delete env.DSH_ZOTERO_PORT
		delete env.DSH_ZOTERO_TOKEN
		delete env.DSH_IN_ZOTERO
		delete env.ZOTERO_PROFILES_DIR
		delete env.DSH_HOME
		engine = spawn(process.execPath, [DSH_BIN, '--profile', PROFILE, '--no-open', '--port', '0'], {
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		let out = ''
		let err = ''
		engine.stdout.on('data', chunk => { out += chunk })
		engine.stderr.on('data', chunk => { err += chunk })
		const urlLine = await new Promise((resolve, reject) => {
			const started = Date.now()
			const poll = setInterval(() => {
				const match = /dsh web: (\S+)/.exec(out)
				if (match) { clearInterval(poll); resolve(match[1]) }
				else if (Date.now() - started > 150000 || engine.exitCode !== null) {
					clearInterval(poll)
					reject(new Error(`engine did not start\nstdout:\n${out.slice(-1200)}\nstderr:\n${err.slice(-1200)}`))
				}
			}, 200)
		})
		check('engine boots standalone (no env pair)', /^https?:\/\/127\.0\.0\.1:\d+\/\?token=/.test(urlLine))

		const base = new URL(urlLine).origin
		const token = new URL(urlLine).searchParams.get('token')
		const connect = await fetch(`${base}/connect?token=${encodeURIComponent(token)}&interactions=none`, { redirect: 'manual' })
		const cookies = (connect.headers.getSetCookie?.() ?? []).map(line => line.split(';')[0]).join('; ')
		check('API cookie exchange', cookies.length > 0)

		const api = async (path, body) => (await fetch(`${base}${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', cookie: cookies },
			body: JSON.stringify(body ?? {}),
		})).json()

		const status = await api('/api/zotero/rpc', { op: 'status', payload: {} })
		check('payload route served on the standalone engine', status.ok === true, `v${status.version}`)

		// --- dispatch the refetch task (a REAL model turn) -------------------------
		const refetch = await api('/api/zotero/rpc', {
			op: 'task.refetch',
			payload: { items: [{ id: itemId, title: REAL_TITLE, itemType: 'journalArticle', doi: '10.1038/nature15714' }] },
		})
		check('task.refetch dispatched', refetch.ok === true, refetch.sessionId?.slice(0, 16))
		if (!refetch.ok) throw new Error(JSON.stringify(refetch).slice(0, 300))

		// --- wait for the turn via session.list's running flag ---------------------
		const deadline = Date.now() + TURN_TIMEOUT
		const started = Date.now()
		let sawRunning = false
		let settled = false
		while (Date.now() < deadline) {
			await delay(5000)
			const list = await api('/api/zotero/rpc', { op: 'session.list', payload: {} })
			const row = (list.items ?? []).find(s => (s.sessionId ?? s.id) === refetch.sessionId)
			if (row?.running) sawRunning = true
			else if (row && sawRunning) { settled = true; break }
			else if (row && Date.now() - started > 90000) { settled = true; break }
		}
		check('agent turn ran and settled', settled === true, sawRunning ? '(observed running → finished)' : '(settled without observing running)')

		// --- the write-back landed in the REAL library -------------------------------
		const after = await bridge('item', { id: itemId })
		const fields = after?.item?.fields ?? {}
		check('write-back: abstractNote filled', String(fields.abstractNote ?? '').length > 50, String(fields.abstractNote ?? '').slice(0, 60))
		check('write-back: shortTitle filled (中文概括)', String(fields.shortTitle ?? '').length > 0, String(fields.shortTitle ?? '').slice(0, 40))
		check('write-back: publication metadata filled', String(fields.publicationTitle ?? '').length > 0, String(fields.publicationTitle ?? '').slice(0, 40))
		check('write-back: real authors restored', (after?.item?.creators ?? []).length >= 3, `${(after?.item?.creators ?? []).length} creators`)

		archiveSessionId = refetch.sessionId
	}
	finally {
		if (engine) {
			try { engine.kill() } catch { /* already gone */ }
			await delay(1500)
		}
		// The session log flushes as the engine exits — decode the archive AFTER
		// the kill, retrying while the flush lands (the file grows for a few
		// seconds after SIGTERM).
		if (archiveSessionId) {
			let calls = []
			for (let attempt = 0; attempt < 8 && calls.length === 0; attempt++) {
				if (attempt > 0) await delay(2500)
				calls = archiveToolCalls(archiveSessionId) ?? []
			}
			check('archive: agent called zotero_* tools', calls.some(name => name.startsWith('zotero_')), JSON.stringify(calls))
			check('archive: zotero_update wrote back', calls.includes('zotero_update'))
		}
		try {
			const gone = await bridge('trash', { id: itemId, action: 'delete' })
			check('test item deleted', gone.ok === true)
		}
		catch (error) {
			check('test item deleted', false, String(error?.message ?? error))
		}
	}
	console.log(failed === 0 ? '\nstandalone live test passed' : `\n${failed} check(s) FAILED`)
	process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
	console.error(error)
	process.exit(1)
})
