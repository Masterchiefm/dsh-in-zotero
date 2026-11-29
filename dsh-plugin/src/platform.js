// Cross-platform path discovery shared by the Zotero connection resolver and
// the standalone installer — the WSL boundary logic must stay in lockstep, so
// it lives here and both sides import it. Zero dependencies (Node builtins
// only), like the rest of the payload.
//
// WSL story: when this payload runs inside WSL, the user's real Zotero may be
// the *Windows* install. Mirrored networking makes 127.0.0.1 reach it across
// the boundary, and the profile files we need (profiles.ini, bridge-token,
// prefs.js) are readable through the /mnt/c drive mount — so the Windows
// profiles are worth probing on a filesystem level too.

import fs from 'node:fs'
import path from 'node:path'

/** True when running inside WSL (WSL1 or WSL2 — /proc/version mentions
 * Microsoft on both; native Linux never does). */
export function isWsl({ platform = process.platform, procVersion } = {}) {
	if (platform !== 'linux') return false
	try {
		return /microsoft/i.test(procVersion ?? fs.readFileSync('/proc/version', 'utf8'))
	}
	catch { return false }
}

/** Windows "Zotero home" dirs (the profiles.ini level) reachable through a WSL
 * drive mount. Enumerates <mount>/Users, skipping the builtin accounts;
 * `users` overrides the listing (tests). Existence filtering is the caller's
 * job — both call sites already probe before use. */
export function wslZoteroHomes({ mount = '/mnt/c', users } = {}) {
	const base = path.join(mount, 'Users')
	const names = users ?? (() => {
		try {
			return fs.readdirSync(base, { withFileTypes: true })
				.filter(entry => entry.isDirectory())
				.map(entry => entry.name)
				.filter(name => !/^(public|default( user)?|all users)$/i.test(name))
		}
		catch { return [] }
	})()
	return names.map(name => path.join(base, name, 'AppData', 'Roaming', 'Zotero', 'Zotero'))
}
