// Standalone-mode tests for the dsh bridge payload: the Zotero discovery
// layer (src/connection.js) that lets the payload run inside the user's OWN
// dsh (desktop app / npm `dsh web`) instead of the Zotero-spawned sidecar.
//
// No engine boot needed for the core checks — they exercise the connection
// primitives and the zotero_* tools directly against the mock Zotero bridge,
// with a fake Zotero profile tree standing in for the real
// <profile>/dsh-in-zotero/bridge-token discovery targets. When .dsh-runtime
// is installed, an extra smoke phase boots a REAL engine WITHOUT the
// DSH_IN_ZOTERO env pair (standalone activation path) and verifies the
// payload activates cleanly.
//
// Usage: node tests/standalone.test.mjs

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { startMockZotero } from './mock-zotero.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PAYLOAD = path.join(ROOT, 'dsh-plugin')

let failed = 0
const check = (name, condition, detail = '') => {
	const mark = condition ? 'PASS' : 'FAIL'
	if (!condition) failed += 1
	console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A fake Zotero profiles tree: <root>/<profile>/prefs.js + the bridge token
 * the real Zotero plugin writes at <profile>/dsh-in-zotero/bridge-token. */
function fakeZoteroTree(port, token) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-standalone-zotero-'))
	const profileDir = path.join(root, 'abc123.default')
	fs.mkdirSync(path.join(profileDir, 'dsh-in-zotero'), { recursive: true })
	fs.writeFileSync(path.join(profileDir, 'dsh-in-zotero', 'bridge-token'), token)
	fs.writeFileSync(path.join(profileDir, 'prefs.js'),
		`user_pref("extensions.zotero.httpServer.port", ${port});\n`)
	// A decoy profile without our plugin must not confuse discovery.
	fs.mkdirSync(path.join(root, 'other.profile'), { recursive: true })
	return { root, profileDir }
}

async function main() {
	const connection = await import(pathToFileURL(path.join(PAYLOAD, 'src', 'connection.js')).href)

	// --- discovery primitives ---------------------------------------------------
	const mock = await startMockZotero({ port: 0, token: 'standalone-token' })
	const tree = fakeZoteroTree(mock.port, 'standalone-token')
	const env = { ZOTERO_PROFILES_DIR: path.join(tree.root) }

	const targets = connection.findBridgeTargets(env)
	check('findBridgeTargets finds the tokened profile only', targets.length === 1
		&& targets[0].token === 'standalone-token' && targets[0].port === mock.port
		&& targets[0].profileDir === tree.profileDir, JSON.stringify(targets[0] ?? {}))

	const noTargets = connection.findBridgeTargets({ ZOTERO_PROFILES_DIR: path.join(tree.root, 'other.profile') })
	check('findBridgeTargets ignores profiles without a token', noTargets.length === 0)

	// --- probe classification ---------------------------------------------------
	const probeOk = await connection.probeZotero(mock.port, 'standalone-token')
	check('probeZotero: right token → connected', probeOk.state === 'connected' && probeOk.info?.ok === true,
		`${probeOk.state} v${probeOk.info?.version ?? '?'}`)
	const probeBad = await connection.probeZotero(mock.port, 'wrong-token')
	check('probeZotero: wrong token → bad-token', probeBad.state === 'bad-token')
	const probeDead = await connection.probeZotero(mock.port + 1, 'standalone-token')
	check('probeZotero: dead port → no-zotero', probeDead.state === 'no-zotero')

	// --- standalone connection lifecycle ------------------------------------------
	const standalone = connection.createConnection({
		logger: { info() {}, warn() {} },
		env: { ZOTERO_PROFILES_DIR: path.join(tree.root) },
	})
	check('standalone connection reports mode', standalone.embedded === false)

	const snap1 = await standalone.snapshot()
	check('snapshot discovers and connects', snap1.connected === true && snap1.mode === 'standalone'
		&& snap1.port === mock.port && snap1.profileDir === tree.profileDir, snap1.detail)

	const statusBody = await standalone.request('status')
	check('request routes through the discovered target', statusBody.ok === true && statusBody.items === 3)

	// Zotero "restarts on another port with a rotated token" — the request
	// path must re-discover on failure instead of pinning the dead target.
	await mock.stop()
	const mock2 = await startMockZotero({ port: 0, token: 'rotated-token' })
	fs.writeFileSync(path.join(tree.profileDir, 'dsh-in-zotero', 'bridge-token'), 'rotated-token')
	fs.writeFileSync(path.join(tree.profileDir, 'prefs.js'),
		`user_pref("extensions.zotero.httpServer.port", ${mock2.port});\n`)
	const statusBody2 = await standalone.request('status')
	check('request re-discovers after the target moved', statusBody2.ok === true, `new port ${mock2.port}`)

	const snap2 = await standalone.snapshot({ force: true })
	check('snapshot follows the rotated token', snap2.connected === true && snap2.port === mock2.port)

	// --- embedded mode still honours the env pair ----------------------------------
	const embedded = connection.createConnection({
		logger: { info() {}, warn() {} },
		env: {
			DSH_ZOTERO_PORT: String(mock2.port),
			DSH_ZOTERO_TOKEN: 'rotated-token',
			ZOTERO_PROFILES_DIR: path.join(tree.root, 'does-not-matter'),
		},
	})
	check('embedded connection detected', embedded.embedded === true)
	const embeddedBody = await embedded.request('status')
	check('embedded request uses the env target', embeddedBody.ok === true)

	// --- no token anywhere → a diagnosis the agent can act on -----------------------
	// The state is machine-dependent: with no token file the port walk may
	// still find a live Zotero (on the dev box the REAL Zotero answers on
	// 23119 — and its deployed plugin predates the ping op, so it reads as
	// "no-bridge"). Both states are valid diagnoses with manual coverage.
	const offline = connection.createConnection({
		logger: { info() {}, warn() {} },
		env: { ZOTERO_PROFILES_DIR: path.join(tree.root, 'other.profile') }, // no token anywhere
	})
	const snapOffline = await offline.snapshot({ force: true })
	check('no token file → disconnected with a state the manual covers',
		snapOffline.connected === false && ['no-zotero', 'no-bridge'].includes(snapOffline.state),
		snapOffline.state)
	let offlineError = null
	try { await offline.request('status') }
	catch (error) { offlineError = error }
	check('request without a usable target throws a coded diagnosis',
		offlineError?.code === 'zotero/unreachable' || offlineError?.code === 'zotero/no-bridge',
		offlineError?.code)

	// --- tools in standalone mode (zoteroClient picks the shared env) --------------
	delete process.env.DSH_ZOTERO_PORT
	delete process.env.DSH_ZOTERO_TOKEN
	process.env.ZOTERO_PROFILES_DIR = path.join(tree.root)
	try {
		const tools = await import(pathToFileURL(path.join(PAYLOAD, 'src', 'tools.js')).href)
		const defs = tools.createTools({ logger: { info() {}, warn() {} } })
		const byName = new Map(defs.map(def => [def.name, def]))
		const statusTool = await byName.get('zotero_status').execute({})
		check('tool zotero_status works standalone + reports the connection',
			statusTool.ok === true && statusTool.connection?.mode === 'standalone'
			&& statusTool.connection?.port === mock2.port,
			`mode=${statusTool.connection?.mode} port=${statusTool.connection?.port}`)

		// Zotero gone → zotero_status throws the diagnosis (the standalone
		// guidance's manual is what the agent follows next). Which state
		// depends on what else answers on the port range (dev box caveat: the
		// real Zotero with a pre-ping plugin reads as "no-bridge").
		await mock2.stop()
		let statusError = null
		try { await byName.get('zotero_status').execute({}) }
		catch (error) { statusError = error }
		check('tool zotero_status reports disconnection with a state code',
			['zotero/no-zotero', 'zotero/no-bridge', 'zotero/bad-token'].includes(statusError?.code)
			&& /Zotero/.test(String(statusError?.message)),
			`${statusError?.code}`)
	}
	finally {
		delete process.env.ZOTERO_PROFILES_DIR
	}

	// --- guidance shapes -------------------------------------------------------------
	const prompts = await import(pathToFileURL(path.join(PAYLOAD, 'src', 'prompts.js')).href)
	const disconnected = prompts.standaloneGuidance(snapOffline)
	check('standaloneGuidance (disconnected) carries the install manual',
		disconnected.includes('【Zotero 插件自动安装手册】')
		&& disconnected.includes('install-to-zotero.mjs')
		&& disconnected.includes('--download')
		&& disconnected.includes('--check'))
	// The manual exists to prevent the 0.1.32 failure mode: a bare xpi copy is a
	// no-op on Zotero 10 (extensions.json is what loads the plugin) and a stale
	// bridge-token is not progress.
	check('install manual names the Zotero 10 registration trap and the stale token',
		/extensions\.json/.test(disconnected)
		&& disconnected.includes('dsh-in-zotero@dsh.local.xpi')
		&& /bridge-token/.test(disconnected)
		&& /404/.test(disconnected))
	check('install manual prefers mirrors over GitHub direct',
		disconnected.includes('gh-proxy.com') && disconnected.includes('ghfast.top')
		&& disconnected.includes('ghproxy.net')
		&& disconnected.indexOf('gh-proxy.com') < disconnected.indexOf('git clone'))
	const withInstaller = prompts.standaloneGuidance({ connected: false, state: 'no-bridge', port: 23119, installerPath: 'C:\\payload\\scripts\\install-to-zotero.mjs' })
	check('install manual uses the snapshot installer path when present',
		withInstaller.includes('C:\\payload\\scripts\\install-to-zotero.mjs'))
	const connectedGuidance = prompts.standaloneGuidance({ connected: true, state: 'connected', port: 23119, detail: '已连接 Zotero（127.0.0.1:23119，Zotero 10）' })
	check('standaloneGuidance (connected) has rules but no manual',
		connectedGuidance.includes('zotero_*') && !connectedGuidance.includes('【Zotero 插件自动安装手册】'))
	const embeddedGuidance = prompts.zoteroGuidance(null)
	check('zoteroGuidance keeps its embedded shape',
		embeddedGuidance.includes('「Zotero 文献助手·上下文」') && !embeddedGuidance.includes('自动安装手册')
		&& embeddedGuidance.includes('绝不重启或关闭 Zotero'))

	fs.rmSync(tree.root, { recursive: true, force: true })

	// --- engine smoke test: standalone ACTIVATION (no env pair) -------------------
	// sidecar.test.mjs boots the engine embedded (DSH_IN_ZOTERO=1); here the
	// engine boots without it — the payload must still activate (tools,
	// guidance section with the probe loop, /api routes) with the connection
	// discovering the mock through the fake profile tree.
	const RUNTIME = path.join(ROOT, '.dsh-runtime')
	const DSH_BIN = path.join(RUNTIME, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
	if (fs.existsSync(DSH_BIN)) {
		const mock3 = await startMockZotero({ port: 0, token: 'engine-token' })
		const tree3 = fakeZoteroTree(mock3.port, 'engine-token')
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-standalone-home-'))
		const profileName = 'zotero-standalone-test'
		const profileDir = path.join(home, 'profiles', profileName)
		const bridgeDir = path.join(profileDir, 'node_modules', 'dsh-in-zotero')
		const files = ['package.json', 'cordis.patch.yml', 'index.js', 'client.js', 'src/version.js', 'src/connection.js', 'src/platform.js', 'src/zoteroClient.js', 'src/metadata.js', 'src/prompts.js', 'src/sessions.js', 'src/translate.js', 'src/tools.js', 'src/word/zip.js', 'src/word/xml.js', 'src/word/htmlruns.js', 'src/word/docx.js', 'src/word/index.js']
		for (const rel of files) {
			fs.mkdirSync(path.dirname(path.join(bridgeDir, rel)), { recursive: true })
			fs.copyFileSync(path.join(PAYLOAD, rel), path.join(bridgeDir, rel))
		}
		fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
			name: `dsh-profile-${profileName}`,
			private: true,
			dependencies: { 'dsh-in-zotero': '0.2.0' },
			dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-in-zotero'] } },
		}, null, 2))
		fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '[]\n')
		fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')

		const env = { ...process.env }
		delete env.DSH_ZOTERO_PORT
		delete env.DSH_ZOTERO_TOKEN
		delete env.DSH_IN_ZOTERO
		env.DSH_HOME = home
		env.ZOTERO_PROFILES_DIR = tree3.root
		const child = spawn(process.execPath, [DSH_BIN, '--profile', profileName, '--no-open', '--port', '0'], {
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		let out = ''
		let err = ''
		child.stdout.on('data', chunk => { out += chunk })
		child.stderr.on('data', chunk => { err += chunk })
		try {
			const urlLine = await new Promise((resolve, reject) => {
				const started = Date.now()
				const poll = setInterval(() => {
					const match = /dsh web: (\S+)/.exec(out)
					if (match) {
						clearInterval(poll)
						resolve(match[1])
					}
					else if (Date.now() - started > 120000) {
						clearInterval(poll)
						reject(new Error(`engine did not report its URL\nstdout:\n${out.slice(-1500)}\nstderr:\n${err.slice(-1500)}`))
					}
					else if (child.exitCode !== null) {
						clearInterval(poll)
						reject(new Error(`engine exited early (${child.exitCode})\nstdout:\n${out.slice(-1500)}\nstderr:\n${err.slice(-1500)}`))
					}
				}, 200)
			})
			check('standalone engine boots with the payload', /^https?:\/\/127\.0\.0\.1:\d+\/\?token=/.test(urlLine))
			await delay(3000) // let bundle activation settle
			// The engine's logger does not route bundle info lines to stdio in
			// this configuration — activation is asserted behaviorally below
			// (the /api/zotero routes only exist if apply() ran) plus the
			// absence of the engine's skip/activate-failure stderr markers.
			check('no bundle activation failures', !/did not activate|skipping profile bundle/.test(out + err),
				err.split('\n').filter(l => /skipping|activate/i.test(l)).slice(0, 2).join(' | ').slice(0, 100))

			const base = new URL(urlLine).origin
			const token = new URL(urlLine).searchParams.get('token')
			const connect = await fetch(`${base}/connect?token=${encodeURIComponent(token)}&interactions=none`, { redirect: 'manual' })
			const cookies = (connect.headers.getSetCookie?.() ?? []).map(line => line.split(';')[0]).join('; ')
			const statusResponse = await fetch(`${base}/api/zotero/rpc`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...(cookies ? { cookie: cookies } : {}) },
				body: JSON.stringify({ op: 'status', payload: {} }),
			})
			const statusJson = await statusResponse.json()
			check('standalone engine serves the bridge routes', statusJson.ok === true && typeof statusJson.version === 'string',
				`v${statusJson.version}`)
		}
		finally {
			child.kill()
			await mock3.stop()
			fs.rmSync(home, { recursive: true, force: true })
			fs.rmSync(tree3.root, { recursive: true, force: true })
		}
	}
	else {
		console.log('SKIP  standalone engine smoke test (no .dsh-runtime — run scripts/install-runtime.mjs)')
	}

	console.log(failed === 0 ? '\nall standalone checks passed' : `\n${failed} check(s) FAILED`)
	process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
	console.error(error)
	process.exit(1)
})
