import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH_BYTES = 65557; // 22-byte EOCD + max 65535-byte comment

interface CentralDirEntry {
	name: string;
	compressionMethod: number;
	compressedSize: number;
	localHeaderOffset: number;
}

export interface JarManifestInfo {
	manifestText?: string;
	hasClassFiles: boolean;
}

function findEocdOffset(tail: Buffer): number {
	for (let i = tail.length - 22; i >= 0; i--) {
		if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
			const commentLen = tail.readUInt16LE(i + 20);
			if (i + 22 + commentLen === tail.length) {
				return i;
			}
		}
	}
	return -1;
}

function readCentralDirectory(fd: number, fileSize: number): CentralDirEntry[] {
	if (fileSize < 22) {
		return [];
	}

	const tailSize = Math.min(fileSize, MAX_EOCD_SEARCH_BYTES);
	const tailStart = fileSize - tailSize;
	const tail = Buffer.allocUnsafe(tailSize);
	fs.readSync(fd, tail, 0, tailSize, tailStart);

	const eocdOffset = findEocdOffset(tail);
	if (eocdOffset < 0) {
		return [];
	}

	const diskNumber = tail.readUInt16LE(eocdOffset + 4);
	const cdDisk = tail.readUInt16LE(eocdOffset + 6);
	const cdSize = tail.readUInt32LE(eocdOffset + 12);
	const cdOffset = tail.readUInt32LE(eocdOffset + 16);

	if (
		diskNumber !== 0 ||
		cdDisk !== 0 ||
		cdSize === 0xffffffff ||
		cdOffset === 0xffffffff ||
		cdOffset + cdSize > fileSize
	) {
		return [];
	}

	const cdBuf = Buffer.allocUnsafe(cdSize);
	fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

	const entries: CentralDirEntry[] = [];
	let pos = 0;
	while (pos + 46 <= cdBuf.length) {
		if (cdBuf.readUInt32LE(pos) !== CENTRAL_DIR_SIGNATURE) {
			break;
		}
		const compressionMethod = cdBuf.readUInt16LE(pos + 10);
		const compressedSize = cdBuf.readUInt32LE(pos + 20);
		const nameLen = cdBuf.readUInt16LE(pos + 28);
		const extraLen = cdBuf.readUInt16LE(pos + 30);
		const commentLen = cdBuf.readUInt16LE(pos + 32);
		const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

		const nameEnd = pos + 46 + nameLen;
		if (nameEnd > cdBuf.length) {
			break;
		}

		entries.push({
			name: cdBuf.toString('utf8', pos + 46, nameEnd),
			compressionMethod,
			compressedSize,
			localHeaderOffset,
		});

		pos = nameEnd + extraLen + commentLen;
	}

	return entries;
}

function extractEntryText(fd: number, fileSize: number, entry: CentralDirEntry): string | undefined {
	if (entry.localHeaderOffset + 30 > fileSize) {
		return undefined;
	}

	const lfh = Buffer.allocUnsafe(30);
	fs.readSync(fd, lfh, 0, 30, entry.localHeaderOffset);
	if (lfh.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
		return undefined;
	}

	const lhNameLen = lfh.readUInt16LE(26);
	const lhExtraLen = lfh.readUInt16LE(28);
	const dataOffset = entry.localHeaderOffset + 30 + lhNameLen + lhExtraLen;
	if (dataOffset + entry.compressedSize > fileSize) {
		return undefined;
	}

	const rawBuf = Buffer.allocUnsafe(entry.compressedSize);
	if (entry.compressedSize > 0) {
		fs.readSync(fd, rawBuf, 0, entry.compressedSize, dataOffset);
	}

	if (entry.compressionMethod === 0) {
		return rawBuf.toString('utf8');
	}
	if (entry.compressionMethod === 8) {
		return zlib.inflateRawSync(rawBuf).toString('utf8');
	}
	return undefined;
}

export function readJarEntry(jarPath: string, entryName: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(jarPath, 'r');
		const fileSize = fs.fstatSync(fd).size;
		const entries = readCentralDirectory(fd, fileSize);
		const targetLower = entryName.toLowerCase();
		const match =
			entries.find((e) => e.name === entryName) ??
			entries.find((e) => e.name.toLowerCase() === targetLower);
		if (!match) {
			return undefined;
		}
		return extractEntryText(fd, fileSize, match);
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
}

export function readJarManifestInfo(jarPath: string): JarManifestInfo {
	let fd: number | undefined;
	try {
		fd = fs.openSync(jarPath, 'r');
		const fileSize = fs.fstatSync(fd).size;
		const entries = readCentralDirectory(fd, fileSize);
		let hasClassFiles = false;
		let manifestEntry: CentralDirEntry | undefined;

		for (const entry of entries) {
			if (!hasClassFiles && entry.name.endsWith('.class')) {
				hasClassFiles = true;
			}
			if (!manifestEntry && entry.name.toUpperCase() === 'META-INF/MANIFEST.MF') {
				manifestEntry = entry;
			}
			if (hasClassFiles && manifestEntry) {
				break;
			}
		}

		const manifestText = manifestEntry
			? extractEntryText(fd, fileSize, manifestEntry)
			: undefined;

		return manifestText !== undefined
			? { manifestText, hasClassFiles }
			: { hasClassFiles };
	} catch {
		return { hasClassFiles: false };
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
}

function decodeManifestToken(token: string): string {
	try {
		return decodeURIComponent(token);
	} catch {
		return token;
	}
}

function resolveManifestTarget(jarDir: string, decodedToken: string): string {
	if (/^file:\/\/\/[A-Za-z]:/i.test(decodedToken)) {
		return path.resolve(decodedToken.slice('file:///'.length));
	}
	if (/^file:\/\//i.test(decodedToken)) {
		return path.resolve(decodedToken.slice('file://'.length));
	}
	if (/^file:/i.test(decodedToken)) {
		return path.resolve(jarDir, decodedToken.slice('file:'.length));
	}
	return path.resolve(jarDir, decodedToken);
}

export function parseManifestClassPath(manifestText: string, jarFilePath: string): string[] {
	const unfolded = manifestText.replace(/\r?\n /g, '');
	const lines = unfolded.split(/\r?\n/);
	const jarDir = path.dirname(path.resolve(jarFilePath));
	const resolvedPaths: string[] = [];

	for (const line of lines) {
		if (line.trim() === '') {
			break;
		}
		const match = /^Class-Path\s*:\s*(.*)$/i.exec(line);
		if (!match) {
			continue;
		}
		const tokens = match[1].trim().split(/\s+/).filter((t) => t.length > 0);
		for (const token of tokens) {
			const decoded = decodeManifestToken(token);
			if (decoded.length > 0) {
				resolvedPaths.push(resolveManifestTarget(jarDir, decoded));
			}
		}
	}

	return resolvedPaths;
}

export function jarContainsAnyPackage(
	jarPath: string,
	packagePrefixes: ReadonlySet<string>
): boolean {
	if (packagePrefixes.size === 0) {
		return false;
	}

	let fd: number | undefined;
	try {
		fd = fs.openSync(jarPath, 'r');
		const fileSize = fs.fstatSync(fd).size;
		const entries = readCentralDirectory(fd, fileSize);
		for (const entry of entries) {
			if (!entry.name.endsWith('.class')) {
				continue;
			}
			const lastSlash = entry.name.lastIndexOf('/');
			if (lastSlash > 0) {
				const pkgPrefix = entry.name.slice(0, lastSlash + 1);
				if (packagePrefixes.has(pkgPrefix)) {
					return true;
				}
			}
		}
		return false;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
}
