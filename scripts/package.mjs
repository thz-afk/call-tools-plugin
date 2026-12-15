// Packages plugins/call-tools into releases/Call-Tools-Plugin-<version>.zip
// (manifest.json + index.js + plugin.jar) and refreshes index.json with the
// new entry's sha256/size. Zip entries use STORE with a fixed timestamp so
// rebuilds from identical inputs produce identical bytes.
//
// Usage: node scripts/package.mjs [--check]

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = join(root, 'plugins/call-tools')
const checkOnly = process.argv.includes('--check')

const CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		table[n] = c >>> 0
	}
	return table
})()

function crc32(data) {
	let crc = 0xffffffff
	for (let i = 0; i < data.length; i++) {
		crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
	}
	return (crc ^ 0xffffffff) >>> 0
}

/** Minimal deterministic ZIP writer (STORE, no compression). */
function buildZip(entries) {
	const parts = []
	const central = []
	let offset = 0
	const dosTime = 0
	const dosDate = (1 << 5) | 1 // 1980-01-01; fixed for reproducibility
	for (const { name, data } of entries) {
		const nameBytes = Buffer.from(name, 'utf8')
		const crc = crc32(data)
		const local = Buffer.alloc(30)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(20, 4)
		local.writeUInt16LE(0x800, 6) // UTF-8 filename flag
		local.writeUInt16LE(0, 8) // STORE
		local.writeUInt16LE(dosTime, 10)
		local.writeUInt16LE(dosDate, 12)
		local.writeUInt32LE(crc, 14)
		local.writeUInt32LE(data.length, 18)
		local.writeUInt32LE(data.length, 22)
		local.writeUInt16LE(nameBytes.length, 26)
		local.writeUInt16LE(0, 28)
		parts.push(local, nameBytes, data)

		const header = Buffer.alloc(46)
		header.writeUInt32LE(0x02014b50, 0)
		header.writeUInt16LE(20, 4)
		header.writeUInt16LE(20, 6)
		header.writeUInt16LE(0x800, 8)
		header.writeUInt16LE(0, 10)
		header.writeUInt16LE(dosTime, 12)
		header.writeUInt16LE(dosDate, 14)
		header.writeUInt32LE(crc, 16)
		header.writeUInt32LE(data.length, 20)
		header.writeUInt32LE(data.length, 24)
		header.writeUInt16LE(nameBytes.length, 28)
		header.writeUInt32LE(offset, 42)
		central.push(header, nameBytes)
		offset += local.length + nameBytes.length + data.length
	}
	const centralSize = central.reduce((sum, b) => sum + b.length, 0)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries.length, 8)
	end.writeUInt16LE(entries.length, 10)
	end.writeUInt32LE(centralSize, 12)
	end.writeUInt32LE(offset, 16)
	return Buffer.concat([...parts, ...central, end])
}

const manifest = JSON.parse(
	readFileSync(join(pluginDir, 'manifest.json'), 'utf8'),
)
const jsPath = join(pluginDir, 'build/js/index.js')
const jarPath = join(pluginDir, 'build/native/plugin.jar')
for (const required of [jsPath, jarPath]) {
	if (!existsSync(required)) {
		console.error(`missing build artifact: ${required}`)
		console.error('run: npm run build:js && pwsh scripts/build-native.ps1')
		process.exit(1)
	}
}

const zipBuffer = buildZip([
	{
		name: 'manifest.json',
		data: readFileSync(join(pluginDir, 'manifest.json')),
	},
	{ name: manifest.dist.script, data: readFileSync(jsPath) },
	{ name: manifest.dist.android.path, data: readFileSync(jarPath) },
])

const version = manifest.version
const zipName = `Call-Tools-Plugin-${version}.zip`
const zipPath = join(root, 'releases', zipName)
const sha256 = createHash('sha256').update(zipBuffer).digest('hex')
const size = zipBuffer.length

if (checkOnly) {
	const existing = existsSync(zipPath) ? readFileSync(zipPath) : null
	const existingHash = existing
		? createHash('sha256').update(existing).digest('hex')
		: null
	console.log(`${zipName}: rebuilt sha256=${sha256} size=${size}`)
	console.log(
		`on disk: sha256=${existingHash} size=${existing?.length ?? 'missing'}`,
	)
	process.exit(existingHash === sha256 ? 0 : 1)
}

writeFileSync(zipPath, zipBuffer)

const indexPath = join(root, 'index.json')
const index = JSON.parse(readFileSync(indexPath, 'utf8'))
const plugin = index.plugins[manifest.id]
if (!plugin) {
	console.error(`index.json has no plugin entry for ${manifest.id}`)
	process.exit(1)
}
plugin.name = manifest.name
plugin.description = manifest.description
plugin.author = manifest.author
plugin.channels.latest = version
plugin.versions[version] = {
	url: `https://raw.githubusercontent.com/thz-afk/Modera-oMobileDiscord/main/releases/${zipName}`,
	sha256,
	size,
	dependencies: manifest.dependencies,
}
writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
console.log(`packaged ${zipName} (${size} bytes, sha256 ${sha256})`)
console.log('index.json updated')
