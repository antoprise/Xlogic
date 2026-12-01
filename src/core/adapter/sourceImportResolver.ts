import * as fs from 'fs';
import * as path from 'path';

export type SourceExclusionMode = 'smart' | 'strict' | 'off';

export interface SmartExclusionInput {
	rootDir: string;
	explicitPatterns: readonly string[];
	nestedExcludes: readonly string[];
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

function matchesAnyPattern(relPosix: string, normPatterns: readonly string[], normPrefixes: readonly string[]): boolean {
	const key = toNormKey(relPosix);
	return normPatterns.includes(key) || normPrefixes.some((prefix) => key.startsWith(prefix));
}

function collectJavaFiles(
	rootIdx: number,
	rootDir: string,
	nestedExcludes: readonly string[]
): JavaFileEntry[] {
	if (!fs.existsSync(rootDir)) {
		return [];
	}
	const nestedPrefixes = nestedExcludes
		.map((p) => getDirPrefix(p) ?? (p.endsWith('/') ? p : `${p}/`))
		.map((p) => toNormKey(p));
	const results: JavaFileEntry[] = [];

	const walk = (dir: string, relPrefix: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || entry.name.includes('.')) {
					continue;
				}
				const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
				if (nestedPrefixes.some((prefix) => toNormKey(`${childRel}/`).startsWith(prefix))) {
					continue;
				}
				walk(path.join(dir, entry.name), childRel);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.java')) {
				const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
				const lastSlash = relPosix.lastIndexOf('/');
				const pkgPath = lastSlash > 0 ? relPosix.slice(0, lastSlash) : '';
				const simpleName = path.posix.basename(relPosix, '.java');
				results.push({
					rootIdx,
					absPath: path.join(dir, entry.name),
					relPosix,
					normRel: toNormKey(relPosix),
					pkgPath,
					simpleName,
					excluded: false,
				});
			}
		}
	};

	walk(rootDir, '');
	return results;
}

/**
 * Seeds from non-excluded `.java` files and transitively un-excludes any excluded `.java`
 * file reachable via `import`, wildcard `pkg.*`, same-package, or inline FQN references.
 */
export function resolveSmartSourceExclusions(
	roots: readonly SmartExclusionInput[]
): SmartExclusionOutput[] {
	const rootFiles = roots.map((r, idx) => collectJavaFiles(idx, r.rootDir, r.nestedExcludes));
	const excludedByFqn = new Map<string, JavaFileEntry[]>();
	const excludedByPkg = new Map<string, JavaFileEntry[]>();
	const queue: JavaFileEntry[] = [];
	const visited = new Set<string>();
	let hasExcludedFiles = false;

	const enqueue = (entry: JavaFileEntry): void => {
		const visitKey = `${entry.rootIdx}:${entry.normRel}`;
		if (!visited.has(visitKey)) {
			visited.add(visitKey);
			queue.push(entry);
		}
	};

	for (let idx = 0; idx < roots.length; idx++) {
		const exactNorms: string[] = [];
		const prefixNorms: string[] = [];
		for (const pat of roots[idx].explicitPatterns) {
			const dirPrefix = getDirPrefix(pat);
			if (dirPrefix) {
				prefixNorms.push(toNormKey(dirPrefix));
			} else {
				exactNorms.push(toNormKey(pat.replace(/^\/+/, '')));
			}
		}
		for (const file of rootFiles[idx]) {
			if (matchesAnyPattern(file.relPosix, exactNorms, prefixNorms)) {
				file.excluded = true;
				hasExcludedFiles = true;
				const fqnKey = toNormKey(file.pkgPath ? `${file.pkgPath}/${file.simpleName}` : file.simpleName);
				const pkgKey = toNormKey(file.pkgPath);
				const fqnList = excludedByFqn.get(fqnKey) ?? [];
				fqnList.push(file);
				excludedByFqn.set(fqnKey, fqnList);
				const pkgList = excludedByPkg.get(pkgKey) ?? [];
				pkgList.push(file);
				excludedByPkg.set(pkgKey, pkgList);
			} else {
				enqueue(file);
			}
		}
	}

	if (!hasExcludedFiles) {
		return roots.map((r) => ({ patterns: [...r.explicitPatterns], unexcludedFiles: [] }));
	}

	const unexcludedByRoot: string[][] = roots.map(() => []);
	const unexcludeEntry = (entry: JavaFileEntry): void => {
		if (!entry.excluded) {
			return;
		}
		entry.excluded = false;
		unexcludedByRoot[entry.rootIdx].push(entry.relPosix);
		enqueue(entry);
	};

	const tryUnexcludeFqnPath = (slashFqn: string): void => {
		let candidate = slashFqn;
		while (candidate.length > 0) {
			const matches = excludedByFqn.get(toNormKey(candidate));
			if (matches) {
				for (const entry of matches) {
					unexcludeEntry(entry);
				}
			}
			const lastSlash = candidate.lastIndexOf('/');
			if (lastSlash <= 0) {
				break;
			}
			candidate = candidate.slice(0, lastSlash);
		}
	};

	let head = 0;
	while (head < queue.length) {
		const current = queue[head++];
		let source: string;
		try {
			source = fs.readFileSync(current.absPath, 'utf8');
		} catch {
			continue;
		}
		const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\r\n]*/g, '');
		const pkgMatch = /^\s*package\s+([\w.]+)\s*;/m.exec(stripped);
		const activePkgPath = pkgMatch ? pkgMatch[1].replace(/\./g, '/') : current.pkgPath;
		const candidatePkgs = new Set<string>([activePkgPath]);

		const importRegex = /^\s*import\s+(static\s+)?([\w.*]+)\s*;/gm;
		let impMatch: RegExpExecArray | null;
		while ((impMatch = importRegex.exec(stripped)) !== null) {
			const isStatic = Boolean(impMatch[1]);
			const target = impMatch[2];
			if (target.endsWith('.*')) {
				const pkgOrType = target.slice(0, -2).replace(/\./g, '/');
				if (isStatic) {
					tryUnexcludeFqnPath(pkgOrType);
				} else {
					candidatePkgs.add(pkgOrType);
				}
			} else {
				tryUnexcludeFqnPath(target.replace(/\./g, '/'));
			}
		}

		const identMatches = stripped.match(/\b[A-Za-z_$][\w$]*\b/g);
		const identifiers = identMatches ? new Set(identMatches) : new Set<string>();
		for (const pkgPath of candidatePkgs) {
			const pkgEntries = excludedByPkg.get(toNormKey(pkgPath));
			if (!pkgEntries) {
				continue;
			}
			for (const entry of pkgEntries) {
				if (entry.excluded && identifiers.has(entry.simpleName)) {
					unexcludeEntry(entry);
				}
			}
		}

		const inlineFqnRegex = /\b([a-z_][\w]*(?:\.[a-z_][\w]*)*)\.([A-Z][\w$]*)\b/g;
		let inlineMatch: RegExpExecArray | null;
		while ((inlineMatch = inlineFqnRegex.exec(stripped)) !== null) {
			tryUnexcludeFqnPath(`${inlineMatch[1].replace(/\./g, '/')}/${inlineMatch[2]}`);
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
			if (!seen.has(key)) {
				seen.add(key);
				nextPatterns.push(pat);
			}
		};

		for (const pat of root.explicitPatterns) {
			const dirPrefix = getDirPrefix(pat);
			if (!dirPrefix) {
				if (!unexcludedSet.has(toNormKey(pat.replace(/^\/+/, '')))) {
					pushPattern(pat);
				}
				continue;
			}
			const normPrefix = toNormKey(dirPrefix);
			const hasUnexcludedInside = unexcludedByRoot[idx].some((rel) => toNormKey(rel).startsWith(normPrefix));
			if (!hasUnexcludedInside) {
				pushPattern(pat);
				continue;
			}
			for (const file of rootFiles[idx]) {
				if (file.excluded && file.normRel.startsWith(normPrefix)) {
					pushPattern(file.relPosix);
				}
			}
		}

		return { patterns: nextPatterns, unexcludedFiles: unexcludedByRoot[idx] };
	});
}
