// Minimal dependency-free ZIP reader/writer for .docx packages.
//
// Reader walks local file headers (PK\x03\x04) instead of the central
// directory: docx files from Word/WPS are well-formed standard zips, but
// skipping the central directory keeps the parser ~30 lines and immune to
// the quirks of tools that prepend data (omni.ja-style) — anything with a
// valid local header sequence reads fine.
//
// Writer emits deflate-compressed entries with forward-slash names and the
// UTF-8 flag (same constraints as scripts/build-xpi.mjs's writer: WPS and
// Word both reject backslash entry names).
//
// Node ≥24.9, no dependencies (zlib only).

import zlib from 'node:zlib'

const SIG_LOCAL = 0x04034b50

/** CRC-32 (IEEE 802.3), bitwise — small table-free form is plenty here. */
const CRC_TABLE = (() => {
	const table = new Int32Array(256)
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		table[n] = c
	}
	return table
})()

function crc32(buffer) {
	let c = 0 ^ -1
	for (let i = 0; i < buffer.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buffer[i]) & 0xff]
	return (c ^ -1) >>> 0
}

function dosDateTime(date) {
	const d = date ?? new Date()
	const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f)
	const day = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f)
	return { time, day }
}

/**
 * Read a zip file into a map of entry name → Buffer.
 * @param {Buffer} buffer
 * @returns {Map<string, Buffer>}
 */
export function readZip(buffer) {
	const entries = new Map()
	let offset = 0
	while (offset + 30 <= buffer.length) {
		if (buffer.readUInt32LE(offset) !== SIG_LOCAL) { offset += 1; continue }
		const method = buffer.readUInt16LE(offset + 8)
		const compressedSize = buffer.readUInt32LE(offset + 18)
		const nameLength = buffer.readUInt16LE(offset + 26)
		const extraLength = buffer.readUInt16LE(offset + 28)
		const name = buffer.slice(offset + 30, offset + 30 + nameLength).toString('utf8')
		const dataStart = offset + 30 + nameLength + extraLength
		if (compressedSize > 0 && dataStart + compressedSize <= buffer.length) {
			const raw = buffer.slice(dataStart, dataStart + compressedSize)
			let data
			if (method === 0) data = raw
			else if (method === 8) data = zlib.inflateRawSync(raw)
			else throw new Error(`不支持的 zip 压缩方法 ${method}（条目 ${name}）`)
			// Directories (trailing slash, zero size) are skipped silently.
			if (!name.endsWith('/')) entries.set(name, Buffer.from(data))
			offset = dataStart + compressedSize
		}
		else {
			offset = dataStart
		}
	}
	if (entries.size === 0) throw new Error('不是有效的 zip/docx 文件（没有找到任何条目）')
	return entries
}

/**
 * Write a zip file from a map of entry name → Buffer|string.
 * @param {Map<string, Buffer|string>} entries
 * @param {Date} [date]
 * @returns {Buffer}
 */
export function writeZip(entries, date) {
	const { time, day } = dosDateTime(date)
	const chunks = []
	const central = []
	let offset = 0
	const names = [...entries.keys()].sort()
	for (const name of names) {
		const content = Buffer.isBuffer(entries.get(name)) ? entries.get(name) : Buffer.from(String(entries.get(name)), 'utf8')
		const nameBytes = Buffer.from(name, 'utf8')
		const crc = crc32(content)
		let method = 0
		let data = content
		if (content.length > 0) {
			const deflated = zlib.deflateRawSync(content, { level: 9 })
			if (deflated.length < content.length) { method = 8; data = deflated }
		}
		const local = Buffer.alloc(30)
		local.writeUInt32LE(SIG_LOCAL, 0)
		local.writeUInt16LE(20, 4) // version needed
		local.writeUInt16LE(0x0800, 6) // UTF-8 name flag
		local.writeUInt16LE(method, 8)
		local.writeUInt16LE(time, 10)
		local.writeUInt16LE(day, 12)
		local.writeUInt32LE(crc, 14)
		local.writeUInt32LE(data.length, 18)
		local.writeUInt32LE(content.length, 22)
		local.writeUInt16LE(nameBytes.length, 26)
		chunks.push(local, nameBytes, data)
		const dir = Buffer.alloc(46)
		dir.writeUInt32LE(0x02014b50, 0)
		dir.writeUInt16LE(20, 4)
		dir.writeUInt16LE(20, 6)
		dir.writeUInt16LE(0x0800, 8)
		dir.writeUInt16LE(method, 10)
		dir.writeUInt16LE(time, 12)
		dir.writeUInt16LE(day, 14)
		dir.writeUInt32LE(crc, 16)
		dir.writeUInt32LE(data.length, 20)
		dir.writeUInt32LE(content.length, 24)
		dir.writeUInt16LE(nameBytes.length, 28)
		dir.writeUInt32LE(offset, 42)
		central.push(dir, nameBytes)
		offset += 30 + nameBytes.length + data.length
	}
	const centralSize = central.reduce((sum, part) => sum + part.length, 0)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(names.length, 8)
	end.writeUInt16LE(names.length, 10)
	end.writeUInt32LE(centralSize, 12)
	end.writeUInt32LE(offset, 16)
	return Buffer.concat([...chunks, ...central, end])
}
