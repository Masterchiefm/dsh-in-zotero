// Calls into Zotero's local HTTP server (the dsh-in-zotero bridge endpoints).
// Embedded mode: Zotero passes DSH_ZOTERO_PORT and DSH_ZOTERO_TOKEN to this
// process. Standalone mode (this payload installed in the user's own dsh): the
// connection module discovers the running Zotero itself (token file + port
// probe) and re-discovers on failure. Every request carries the shared token
// header; writes execute inside Zotero via its own APIs (saveTx etc.) — this
// plugin never opens zotero.sqlite.

import { createConnection } from './connection.js'

export class ZoteroBridgeError extends Error {
  constructor(message, code = 'zotero/bridge-error', status = 0) {
    super(message)
    this.code = code
    this.status = status
  }
}

// One connection per process; created lazily so tests can seed
// process.env.DSH_ZOTERO_* before the first call (exactly how the sidecar
// integration test drives the tools in-process).
let connection = null
export function getConnection() {
  if (!connection) connection = createConnection({ logger: console })
  return connection
}

/** Replace the connection (tests). */
export function setConnection(next) {
  connection = next
}

/**
 * Invoke one bridge op.
 * @param {string} op - endpoint name under /dsh-bridge/
 * @param {object} [payload]
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<object>} the endpoint's JSON payload (already {ok:true,...})
 */
export async function call(op, payload = {}, { timeoutMs = 60_000 } = {}) {
  try {
    return await getConnection().request(op, payload, { timeoutMs })
  }
  catch (error) {
    if (error instanceof ZoteroBridgeError) throw error
    throw Object.assign(
      new ZoteroBridgeError(String(error?.message ?? error), String(error?.code ?? 'zotero/bridge-error'), error?.status ?? 0),
      { code: error?.code, status: error?.status },
    )
  }
}
