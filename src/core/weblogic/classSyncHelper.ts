import * as fs from 'fs';
import * as path from 'path';
import {
	buildExclusionAttribute,
	findInvalidPackageDirectories,
} from '../adapter/eclipseProjectGenerator';
import { JDeveloperProject, JDeveloperWorkspace } from '../models/jdeveloperModel';

export const DEFAULT_JDT_BIN_DIR = '.jdev-vscode/bin';

export interface ResolvedClassSource {
	dir: string;
	sourceKind: 'jdt' | 'ojmake';
}

export interface ClassSyncResult {
	copiedFiles: string[];
	removedFiles: string[];
	skippedCount: number;
	errors: string[];
}

function needsCopy(srcFile: string, destFile: string): boolean {
	if (!fs.existsSync(destFile)) {
		return true;
	}
	try {
		const srcStat = fs.statSync(srcFile);
		const destStat = fs.statSync(destFile);
		return srcStat.mtimeMs > destStat.mtimeMs + 10 || srcStat.size !== destStat.size;
	} catch {
		return true;
	}
}

export function isIgnoredClassOutputEntry(
	relativePosixPath: string,
	isEjbModule = false
): boolean {
	const normalized = relativePosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
	if (normalized.length === 0) {
		return true;
	}

	const segments = normalized.split('/');
	const fileName = segments[segments.length - 1];
	const dirSegments = segments.slice(0, -1);
	const isContainerMetaRoot =
		dirSegments.length > 0 && (dirSegments[0] === 'META-INF' || dirSegments[0] === 'WEB-INF');
	if (
		segments.some(
			(seg) => seg === '.data' || seg === '.wlsjsps' || seg === '.git' || seg === '.svn'
		) ||
		(!isContainerMetaRoot && dirSegments.some((seg) => seg.includes('.'))) ||
		/\.(?:cdi|rvi|tmp|bak|swp|orig)$/i.test(fileName) ||
		fileName === '.DS_Store' ||
		fileName === 'Thumbs.db' ||
		fileName.startsWith('~')
	) {
		return true;
	}

	// Never allow a stray Model/src/META-INF/application.xml to masquerade inside an EJB module
	if (isEjbModule && /^META-INF\/application\.xml$/i.test(normalized)) {
		return true;
	}

	return false;
}

export function hasAnyClassFile(dirPath: string): boolean {
	if (!fs.existsSync(dirPath)) {
		return false;
	}
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dirPath, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		if (entry.name === '.data' || entry.name === '.git' || entry.name === '.svn') {
			continue;
		}
		const full = path.join(dirPath, entry.name);
		if (entry.isFile() && entry.name.toLowerCase().endsWith('.class')) {
			return true;
		}
		if (entry.isDirectory() && hasAnyClassFile(full)) {
			return true;
		}
	}
	return false;
}

function hasDotPackageClassDirectory(dirPath: string): boolean {
	if (!fs.existsSync(dirPath)) {
		return false;
	}
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dirPath, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		if (
			entry.name.startsWith('.') ||
			entry.name === 'META-INF' ||
			entry.name === 'WEB-INF'
		) {
			continue;
		}
		const full = path.join(dirPath, entry.name);
		if (entry.name.includes('.')) {
			if (hasAnyClassFile(full)) {
				return true;
			}
			continue;
		}
		if (hasDotPackageClassDirectory(full)) {
			return true;
		}
	}
	return false;
}

/**
 * Returns true if the project contains non-excluded dot-named package directories
 * (which Eclipse JDT cannot compile into nested package paths, requiring ojmake output).
 */
export function projectRequiresOjmakeClasses(project: JDeveloperProject): boolean {
	for (const srcPath of project.sourcePaths) {
		const exclusion = buildExclusionAttribute(
			project.sourcePatternFilters,
			project.rootDir,
			srcPath,
			true
		);
		if (
			findInvalidPackageDirectories(project.rootDir, srcPath, exclusion.patterns).length > 0
		) {
			return true;
		}
	}

	const jdtDir = path.resolve(project.rootDir, DEFAULT_JDT_BIN_DIR);
	return hasDotPackageClassDirectory(jdtDir);
}

export function resolvePreferredClassOutputDir(
	project: JDeveloperProject,
	preferJdt = true
): ResolvedClassSource | undefined {
	if (preferJdt && !projectRequiresOjmakeClasses(project)) {
		const jdtDir = path.resolve(project.rootDir, DEFAULT_JDT_BIN_DIR);
		if (hasAnyClassFile(jdtDir)) {
			return { dir: jdtDir, sourceKind: 'jdt' };
		}
	}

	const ojmakeDir = path.resolve(project.rootDir, project.outputPath ?? 'classes');
	if (hasAnyClassFile(ojmakeDir)) {
		return { dir: ojmakeDir, sourceKind: 'ojmake' };
	}

	return undefined;
}

/**
 * Diff-syncs compiled `.class` files and classpath resources from `srcDir` into `destDir`.
 * When `pruneStale` is enabled, removes `.class` files in `destDir` that no longer exist
 * in `srcDir` without ever touching non-`.class` files (such as `MANIFEST.MF` or `WEB-INF/lib`).
 */
export function syncClassOutputDirectory(
	srcDir: string,
	destDir: string,
	options?: { isEjbModule?: boolean; pruneStale?: boolean }
): ClassSyncResult {
	const copiedFiles: string[] = [];
	const removedFiles: string[] = [];
	const errors: string[] = [];
	let skippedCount = 0;

	if (!fs.existsSync(srcDir)) {
		return { copiedFiles, removedFiles, skippedCount, errors };
	}

	const isEjbModule = options?.isEjbModule === true;
	const pruneStale = options?.pruneStale !== false;
	const expectedSrcClassKeys = new Set<string>();

	const walkSrc = (currentSrc: string, relBase: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(currentSrc, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			const srcChild = path.join(currentSrc, entry.name);
			const relChild = relBase ? `${relBase}/${entry.name}` : entry.name;

			if (entry.isDirectory()) {
				if (
					entry.name === '.data' ||
					entry.name === '.wlsjsps' ||
					entry.name === '.git' ||
					entry.name === '.svn'
				) {
					continue;
				}
				walkSrc(srcChild, relChild);
				continue;
			}
			if (!entry.isFile()) {
				continue;
			}

			if (isIgnoredClassOutputEntry(relChild, isEjbModule)) {
				skippedCount++;
				continue;
			}

			if (entry.name.toLowerCase().endsWith('.class')) {
				expectedSrcClassKeys.add(relChild.toLowerCase());
			}

			const destChild = path.join(destDir, ...relChild.split('/'));
			if (!needsCopy(srcChild, destChild)) {
				skippedCount++;
				continue;
			}

			try {
				fs.mkdirSync(path.dirname(destChild), { recursive: true });
				fs.copyFileSync(srcChild, destChild);
				copiedFiles.push(relChild);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				errors.push(`${relChild}: ${msg}`);
			}
		}
	};

	walkSrc(srcDir, '');

	if (pruneStale && fs.existsSync(destDir)) {
		const walkDest = (currentDest: string, relBase: string): void => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(currentDest, { withFileTypes: true });
			} catch {
				return;
			}

			for (const entry of entries) {
				const destChild = path.join(currentDest, entry.name);
				const relChild = relBase ? `${relBase}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					const removedBefore = removedFiles.length;
					walkDest(destChild, relChild);
					if (removedFiles.length > removedBefore) {
						try {
							if (fs.readdirSync(destChild).length === 0) {
								fs.rmdirSync(destChild);
							}
						} catch {
							// Ignore directory cleanup error
						}
					}
					continue;
				}
				if (
					entry.isFile() &&
					entry.name.toLowerCase().endsWith('.class') &&
					!expectedSrcClassKeys.has(relChild.toLowerCase())
				) {
					try {
						fs.rmSync(destChild, { force: true });
						removedFiles.push(relChild);
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						errors.push(`prune ${relChild}: ${msg}`);
					}
				}
			}
		};
		walkDest(destDir, '');
	}

	return { copiedFiles, removedFiles, skippedCount, errors };
}

export async function runWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>
): Promise<void> {
	if (items.length === 0) {
		return;
	}
	const limit = Math.max(1, Math.min(concurrency, items.length));
	let nextIndex = 0;
	const runners = Array.from({ length: limit }, async () => {
		while (nextIndex < items.length) {
			const current = items[nextIndex++];
			await worker(current);
		}
	});
	await Promise.all(runners);
}

/**
 * Async bounded-concurrency variant of `syncClassOutputDirectory` (16 parallel copies)
 * for faster direct exploded assembly without blocking the extension host event loop.
 */
export async function syncClassOutputDirectoryAsync(
	srcDir: string,
	destDir: string,
	options?: { isEjbModule?: boolean; pruneStale?: boolean; concurrency?: number }
): Promise<ClassSyncResult> {
	const copiedFiles: string[] = [];
	const removedFiles: string[] = [];
	const errors: string[] = [];
	let skippedCount = 0;

	if (!fs.existsSync(srcDir)) {
		return { copiedFiles, removedFiles, skippedCount, errors };
	}

	const isEjbModule = options?.isEjbModule === true;
	const pruneStale = options?.pruneStale !== false;
	const expectedSrcClassKeys = new Set<string>();
	const tasks: Array<{ srcChild: string; destChild: string; relChild: string }> = [];

	const walkSrc = (currentSrc: string, relBase: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(currentSrc, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const srcChild = path.join(currentSrc, entry.name);
			const relChild = relBase ? `${relBase}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (
					entry.name === '.data' ||
					entry.name === '.wlsjsps' ||
					entry.name === '.git' ||
					entry.name === '.svn'
				) {
					continue;
				}
				walkSrc(srcChild, relChild);
				continue;
			}
			if (!entry.isFile()) {
				continue;
			}
			if (isIgnoredClassOutputEntry(relChild, isEjbModule)) {
				skippedCount++;
				continue;
			}
			if (entry.name.toLowerCase().endsWith('.class')) {
				expectedSrcClassKeys.add(relChild.toLowerCase());
			}
			const destChild = path.join(destDir, ...relChild.split('/'));
			if (!needsCopy(srcChild, destChild)) {
				skippedCount++;
				continue;
			}
			tasks.push({ srcChild, destChild, relChild });
		}
	};

	walkSrc(srcDir, '');

	const createdDirs = new Set<string>();
	for (const task of tasks) {
		const parent = path.dirname(task.destChild);
		if (!createdDirs.has(parent)) {
			fs.mkdirSync(parent, { recursive: true });
			createdDirs.add(parent);
		}
	}

	await runWithConcurrency(tasks, options?.concurrency ?? 16, async (task) => {
		try {
			await fs.promises.copyFile(task.srcChild, task.destChild);
			copiedFiles.push(task.relChild);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			errors.push(`${task.relChild}: ${msg}`);
		}
	});

	if (pruneStale && fs.existsSync(destDir)) {
		const walkDest = (currentDest: string, relBase: string): void => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(currentDest, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const destChild = path.join(currentDest, entry.name);
				const relChild = relBase ? `${relBase}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					const removedBefore = removedFiles.length;
					walkDest(destChild, relChild);
					if (removedFiles.length > removedBefore) {
						try {
							if (fs.readdirSync(destChild).length === 0) {
								fs.rmdirSync(destChild);
							}
						} catch {
							// Ignore directory cleanup error
						}
					}
					continue;
				}
				if (
					entry.isFile() &&
					entry.name.toLowerCase().endsWith('.class') &&
					!expectedSrcClassKeys.has(relChild.toLowerCase())
				) {
					try {
						fs.rmSync(destChild, { force: true });
						removedFiles.push(relChild);
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						errors.push(`prune ${relChild}: ${msg}`);
					}
				}
			}
		};
		walkDest(destDir, '');
	}

	return { copiedFiles, removedFiles, skippedCount, errors };
}

/**
 * Syncs a single outer class family (`Foo.class` + `Foo$*.class`) or classpath resource
 * when ECJ/JDT modifies or deletes files inside `.jdev-vscode/bin/`.
 */
export function syncSingleClassFamily(
	srcBinDir: string,
	destClassesDir: string,
	changedRelPath: string,
	isEjbModule = false
): ClassSyncResult {
	const copiedFiles: string[] = [];
	const removedFiles: string[] = [];
	const errors: string[] = [];
	let skippedCount = 0;

	const relPosix = changedRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
	if (isIgnoredClassOutputEntry(relPosix, isEjbModule)) {
		return { copiedFiles, removedFiles, skippedCount: 1, errors };
	}

	if (!relPosix.toLowerCase().endsWith('.class')) {
		const srcFile = path.join(srcBinDir, ...relPosix.split('/'));
		const destFile = path.join(destClassesDir, ...relPosix.split('/'));
		try {
			if (fs.existsSync(srcFile)) {
				if (needsCopy(srcFile, destFile)) {
					fs.mkdirSync(path.dirname(destFile), { recursive: true });
					fs.copyFileSync(srcFile, destFile);
					copiedFiles.push(relPosix);
				} else {
					skippedCount++;
				}
			} else if (fs.existsSync(destFile)) {
				fs.rmSync(destFile, { force: true });
				removedFiles.push(relPosix);
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			errors.push(`${relPosix}: ${msg}`);
		}
		return { copiedFiles, removedFiles, skippedCount, errors };
	}

	const pkgPosix = path.posix.dirname(relPosix);
	const fileName = path.posix.basename(relPosix);
	const baseClassName = fileName.slice(0, -'.class'.length).split('$')[0];
	const pkgSegments = pkgPosix === '.' ? [] : pkgPosix.split('/');
	const srcPkgDir = path.join(srcBinDir, ...pkgSegments);
	const destPkgDir = path.join(destClassesDir, ...pkgSegments);

	const matchesFamily = (candidateName: string): boolean => {
		if (!candidateName.toLowerCase().endsWith('.class')) {
			return false;
		}
		const stem = candidateName.slice(0, -'.class'.length);
		return stem === baseClassName || stem.startsWith(`${baseClassName}$`);
	};

	const expectedNames = new Set<string>();
	if (fs.existsSync(srcPkgDir)) {
		try {
			for (const entry of fs.readdirSync(srcPkgDir, { withFileTypes: true })) {
				if (!entry.isFile() || !matchesFamily(entry.name)) {
					continue;
				}
				expectedNames.add(entry.name.toLowerCase());
				const relMember = pkgPosix === '.' ? entry.name : `${pkgPosix}/${entry.name}`;
				const srcMember = path.join(srcPkgDir, entry.name);
				const destMember = path.join(destPkgDir, entry.name);
				if (!needsCopy(srcMember, destMember)) {
					skippedCount++;
					continue;
				}
				try {
					fs.mkdirSync(destPkgDir, { recursive: true });
					fs.copyFileSync(srcMember, destMember);
					copiedFiles.push(relMember);
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					errors.push(`${relMember}: ${msg}`);
				}
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			errors.push(`${relPosix}: ${msg}`);
		}
	}

	if (fs.existsSync(destPkgDir)) {
		try {
			for (const entry of fs.readdirSync(destPkgDir, { withFileTypes: true })) {
				if (
					entry.isFile() &&
					matchesFamily(entry.name) &&
					!expectedNames.has(entry.name.toLowerCase())
				) {
					const relMember = pkgPosix === '.' ? entry.name : `${pkgPosix}/${entry.name}`;
					try {
						fs.rmSync(path.join(destPkgDir, entry.name), { force: true });
						removedFiles.push(relMember);
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						errors.push(`prune ${relMember}: ${msg}`);
					}
				}
			}
		} catch {
			// Ignore unreadable destination package folder
		}
	}

	return { copiedFiles, removedFiles, skippedCount, errors };
}

export function getLatestFileMtimeMs(dirPath: string, extension: string): number {
	const extLower = extension.toLowerCase();
	let latest = 0;

	const walk = (currentDir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(currentDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) {
				continue;
			}
			const full = path.join(currentDir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith(extLower)) {
				try {
					const mtime = fs.statSync(full).mtimeMs;
					if (mtime > latest) {
						latest = mtime;
					}
				} catch {
					// Ignore unreadable file
				}
			}
		}
	};

	if (fs.existsSync(dirPath)) {
		walk(dirPath);
	}
	return latest;
}

export function isJdtOutputFreshForWorkspace(workspace: JDeveloperWorkspace): {
	fresh: boolean;
	latestJavaMtimeMs: number;
	latestClassMtimeMs: number;
	missingJdtProjects: string[];
	staleOjmakeProjects: string[];
} {
	let overallJavaMtime = 0;
	let overallClassMtime = 0;
	const missingJdtProjects: string[] = [];
	const staleOjmakeProjects: string[] = [];
	let allFresh = true;

	for (const project of workspace.projects) {
		let projLatestJava = 0;
		for (const srcRel of project.sourcePaths) {
			const srcMtime = getLatestFileMtimeMs(path.resolve(project.rootDir, srcRel), '.java');
			if (srcMtime > projLatestJava) {
				projLatestJava = srcMtime;
			}
		}
		if (projLatestJava === 0) {
			continue;
		}
		if (projLatestJava > overallJavaMtime) {
			overallJavaMtime = projLatestJava;
		}

		const requiresOjmake = projectRequiresOjmakeClasses(project);
		const classDir = requiresOjmake
			? path.resolve(project.rootDir, project.outputPath ?? 'classes')
			: path.resolve(project.rootDir, DEFAULT_JDT_BIN_DIR);
		if (!hasAnyClassFile(classDir)) {
			if (requiresOjmake) {
				staleOjmakeProjects.push(project.name);
			} else {
				missingJdtProjects.push(project.name);
			}
			allFresh = false;
			continue;
		}

		const projLatestClass = getLatestFileMtimeMs(classDir, '.class');
		if (projLatestClass > overallClassMtime) {
			overallClassMtime = projLatestClass;
		}
		if (projLatestClass === 0 || projLatestClass < projLatestJava - 50) {
			if (requiresOjmake) {
				staleOjmakeProjects.push(project.name);
			}
			allFresh = false;
		}
	}

	return {
		fresh: allFresh && missingJdtProjects.length === 0 && staleOjmakeProjects.length === 0,
		latestJavaMtimeMs: overallJavaMtime,
		latestClassMtimeMs: overallClassMtime,
		missingJdtProjects,
		staleOjmakeProjects,
	};
}
