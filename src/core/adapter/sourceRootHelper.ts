import * as fs from 'fs';
import * as path from 'path';
import { SourceExclusionMode } from './sourceImportResolver';

export { SourceExclusionMode };

export interface ResolvedSourceRoot {
	rawPath: string;
	classpathPath: string;
	resolvedDir: string;
	nestedExcludes: string[];
}

export interface SourceFilterAttributes {
	including?: string;
	excluding?: string;
	count: number;
	patterns: string[];
}

export function normalizePathKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function toPosixPath(filePath: string): string {
	return filePath
		.replace(/\\/g, '/')
		.replace(/^([a-z]):\//, (_match, drive: string) => `${drive.toUpperCase()}:/`);
}

export function isExistingDirectory(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isDirectory();
	} catch {
		return false;
	}
}

/** Normalizes JDeveloper `.jpr` source root paths to deduplicated POSIX format (`/`). */
export function normalizeJprSourcePaths(rawPaths: readonly string[]): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawPaths) {
		const trimmed = raw.trim();
		if (!trimmed) { continue; }
		let normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
		while (normalized.startsWith('./')) { normalized = normalized.slice(2); }
		normalized = normalized.replace(/\/+$/, '');
		const formatted = normalized === '' || normalized === '.' ? '.' : `${normalized}/`;
		const key = process.platform === 'win32' ? formatted.toLowerCase() : formatted;
		if (!seen.has(key)) {
			seen.add(key);
			result.push(formatted);
		}
	}
	return result;
}

function hasJavaFilesRecursive(dirPath: string): boolean {
	try {
		for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.toLowerCase().endsWith('.java')) { return true; }
			if (entry.isDirectory() && hasJavaFilesRecursive(path.join(dirPath, entry.name))) { return true; }
		}
	} catch {
		return false;
	}
	return false;
}

function stripLeadingDotsAndSlashes(value: string): string {
	return toPosixPath(value.trim()).replace(/^(?:\.\/|\/)+/, '');
}

function isWildcardAllPattern(pattern: string): boolean {
	return pattern === '**' || pattern === '**/*' || pattern === '**/' || pattern === '*';
}

function normalizePatternTarget(
	pattern: string,
	projectRootDir: string,
	sourcePath: string,
	checkFileSystem: boolean
): string {
	if (pattern.endsWith('/') || pattern.endsWith('/**') || /[*?]/.test(pattern)) {
		return pattern;
	}
	if (checkFileSystem) {
		const fullTarget = path.resolve(projectRootDir, sourcePath, pattern);
		if (fs.existsSync(fullTarget)) {
			return isExistingDirectory(fullTarget) ? `${pattern}/` : pattern;
		}
	}
	return path.posix.extname(pattern) === '' ? `${pattern}/` : pattern;
}

/** Resolves, normalizes, deduplicates, and computes parent-child nesting exclusions for source roots. */
export function resolveProjectSourceRoots(
	projectRootDir: string,
	rawSourcePaths: readonly string[],
	checkFileSystem: boolean
): { roots: ResolvedSourceRoot[]; skippedEntries: string[] } {
	const skippedEntries: string[] = [];
	const candidates =
		rawSourcePaths.length > 0
			? rawSourcePaths
			: checkFileSystem && isExistingDirectory(path.join(projectRootDir, 'src'))
				? ['src/']
				: [];

	const roots: ResolvedSourceRoot[] = [];
	const seenKeys = new Set<string>();
	for (const rawPath of candidates) {
		const trimmed = rawPath.trim();
		if (!trimmed) { continue; }
		const posixRaw = trimmed.replace(/\\/g, '/');
		const resolvedDir = path.resolve(projectRootDir, posixRaw);
		const rel = toPosixPath(path.relative(projectRootDir, resolvedDir));

		if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
			skippedEntries.push(`Skipped external source path (outside project root): ${rawPath}`);
			continue;
		}
		if (checkFileSystem && !isExistingDirectory(resolvedDir)) {
			skippedEntries.push(`Skipped non-existent source path: ${rawPath}`);
			continue;
		}

		const classpathPath = rel === '.' || rel === '' ? '' : rel.replace(/^\/+|\/+$/g, '');
		const dedupKey = process.platform === 'win32' ? classpathPath.toLowerCase() : classpathPath;
		if (seenKeys.has(dedupKey)) { continue; }
		seenKeys.add(dedupKey);
		roots.push({ rawPath: posixRaw, classpathPath, resolvedDir, nestedExcludes: [] });
	}

	const toKey = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
	for (const parent of roots) {
		const parentKey = toKey(parent.classpathPath);
		for (const child of roots) {
			if (parent === child) { continue; }
			const childKey = toKey(child.classpathPath);
			if (parent.classpathPath === '' && child.classpathPath !== '') {
				for (const item of [`${child.classpathPath}/`, '.jdev-vscode/', '.settings/', 'classes/']) {
					if (!parent.nestedExcludes.includes(item)) { parent.nestedExcludes.push(item); }
				}
			} else if (parent.classpathPath !== '' && childKey.startsWith(`${parentKey}/`)) {
				const relChild = `${child.classpathPath.slice(parent.classpathPath.length + 1)}/`;
				if (!parent.nestedExcludes.includes(relChild)) { parent.nestedExcludes.push(relChild); }
			}
		}
	}
	return { roots, skippedEntries };
}

/** Finds non-excluded dot-named directories containing `.java` files (rejected by Eclipse JDT). */
export function findInvalidPackageDirectories(
	projectRootDir: string,
	sourcePath: string,
	excludedPatterns: readonly string[] = []
): string[] {
	const sourceRootDir = path.resolve(projectRootDir, sourcePath);
	if (!isExistingDirectory(sourceRootDir)) { return []; }

	const excludedDirPrefixes: string[] = [];
	for (const pattern of excludedPatterns) {
		let normalized = stripLeadingDotsAndSlashes(pattern);
		if (normalized.endsWith('/**')) { normalized = `${normalized.slice(0, -3)}/`; }
		if (normalized.endsWith('/')) {
			excludedDirPrefixes.push(process.platform === 'win32' ? normalized.toLowerCase() : normalized);
		}
	}

	const isExcludedDir = (relDir: string): boolean => {
		const withSlash = `${relDir}/`;
		const key = process.platform === 'win32' ? withSlash.toLowerCase() : withSlash;
		return excludedDirPrefixes.some((prefix) => key === prefix || key.startsWith(prefix));
	};

	const cleanSrc = toPosixPath(sourcePath).replace(/\/+$/, '');
	const results = new Set<string>();
	const walk = (currentDir: string, relFromSource: string): void => {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }

		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'META-INF' || entry.name === 'WEB-INF') {
				continue;
			}
			const childRel = relFromSource ? `${relFromSource}/${entry.name}` : entry.name;
			if (isExcludedDir(childRel)) { continue; }
			const childFullPath = path.join(currentDir, entry.name);
			if (entry.name.includes('.')) {
				if (hasJavaFilesRecursive(childFullPath)) {
					results.add(cleanSrc ? `${cleanSrc}/${childRel}` : childRel);
				}
				continue;
			}
			walk(childFullPath, childRel);
		}
	};

	walk(sourceRootDir, '');
	return Array.from(results).sort();
}

export function buildExclusionAttribute(
	sourcePatternFilters: readonly string[],
	projectRootDir: string,
	sourcePath: string,
	checkFileSystem: boolean,
	extraExcludes: readonly string[] = []
): SourceFilterAttributes {
	const patterns: string[] = [];
	const seen = new Set<string>();
	const includePatterns: string[] = [];
	const seenIncludes = new Set<string>();

	const hasWildcardAllExclude = sourcePatternFilters.some(
		(raw) => raw.startsWith('-') && isWildcardAllPattern(stripLeadingDotsAndSlashes(raw.slice(1)))
	);

	for (const rawFilter of sourcePatternFilters) {
		if (rawFilter.startsWith('+')) {
			if (!hasWildcardAllExclude) { continue; }
			const body = stripLeadingDotsAndSlashes(rawFilter.slice(1));
			if (!body || isWildcardAllPattern(body)) { continue; }
			const normalizedInc = normalizePatternTarget(body, projectRootDir, sourcePath, checkFileSystem);
			if (!seenIncludes.has(normalizedInc)) {
				seenIncludes.add(normalizedInc);
				includePatterns.push(normalizedInc);
			}
			continue;
		}
		if (!rawFilter.startsWith('-')) { continue; }
		const body = stripLeadingDotsAndSlashes(rawFilter.slice(1));
		if (!body || isWildcardAllPattern(body)) { continue; }
		const normalized = normalizePatternTarget(body, projectRootDir, sourcePath, checkFileSystem);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			patterns.push(normalized);
		}
	}

	for (const rawExtra of extraExcludes) {
		const normalizedExtra = stripLeadingDotsAndSlashes(rawExtra);
		if (normalizedExtra && !seen.has(normalizedExtra)) {
			seen.add(normalizedExtra);
			patterns.push(normalizedExtra);
		}
	}

	return {
		...(includePatterns.length > 0 ? { including: includePatterns.join('|') } : {}),
		...(patterns.length > 0 ? { excluding: patterns.join('|') } : {}),
		count: patterns.length,
		patterns,
	};
}
