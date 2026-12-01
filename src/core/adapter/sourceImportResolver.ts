import * as fs from 'fs';
import * as path from 'path';

export type SourceExclusionMode = 'smart' | 'strict' | 'off';

export interface SmartExclusionInput {
	rootDir: string;
	explicitPatterns: readonly string[];
	nestedExcludes: readonly string[];
}

export interface SmartExternalSeedRoot {
	rootDir: string;
	excludedPatterns: readonly string[];
}

export interface SmartExclusionOutput {
	patterns: string[];
	unexcludedFiles: string[];
}

interface JavaFileEntry {
	rootIdx: number;
	absPath: string;
	relPosix: string;
	normRel: string;
	pkgPath: string;
	simpleName: string;
	excluded: boolean;
}

const IGNORED_DIRS = new Set(['META-INF', 'WEB-INF']);
const JAVA_COMMENT_OR_LITERAL_REGEX =
	/"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;

/** Single-pass Java comment stripper that preserves string literals and ignores `//**` as block comments. */
export function stripJavaComments(source: string): string {
	return source.replace(JAVA_COMMENT_OR_LITERAL_REGEX, (match) =>
		match.startsWith('"') || match.startsWith("'") ? match : ' '
	);
}

function toNormKey(value: string): string {
	return process.platform === 'win32' ? value.toLowerCase() : value;
}

function getDirPrefix(pattern: string): string | undefined {
	const clean = pattern.replace(/^\/+/, '');
	if (clean.endsWith('/**')) {
		return `${clean.slice(0, -3)}/`;
	}
	return clean.endsWith('/') ? clean : undefined;
}

function splitPatterns(patterns: readonly string[]): { exactNorms: string[]; prefixNorms: string[] } {
	const exactNorms: string[] = [];
	const prefixNorms: string[] = [];
	for (const pat of patterns) {
		const dirPrefix = getDirPrefix(pat);
		if (dirPrefix) {
			prefixNorms.push(toNormKey(dirPrefix));
		} else {
			exactNorms.push(toNormKey(pat.replace(/^\/+/, '')));
		}
	}
	return { exactNorms, prefixNorms };
}

function isFileExcluded(normRel: string, exactNorms: readonly string[], prefixNorms: readonly string[]): boolean {
	return exactNorms.includes(normRel) || prefixNorms.some((prefix) => normRel.startsWith(prefix));
}

function collectJavaFiles(rootIdx: number, rootDir: string, skipDirPrefixes: readonly string[]): JavaFileEntry[] {
	if (!fs.existsSync(rootDir)) {
		return [];
	}
	const normSkips = skipDirPrefixes.map((p) => toNormKey(getDirPrefix(p) ?? (p.endsWith('/') ? p : `${p}/`)));
	const results: JavaFileEntry[] = [];

	const walk = (dir: string, relPrefix: string): void => {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || entry.name.includes('.')) {
					continue;
				}
				const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
				if (normSkips.some((prefix) => toNormKey(`${childRel}/`).startsWith(prefix))) {
					continue;
				}
				walk(path.join(dir, entry.name), childRel);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.java')) {
				const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
				const lastSlash = relPosix.lastIndexOf('/');
				results.push({
					rootIdx,
					absPath: path.join(dir, entry.name),
					relPosix,
					normRel: toNormKey(relPosix),
					pkgPath: lastSlash > 0 ? relPosix.slice(0, lastSlash) : '',
					simpleName: path.posix.basename(relPosix, '.java'),
					excluded: false,
				});
			}
		}
	};

	walk(rootDir, '');
	return results;
}

/** Collects active imported package prefixes (`com/sun/jersey/api/client/`) for library resolution. */
export function collectImportedJavaPackages(roots: readonly SmartExternalSeedRoot[]): Set<string> {
	const packages = new Set<string>();
	const addPkg = (slashPkg: string): void => {
		if (slashPkg && !slashPkg.startsWith('java/')) {
			packages.add(slashPkg.endsWith('/') ? slashPkg : `${slashPkg}/`);
		}
	};

	for (const root of roots) {
		const { exactNorms, prefixNorms } = splitPatterns(root.excludedPatterns);
		for (const file of collectJavaFiles(-1, root.rootDir, prefixNorms)) {
			if (isFileExcluded(file.normRel, exactNorms, prefixNorms)) {
				continue;
			}
			let raw: string;
			try { raw = fs.readFileSync(file.absPath, 'utf8'); } catch { continue; }
			const stripped = stripJavaComments(raw);

			const importRegex = /^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/gm;
			let m: RegExpExecArray | null;
			while ((m = importRegex.exec(stripped)) !== null) {
				const target = m[1];
				if (target.endsWith('.*')) {
					const pkg = target.slice(0, -2).replace(/\./g, '/');
					addPkg(pkg);
					const slash = pkg.lastIndexOf('/');
					if (slash > 0) { addPkg(pkg.slice(0, slash)); }
				} else {
					const lastDot = target.lastIndexOf('.');
					if (lastDot > 0) { addPkg(target.slice(0, lastDot).replace(/\./g, '/')); }
				}
			}

			const inlineRegex = /\b([a-z_][\w]*(?:\.[a-z_][\w]*)*)\.([A-Z][\w$]*)\b/g;
			while ((m = inlineRegex.exec(stripped)) !== null) {
				addPkg(m[1].replace(/\./g, '/'));
			}
		}
	}
	return packages;
}

/**
 * Seeds from non-excluded `.java` files (and dependent module seeds) and transitively un-excludes
 * any excluded `.java` file reachable via `import`, wildcard `pkg.*`, same-package, or inline FQN references.
 */
export function resolveSmartSourceExclusions(
	roots: readonly SmartExclusionInput[],
	externalSeedRoots: readonly SmartExternalSeedRoot[] = []
): SmartExclusionOutput[] {
	const rootFiles = roots.map((r, idx) => collectJavaFiles(idx, r.rootDir, r.nestedExcludes));
	const excludedByFqn = new Map<string, JavaFileEntry[]>();
	const excludedByPkg = new Map<string, JavaFileEntry[]>();
	const queue: JavaFileEntry[] = [];
	const visited = new Set<string>();
	let hasExcludedFiles = false;

	const enqueue = (entry: JavaFileEntry): void => {
		const visitKey = `${entry.rootIdx}:${entry.absPath.toLowerCase()}`;
		if (!visited.has(visitKey)) {
			visited.add(visitKey);
			queue.push(entry);
		}
	};

	for (let idx = 0; idx < roots.length; idx++) {
		const { exactNorms, prefixNorms } = splitPatterns(roots[idx].explicitPatterns);
		for (const file of rootFiles[idx]) {
			if (isFileExcluded(file.normRel, exactNorms, prefixNorms)) {
				file.excluded = true;
				hasExcludedFiles = true;
				const fqnKey = toNormKey(file.pkgPath ? `${file.pkgPath}/${file.simpleName}` : file.simpleName);
				const pkgKey = toNormKey(file.pkgPath);
				(excludedByFqn.get(fqnKey) ?? excludedByFqn.set(fqnKey, []).get(fqnKey)!).push(file);
				(excludedByPkg.get(pkgKey) ?? excludedByPkg.set(pkgKey, []).get(pkgKey)!).push(file);
			} else {
				enqueue(file);
			}
		}
	}

	if (!hasExcludedFiles) {
		return roots.map((r) => ({ patterns: [...r.explicitPatterns], unexcludedFiles: [] }));
	}

	for (const ext of externalSeedRoots) {
		const { exactNorms, prefixNorms } = splitPatterns(ext.excludedPatterns);
		for (const file of collectJavaFiles(-1, ext.rootDir, prefixNorms)) {
			if (!isFileExcluded(file.normRel, exactNorms, prefixNorms)) {
				enqueue(file);
			}
		}
	}

	const unexcludedByRoot: string[][] = roots.map(() => []);
	const unexcludeEntry = (entry: JavaFileEntry): void => {
		if (!entry.excluded) { return; }
		entry.excluded = false;
		unexcludedByRoot[entry.rootIdx].push(entry.relPosix);
		enqueue(entry);
	};

	const tryUnexcludeFqnPath = (slashFqn: string): void => {
		let candidate = slashFqn;
		while (candidate.length > 0) {
			for (const entry of excludedByFqn.get(toNormKey(candidate)) ?? []) {
				unexcludeEntry(entry);
			}
			const lastSlash = candidate.lastIndexOf('/');
			if (lastSlash <= 0) { break; }
			candidate = candidate.slice(0, lastSlash);
		}
	};

	for (let head = 0; head < queue.length; head++) {
		const current = queue[head];
		let source: string;
		try { source = fs.readFileSync(current.absPath, 'utf8'); } catch { continue; }
		const stripped = stripJavaComments(source);
		const pkgMatch = /^\s*package\s+([\w.]+)\s*;/m.exec(stripped);
		const candidatePkgs = new Set<string>([pkgMatch ? pkgMatch[1].replace(/\./g, '/') : current.pkgPath]);

		const importRegex = /^\s*import\s+(static\s+)?([\w.*]+)\s*;/gm;
		let match: RegExpExecArray | null;
		while ((match = importRegex.exec(stripped)) !== null) {
			const target = match[2];
			if (target.endsWith('.*')) {
				const pkgOrType = target.slice(0, -2).replace(/\./g, '/');
				if (match[1]) { tryUnexcludeFqnPath(pkgOrType); } else { candidatePkgs.add(pkgOrType); }
			} else {
				tryUnexcludeFqnPath(target.replace(/\./g, '/'));
			}
		}

		const identMatches = stripped.match(/\b[A-Za-z_$][\w$]*\b/g);
		const identifiers = identMatches ? new Set(identMatches) : new Set<string>();
		for (const pkgPath of candidatePkgs) {
			for (const entry of excludedByPkg.get(toNormKey(pkgPath)) ?? []) {
				if (entry.excluded && identifiers.has(entry.simpleName)) { unexcludeEntry(entry); }
			}
		}

		const inlineFqnRegex = /\b([a-z_][\w]*(?:\.[a-z_][\w]*)*)\.([A-Z][\w$]*)\b/g;
		while ((match = inlineFqnRegex.exec(stripped)) !== null) {
			tryUnexcludeFqnPath(`${match[1].replace(/\./g, '/')}/${match[2]}`);
		}
	}

	return roots.map((root, idx) => {
		if (unexcludedByRoot[idx].length === 0) {
			return { patterns: [...root.explicitPatterns], unexcludedFiles: [] };
		}
		const unexcludedSet = new Set(unexcludedByRoot[idx].map(toNormKey));
		const nextPatterns: string[] = [];
		const seen = new Set<string>();
		const pushPattern = (pat: string): void => {
			const key = toNormKey(pat);
			if (!seen.has(key)) { seen.add(key); nextPatterns.push(pat); }
		};

		for (const pat of root.explicitPatterns) {
			const dirPrefix = getDirPrefix(pat);
			if (!dirPrefix) {
				if (!unexcludedSet.has(toNormKey(pat.replace(/^\/+/, '')))) { pushPattern(pat); }
				continue;
			}
			const normPrefix = toNormKey(dirPrefix);
			if (!unexcludedByRoot[idx].some((rel) => toNormKey(rel).startsWith(normPrefix))) {
				pushPattern(pat);
				continue;
			}
			for (const file of rootFiles[idx]) {
				if (file.excluded && file.normRel.startsWith(normPrefix)) { pushPattern(file.relPosix); }
			}
		}
		return { patterns: nextPatterns, unexcludedFiles: unexcludedByRoot[idx] };
	});
}
