// Zotero connection for the dsh-in-zotero bridge payload — resolves where the
// user's Zotero lives and how to reach its bridge endpoints.
//
// Embedded mode: the Zotero plugin spawned this engine and passed
// DSH_ZOTERO_PORT / DSH_ZOTERO_TOKEN in the environment. The env pair is
// authoritative and is never re-discovered.
//
// Standalone mode (this payload installed in the user's OWN dsh — desktop app
// or npm install): no env vars arrive, so we discover a running Zotero
// ourselves. The Zotero plugin persists its bridge token next to the profile
// (<zotero profile>/dsh-in-zotero/bridge-token, rewritten at every Zotero
// startup); the HTTP server port comes from the profile's prefs.js (default
// 23119). Every candidate is probed against /dsh-bridge/ping, which answers
// 200 + {ok:true} when connected, 403 for a stale token, and 404/400 when the
// server is up but the Zotero-side plugin is missing.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { wslZoteroHomes } from './platform.js'

const TOKEN_HEADER = 'x-dsh-in-zotero-token'
const DEFAULT_PORT = 23119
// Zotero's official local-server port range (its own connector probes the same
// range when the preferred port is taken — see zotero-plugin's enableHttpServer).
const PORT_RANGE = Array.from({ length: 13 }, (_, i) => DEFAULT_PORT + i)
const PROBE_TIMEOUT_MS = 2500

/** Absolute path of the installer that ships INSIDE this payload. A dsh whose
 * plugin is installed already has it on disk, so a disconnected agent can
 * install the Zotero side without downloading anything but the xpi itself
 * (--download does even that). Older payloads simply lack the file. */
export const INSTALLER_PATH = path.join(
	path.dirname(path.dirname(fileURLToPath(import.meta.url))),
	'scripts', 'install-to-zotero.mjs',
)

/** The installer as the snapshot exposes it: only when it really exists. */
function installerPath() {
	try {
		return fs.statSync(INSTALLER_PATH).isFile() ? INSTALLER_PATH : null
	}
	catch { return null }
}

/**
 * Directories that may contain Zotero profiles (each profile dir holds
 * prefs.js and possibly dsh-in-zotero/bridge-token).
 * @param {object} [env] environment to read (tests inject their own)
 * @returns {string[]} existing candidate dirs (the "Profiles" level)
 */
export function zoteroProfilesDirs(env = process.env) {
	const dirs = []
	if (env.ZOTERO_PROFILES_DIR) dirs.push(env.ZOTERO_PROFILES_DIR) // test hook / power users
	if (process.platform === 'win32' && env.APPDATA) {
		dirs.push(path.join(env.APPDATA, 'Zotero', 'Zotero', 'Profiles'))
	}
	if (process.platform === 'darwin') {
		dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'Zotero', 'Profiles'))
	}
	if (process.platform === 'linux') {
		// Linux layout quirk (measured on Zotero 10.0.8, WSL Ubuntu 22.04):
		// profiles sit DIRECTLY under ~/.zotero/zotero (profiles.ini included)
		// — there is no Profiles level like on Windows. Push both shapes; the
		// scan below skips dirs without tokened profiles, so the absent shape
		// costs one failed readdir. The flat level is what the installer's
		// zoteroHomes() resolves profiles.ini against.
		dirs.push(path.join(os.homedir(), '.zotero', 'zotero'))
		dirs.push(path.join(os.homedir(), '.zotero', 'zotero', 'Profiles'))
		// WSL boundary: the user's Zotero may be the Windows install — mirrored
		// networking reaches 127.0.0.1 across the boundary and the profile files
		// (bridge-token, prefs.js) are readable through /mnt/c. Same candidates
		// as the installer's zoteroHomes() WSL branch (src/platform.js).
		for (const home of wslZoteroHomes()) {
			dirs.push(path.join(home, 'Profiles'))
		}
	}
	const out = []
	for (const dir of dirs) {
		if (!dir || out.some((seen) => path.resolve(seen) === path.resolve(dir))) continue
		try {
			fs.accessSync(dir)
			out.push(dir)
		}
		catch { /* not on this machine */ }
	}
	return out
}

/** The bridge token's on-disk home inside a Zotero profile. */
export function bridgeTokenPath(profileDir) {
	return path.join(profileDir, 'dsh-in-zotero', 'bridge-token')
}

/** Read the local HTTP server port from a profile's prefs.js (if customized). */
export function readServerPort(profileDir) {
	try {
		const prefs = fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8')
		const match = /user_pref\("extensions\.zotero\.httpServer\.port",\s*(\d+)\)/.exec(prefs)
		if (match) {
			const port = Number(match[1])
			if (Number.isInteger(port) && port > 0 && port < 65536) return port
		}
	}
	catch { /* no prefs.js / unreadable — default port */ }
	return DEFAULT_PORT
}

/**
 * Every Zotero profile on this machine that carries a bridge token (the
 * marker that the Zotero-side plugin is installed there). Ordered by
 * modification time, newest first — the profile the user actually runs is
 * almost always the one that wrote its token most recently.
 * @returns {{profileDir:string, token:string, port:number, at:number}[]}
 */
export function findBridgeTargets(env = process.env) {
	const out = []
	for (const profilesDir of zoteroProfilesDirs(env)) {
		let entries = []
		try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }) }
		catch { continue }
		for (const entry of entries) {
			if (!entry.isDirectory()) continue
			const profileDir = path.join(profilesDir, entry.name)
			try {
				const tokenFile = bridgeTokenPath(profileDir)
				const token = fs.readFileSync(tokenFile, 'utf8').trim()
				if (!token) continue
				const stat = fs.statSync(tokenFile)
				out.push({ profileDir, token, port: readServerPort(profileDir), at: stat.mtimeMs })
			}
			catch { /* no token file / unreadable — skip this profile */ }
		}
	}
	out.sort((a, b) => b.at - a.at)
	return out
}

/** Is a live Zotero server answering on this port (connector ping — every
 * Zotero HTTP server exposes it; unrelated services squatting the port do
 * not)? Used to classify "something answered, but not our bridge". */
async function connectorAlive(port, { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
	try {
		const response = await fetchImpl(`http://127.0.0.1:${port}/connector/ping`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'X-Zotero-Connector-Api-Version': '3' },
			body: '{}',
			signal: AbortSignal.timeout(timeoutMs),
		})
		return response.ok
	}
	catch {
		return false
	}
}

/**
 * Probe one (port, token) pair.
 * @returns {Promise<{state:'connected'|'bad-token'|'no-bridge'|'no-zotero', info?:object}>}
 */
export async function probeZotero(port, token, { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
	try {
		const response = await fetchImpl(`http://127.0.0.1:${port}/dsh-bridge/ping`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
			body: '{}',
			signal: AbortSignal.timeout(timeoutMs),
		})
		if (response.status === 403) return { state: 'bad-token' }
		if (response.ok) {
			try {
				const body = await response.json()
				if (body?.ok === true) return { state: 'connected', info: body }
			}
			catch { /* fall through to ambiguous */ }
			// A 200 from something that is not our bridge — keep classifying.
		}
		// The bridge is missing but SOMETHING answered. Confirm it is Zotero
		// via the connector ping endpoint; a port squatted by an unrelated
		// service must not be reported as "Zotero without the plugin".
		return (await connectorAlive(port, { fetchImpl, timeoutMs }))
			? { state: 'no-bridge' }
			: { state: 'no-zotero' }
	}
	catch {
		return { state: 'no-zotero' }
	}
}

/**
 * A long-lived connection resolver. `request()` is what the zotero_* tools
 * call (embedded and standalone alike); `snapshot()` is what the system-prompt
 * guidance and the zotero_status tool report.
 *
 * @param {object} [options]
 * @param {object} [options.logger]
 * @param {object} [options.env] environment (tests inject their own)
 * @param {Function} [options.fetchImpl] fetch implementation (tests)
 * @param {number} [options.snapshotTtlMs] cache window for snapshot()
 */
export function createConnection(options = {}) {
	const {
		logger = console,
		env = process.env,
		fetchImpl = fetch,
		snapshotTtlMs = 5_000,
	} = options

	const embedded = !!(env.DSH_ZOTERO_PORT && env.DSH_ZOTERO_TOKEN)
	const envTarget = embedded
		? { port: Number(env.DSH_ZOTERO_PORT), token: String(env.DSH_ZOTERO_TOKEN), profileDir: null }
		: null

	let cache = { at: 0, snapshot: null }
	let known = null // last (port, token) pair that answered ok

	/** Try every plausible port for one token. Connection-refused fails in
	 * milliseconds, so walking the 13-port range is cheap compared with a
	 * single 2.5s timeout against a live-but-wrong service. */
	async function probeTarget(target) {
		const ports = [target.port, ...PORT_RANGE.filter((p) => p !== target.port)]
		let sawNoBridge = null
		for (const port of ports) {
			const result = await probeZotero(port, target.token, { fetchImpl })
			if (result.state === 'connected') {
				return { state: 'connected', port, token: target.token, profileDir: target.profileDir, info: result.info }
			}
			if (result.state === 'no-bridge') sawNoBridge ??= { state: 'no-bridge', port, profileDir: target.profileDir }
			if (result.state === 'bad-token') return { state: 'bad-token', port, profileDir: target.profileDir }
			// no-zotero: this port has no listener — keep scanning.
		}
		return sawNoBridge ?? { state: 'no-zotero', port: target.port, profileDir: target.profileDir }
	}

	async function runDiscovery() {
		if (envTarget) {
			const result = await probeTarget(envTarget)
			return finish(result, 'embedded')
		}
		const targets = findBridgeTargets(env)
		if (targets.length === 0) {
			// No Zotero profile on this machine carries a token: either Zotero
			// itself is absent, or it runs without our plugin. Walk the port
			// range for a live Zotero server to tell those apart.
			for (const port of PORT_RANGE) {
				if (await connectorAlive(port, { fetchImpl })) {
					return finish({ state: 'no-bridge', port, profileDir: null }, 'standalone')
				}
			}
			return finish({ state: 'no-zotero', port: DEFAULT_PORT, profileDir: null }, 'standalone')
		}
		for (const target of targets) {
			const result = await probeTarget(target)
			if (result.state === 'connected') return finish(result, 'standalone')
			// bad-token / no-bridge on the freshest profile is the diagnosis
			// the agent acts on — keep probing older profiles only for
			// connected; anything else reports the freshest finding.
			if (result.state !== 'no-zotero') return finish(result, 'standalone')
		}
		return finish({ state: 'no-zotero', port: targets[0].port, profileDir: targets[0].profileDir }, 'standalone')
	}

	function finish(result, mode) {
		const connected = result.state === 'connected'
		const snapshot = {
			mode,
			connected,
			state: result.state,
			port: result.port ?? null,
			// The token never leaves this module — snapshots reach agents and logs.
			profileDir: result.profileDir ?? null,
			pluginVersion: connected ? String(result.info?.version ?? '') : '',
			zoteroVersion: connected ? String(result.info?.zoteroVersion ?? '') : '',
			installerPath: connected ? null : installerPath(),
			detail: connected
				? `已连接 Zotero（127.0.0.1:${result.port}${result.info?.zoteroVersion ? `，Zotero ${result.info.zoteroVersion}` : ''}）`
				: describe(result.state, result.port),
		}
		if (connected) known = { port: result.port, token: result.token, profileDir: result.profileDir }
		else if (result.state === 'bad-token') known = null
		cache = { at: Date.now(), snapshot }
		return snapshot
	}

	function describe(state, port) {
		if (state === 'bad-token') {
			return `Zotero 正在运行（127.0.0.1:${port ?? DEFAULT_PORT}）且已装 dsh-in-zotero 插件，但桥接令牌已过期（该 Zotero profile 的令牌与磁盘记录不一致）。等 Zotero 重启后它会重写令牌文件，再重试。`
		}
		if (state === 'no-bridge') {
			return `Zotero 正在运行（127.0.0.1:${port ?? DEFAULT_PORT}）但未安装 dsh-in-zotero 插件（/dsh-bridge/* 不存在）。按系统提示词中的安装手册为其安装。`
		}
		return `无法连接 Zotero（127.0.0.1:${port ?? DEFAULT_PORT}）：Zotero 未运行，或其本地 HTTP 服务器未开启。可启动 Zotero 后重试。`
	}

	/** Cached connection state (a probe at most once per TTL). */
	async function snapshot({ force = false } = {}) {
		if (!force && cache.snapshot && Date.now() - cache.at < snapshotTtlMs) return cache.snapshot
		try {
			return await runDiscovery()
		}
		catch (error) {
			logger.warn?.(`dsh-in-zotero: zotero discovery failed: ${error?.message ?? error}`)
			const snapshot = {
				mode: embedded ? 'embedded' : 'standalone',
				connected: false,
				state: 'no-zotero',
				port: envTarget?.port ?? DEFAULT_PORT,
				profileDir: null,
				pluginVersion: '',
				zoteroVersion: '',
				installerPath: installerPath(),
				detail: `Zotero 连接探测失败：${error?.message ?? error}`,
			}
			cache = { at: Date.now(), snapshot }
			return snapshot
		}
	}

	/** The (port, token) a tool call should use right now. */
	async function resolveTarget() {
		// Embedded: the env pair is authoritative — never re-probe for it.
		if (envTarget) return envTarget
		if (known && Date.now() - cache.at < snapshotTtlMs * 6) return known
		const snap = await snapshot({ force: known == null })
		if (known) return known
		const error = new Error(snap.detail)
		error.code = snap.state === 'no-bridge' ? 'zotero/no-bridge'
			: snap.state === 'bad-token' ? 'zotero/bad-token' : 'zotero/unreachable'
		throw error
	}

	/**
	 * POST one bridge op. Standalone mode re-discovers once on failure
	 * (Zotero may have started, or its token file been rewritten, since the
	 * last probe) before giving up.
	 */
	async function request(op, payload = {}, { timeoutMs = 60_000 } = {}) {
		const attempt = async (target) => {
			try {
				return await fetchImpl(`http://127.0.0.1:${target.port}/dsh-bridge/${op}`, {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						[TOKEN_HEADER]: target.token,
					},
					body: JSON.stringify(payload ?? {}),
					signal: AbortSignal.timeout(timeoutMs),
				})
			}
			catch (error) {
				const timedOut = error?.name === 'TimeoutError' || /timed? ?out|timeout/i.test(String(error?.message ?? error))
				const failure = new Error(
					timedOut ? `Zotero 桥接请求超时（${op}）` : `无法连接 Zotero（127.0.0.1:${target.port}）。请确认 Zotero 正在运行。原始错误：${error?.message ?? error}`,
				)
				failure.code = timedOut ? 'zotero/timeout' : 'zotero/unreachable'
				failure.retryable = !embedded
				throw failure
			}
		}

		let target
		try {
			target = await resolveTarget()
		}
		catch (error) {
			// No connection at all — the snapshot's diagnosis is the message.
			error.retryable = false
			throw error
		}

		let response
		try {
			response = await attempt(target)
		}
		catch (error) {
			if (!error.retryable) throw error
			// Standalone: the world changed under us — re-discover and retry once.
			const snap = await snapshot({ force: true })
			if (!snap.connected) {
				error.message = snap.detail
				error.code = snap.state === 'no-bridge' ? 'zotero/no-bridge' : 'zotero/unreachable'
				throw error
			}
			response = await attempt(known)
		}

		if (response.status === 403) {
			const failure = new Error(embedded
				? 'Zotero 桥接令牌校验失败（403）。Zotero 侧的桥接令牌与本引擎持有的不一致——重启 Zotero 与本 dsh 实例可重新对齐。'
				: 'Zotero 桥接令牌校验失败（403）。该 Zotero profile 重写过令牌——正在重新发现…')
			failure.code = 'zotero/bad-token'
			failure.retryable = !embedded
			if (failure.retryable) {
				const snap = await snapshot({ force: true })
				if (snap.connected) {
					response = await attempt(known)
				}
				else {
					failure.message = snap.detail
					throw failure
				}
			}
			else throw failure
		}

		let body
		try {
			body = await response.json()
		}
		catch {
			const failure = new Error(`Zotero 桥接返回非 JSON（HTTP ${response.status}）`)
			failure.code = 'zotero/bad-response'
			failure.status = response.status
			throw failure
		}
		if (body?.ok !== true) {
			const failure = new Error(String(body?.error?.message ?? `桥接调用 ${op} 失败（HTTP ${response.status}）`))
			failure.code = String(body?.error?.code ?? 'zotero/error')
			failure.status = response.status
			throw failure
		}
		return body
	}

	return {
		embedded,
		snapshot,
		request,
		/** Test hook: forget everything learned so far. */
		reset() {
			cache = { at: 0, snapshot: null }
			known = null
		},
	}
}
