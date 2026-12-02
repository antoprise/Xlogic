import * as fs from 'fs';
import * as path from 'path';
import { ensureWorkspaceRootGitExclude } from '../adapter/eclipseProjectGenerator';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../models/jdeveloperModel';
import { normalizeJdevUrlPath } from '../xml/jdevXmlHelper';
import {
	DEFAULT_JDT_BIN_DIR,
	resolvePreferredClassOutputDir,
	runWithConcurrency,
	syncClassOutputDirectory,
	syncClassOutputDirectoryAsync,
} from './classSyncHelper';
import {
	ExplodedClassModuleMapping,
	ExplodedDeploymentMetadata,
	ExplodedWebModuleMapping,
	syncDirectoryChangedFiles,
	syncDirectoryChangedFilesAsync,
	writeExplodedMetadata,
} from './explodedDeployBuilder';
import {
	generateApplicationXml,
	patchWebLogicApplicationXmlForFastSwap,
	patchWebLogicXmlForDevReload,
	stripManifestApplicationVersion,
} from './weblogicAppXmlPatcher';
import { normalizeContextRoot } from './webRunTargetResolver';

export interface DirectAssemblyEligibility {
	eligible: boolean;
	reason?: string;
	warnings?: string[];
}

export interface DirectExplodedAssemblyRequest {
	explodedDir: string;
	workspace: JDeveloperWorkspace;
	profile: JDeveloperDeploymentProfile;
	project?: JDeveloperProject;
	domainId?: string;
	preferJdtClasses?: boolean;
	enableFastSwap?: boolean;
}

export interface DirectExplodedAssemblyResult {
	metadata: ExplodedDeploymentMetadata;
	copiedWebFiles: number;
	copiedClassFiles: number;
	removedClassFiles: number;
	copiedJars: number;
	skippedJars: number;
	missingJars: string[];
	classErrors: string[];
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isJarFile(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isFile() && targetPath.toLowerCase().endsWith('.jar');
	} catch {
		return false;
	}
}

function isExistingDir(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isDirectory();
	} catch {
		return false;
	}
}

function hasAnyJavaSourceFile(project: JDeveloperProject): boolean {
	const check = (dirPath: string): boolean => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dirPath, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) {
				continue;
			}
			const full = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				if (check(full)) {
					return true;
				}
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.java')) {
				return true;
			}
		}
		return false;
	};

	for (const srcRel of project.sourcePaths) {
		if (check(path.resolve(project.rootDir, srcRel))) {
			return true;
		}
	}
	return false;
}

function writeFileIfChanged(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	if (fs.existsSync(filePath)) {
		try {
			if (fs.readFileSync(filePath, 'utf8') === content) {
				return;
			}
		} catch {
			// Fall through to rewrite
		}
	}
	fs.writeFileSync(filePath, content, 'utf8');
}

const JAR_MTIME_TOLERANCE_MS = 2500;
const COMPARE_CHUNK_BYTES = 64 * 1024;

function filesHaveIdenticalBytes(fileA: string, fileB: string): boolean {
	let fdA: number | undefined;
	let fdB: number | undefined;
	try {
		fdA = fs.openSync(fileA, 'r');
		fdB = fs.openSync(fileB, 'r');
		const bufA = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
		const bufB = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
		let offset = 0;
		while (true) {
			const bytesA = fs.readSync(fdA, bufA, 0, COMPARE_CHUNK_BYTES, offset);
			const bytesB = fs.readSync(fdB, bufB, 0, COMPARE_CHUNK_BYTES, offset);
			if (bytesA !== bytesB) {
				return false;
			}
			if (bytesA === 0) {
				return true;
			}
			if (bufA.subarray(0, bytesA).compare(bufB.subarray(0, bytesB)) !== 0) {
				return false;
			}
			offset += bytesA;
		}
	} catch {
		return false;
	} finally {
		if (fdA !== undefined) {
			try {
				fs.closeSync(fdA);
			} catch {
				// Ignore close error
			}
		}
		if (fdB !== undefined) {
			try {
				fs.closeSync(fdB);
			} catch {
				// Ignore close error
			}
		}
	}
}

function diffCopyJarFiles(
	jarPaths: readonly string[],
	destLibDir: string
): { copied: number; skipped: number } {
	let copied = 0;
	let skipped = 0;
	if (jarPaths.length === 0) {
		return { copied, skipped };
	}

	fs.mkdirSync(destLibDir, { recursive: true });
	for (const srcJar of jarPaths) {
		const destJar = path.join(destLibDir, path.basename(srcJar));
		let same = false;
		let matchedByContent = false;
		let srcStat: fs.Stats | undefined;
		if (fs.existsSync(destJar)) {
			try {
				srcStat = fs.statSync(srcJar);
				const d = fs.statSync(destJar);
				if (srcStat.size === d.size) {
					if (Math.abs(srcStat.mtimeMs - d.mtimeMs) <= JAR_MTIME_TOLERANCE_MS) {
						same = true;
					} else if (filesHaveIdenticalBytes(srcJar, destJar)) {
						same = true;
						matchedByContent = true;
					}
				}
			} catch {
				same = false;
			}
		}
		if (same) {
			if (matchedByContent && srcStat) {
				try {
					fs.utimesSync(destJar, srcStat.atime, srcStat.mtime);
				} catch {
					// Ignore utimes error if locked by WebLogic
				}
			}
			skipped++;
			continue;
		}
		fs.copyFileSync(srcJar, destJar);
		try {
			const finalStat = srcStat ?? fs.statSync(srcJar);
			fs.utimesSync(destJar, finalStat.atime, finalStat.mtime);
		} catch {
			// Ignore utimes error
		}
		copied++;
	}
	return { copied, skipped };
}

async function diffCopyJarFilesAsync(
	jarPaths: readonly string[],
	destLibDir: string,
	concurrency = 4
): Promise<{ copied: number; skipped: number }> {
	let copied = 0;
	let skipped = 0;
	if (jarPaths.length === 0) {
		return { copied, skipped };
	}

	fs.mkdirSync(destLibDir, { recursive: true });
	await runWithConcurrency(jarPaths, concurrency, async (srcJar) => {
		const destJar = path.join(destLibDir, path.basename(srcJar));
		let same = false;
		let matchedByContent = false;
		let srcStat: fs.Stats | undefined;
		if (fs.existsSync(destJar)) {
			try {
				srcStat = await fs.promises.stat(srcJar);
				const d = await fs.promises.stat(destJar);
				if (srcStat.size === d.size) {
					if (Math.abs(srcStat.mtimeMs - d.mtimeMs) <= JAR_MTIME_TOLERANCE_MS) {
						same = true;
					} else if (filesHaveIdenticalBytes(srcJar, destJar)) {
						same = true;
						matchedByContent = true;
					}
				}
			} catch {
				same = false;
			}
		}
		if (same) {
			if (matchedByContent && srcStat) {
				try {
					await fs.promises.utimes(destJar, srcStat.atime, srcStat.mtime);
				} catch {
					// Ignore utimes error if locked by WebLogic
				}
			}
			skipped++;
			return;
		}
		await fs.promises.copyFile(srcJar, destJar);
		try {
			const finalStat = srcStat ?? (await fs.promises.stat(srcJar));
			await fs.promises.utimes(destJar, finalStat.atime, finalStat.mtime);
		} catch {
			// Ignore utimes error
		}
		copied++;
	});
	return { copied, skipped };
}

function findWorkspaceMetaInfFile(
	workspace: JDeveloperWorkspace,
	fileName: string
): string | undefined {
	const candidates =
		workspace.applicationSrcPaths.length > 0 ? workspace.applicationSrcPaths : ['src/'];
	for (const appSrc of candidates) {
		const candidate = path.resolve(workspace.rootDir, appSrc, 'META-INF', fileName);
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
			return fs.readFileSync(candidate, 'utf8');
		}
	}
	return undefined;
}

function resolveEarDependencies(
	workspace: JDeveloperWorkspace,
	earProfile: JDeveloperDeploymentProfile
): Array<{ project: JDeveloperProject; profile: JDeveloperDeploymentProfile }> {
	const results: Array<{ project: JDeveloperProject; profile: JDeveloperDeploymentProfile }> = [];
	if (!earProfile.dependencies) {
		return results;
	}

	for (const dep of earProfile.dependencies) {
		const resolvedJpr = path.resolve(workspace.rootDir, dep.ownerProjectPath);
		const proj = workspace.projects.find(
			(candidate) => normalizePathKey(candidate.filePath) === normalizePathKey(resolvedJpr)
		);
		if (!proj) {
			continue;
		}
		const modProfile = proj.deploymentProfiles.find((p) => p.name === dep.profileName);
		if (modProfile) {
			results.push({ project: proj, profile: modProfile });
		}
	}
	return results;
}

export function collectProjectDeployedJars(
	workspace: JDeveloperWorkspace,
	project: JDeveloperProject,
	includeTransitiveExported: boolean
): { jars: string[]; missingJars: string[] } {
	const jarByBaseName = new Map<string, string>();
	const missingJars: string[] = [];
	const visitedProjects = new Set<string>();

	const projectByKey = new Map<string, JDeveloperProject>();
	for (const wsProj of workspace.projects) {
		projectByKey.set(normalizePathKey(wsProj.filePath), wsProj);
	}

	const visit = (proj: JDeveloperProject, exportedOnly: boolean): void => {
		const projKey = normalizePathKey(proj.filePath);
		if (visitedProjects.has(projKey)) {
			return;
		}
		visitedProjects.add(projKey);

		for (const lib of proj.libraries) {
			if (lib.kind !== 'internal' || lib.deployedByDefault !== true) {
				continue;
			}
			if (exportedOnly && !lib.exported) {
				continue;
			}
			for (const cp of lib.classPaths) {
				const cleanCp = normalizeJdevUrlPath(cp);
				if (!cleanCp) {
					continue;
				}
				const resolved = path.resolve(proj.rootDir, cleanCp);
				if (isExistingDir(resolved)) {
					continue;
				}
				if (!isJarFile(resolved)) {
					if (!missingJars.includes(resolved)) {
						missingJars.push(resolved);
					}
					continue;
				}
				const baseKey = path.basename(resolved).toLowerCase();
				if (!jarByBaseName.has(baseKey)) {
					jarByBaseName.set(baseKey, resolved);
				}
			}
		}

		if (includeTransitiveExported) {
			for (const dep of proj.projectDependencies) {
				const depProj = projectByKey.get(
					normalizePathKey(path.resolve(proj.rootDir, dep.projectPath))
				);
				if (depProj) {
					visit(depProj, true);
				}
			}
		}
	};

	visit(project, false);
	return { jars: Array.from(jarByBaseName.values()), missingJars };
}

function formatMissingJarsWarning(projectName: string, missingJars: readonly string[]): string {
	return `Skipping missing library JAR(s) for "${projectName}": ${missingJars.map((p) => path.basename(p)).join(', ')}`;
}

export function checkDirectAssemblyEligibility(
	workspace: JDeveloperWorkspace,
	profile: JDeveloperDeploymentProfile,
	project?: JDeveloperProject,
	preferJdtClasses = true
): DirectAssemblyEligibility {
	if (profile.profileType !== 'ear' && profile.profileType !== 'war') {
		return {
			eligible: false,
			reason: `Profile type "${profile.profileType}" is not supported for direct exploded assembly.`,
		};
	}

	if (profile.hasCustomDeployFilters) {
		return {
			eligible: false,
			reason: `Profile "${profile.name}" defines custom fileGroups/library filters.`,
		};
	}

	const warnings: string[] = [];

	if (profile.profileType === 'ear') {
		const deps = resolveEarDependencies(workspace, profile);
		if (deps.length === 0) {
			return {
				eligible: false,
				reason: `EAR profile "${profile.name}" has no resolvable EJB/WAR dependencies.`,
			};
		}

		for (const dep of deps) {
			if (dep.profile.hasCustomDeployFilters) {
				return {
					eligible: false,
					reason: `Module profile "${dep.profile.name}" defines custom fileGroups/library filters.`,
				};
			}
			if (dep.profile.profileType !== 'ejb' && dep.profile.profileType !== 'war') {
				return {
					eligible: false,
					reason: `Unsupported EAR dependency profile type "${dep.profile.profileType}" (${dep.profile.name}).`,
				};
			}
			if (
				hasAnyJavaSourceFile(dep.project) &&
				!resolvePreferredClassOutputDir(dep.project, preferJdtClasses)
			) {
				return {
					eligible: false,
					reason: `Project "${dep.project.name}" has no compiled .class output yet.`,
				};
			}
			const jarCheck = collectProjectDeployedJars(
				workspace,
				dep.project,
				dep.profile.profileType === 'war'
			);
			if (jarCheck.missingJars.length > 0) {
				warnings.push(formatMissingJarsWarning(dep.project.name, jarCheck.missingJars));
			}
		}
		return warnings.length > 0 ? { eligible: true, warnings } : { eligible: true };
	}

	const ownerProject =
		project ?? workspace.projects.find((p) => p.name === profile.ownerProject);
	if (!ownerProject) {
		return {
			eligible: false,
			reason: `Could not locate owner project for WAR profile "${profile.name}".`,
		};
	}
	if (
		hasAnyJavaSourceFile(ownerProject) &&
		!resolvePreferredClassOutputDir(ownerProject, preferJdtClasses)
	) {
		return {
			eligible: false,
			reason: `Project "${ownerProject.name}" has no compiled .class output yet.`,
		};
	}
	const jarCheck = collectProjectDeployedJars(workspace, ownerProject, true);
	if (jarCheck.missingJars.length > 0) {
		warnings.push(formatMissingJarsWarning(ownerProject.name, jarCheck.missingJars));
	}
	return warnings.length > 0 ? { eligible: true, warnings } : { eligible: true };
}

function getModuleArchiveFileName(profile: JDeveloperDeploymentProfile): string {
	if (profile.archivePath && profile.archivePath.trim().length > 0) {
		return path.basename(profile.archivePath);
	}
	return `${profile.name}.${profile.profileType === 'war' ? 'war' : 'jar'}`;
}

/**
 * Directly assembles or diff-updates an exploded EAR/WAR deployment folder from workspace
 * sources, `.jdev-vscode/bin` (or `classes/`), and `deployedByDefault` JAR libraries without
 * invoking `ojdeploy64` zip/unzip. Never deletes existing unchanged JARs.
 */
export function assembleDirectExplodedDeployment(
	request: DirectExplodedAssemblyRequest
): DirectExplodedAssemblyResult {
	const resolvedExploded = path.resolve(request.explodedDir);
	const preferJdt = request.preferJdtClasses !== false;
	const enableFastSwap = request.enableFastSwap === true;
	fs.mkdirSync(resolvedExploded, { recursive: true });

	const webModules: ExplodedWebModuleMapping[] = [];
	const classModules: ExplodedClassModuleMapping[] = [];
	let copiedWebFiles = 0;
	let copiedClassFiles = 0;
	let removedClassFiles = 0;
	let copiedJars = 0;
	let skippedJars = 0;
	const missingJarSet = new Set<string>();
	const classErrors: string[] = [];

	const syncModuleClasses = (
		proj: JDeveloperProject,
		moduleName: string,
		destClassesDir: string,
		isEjbModule: boolean
	): void => {
		const resolved = resolvePreferredClassOutputDir(proj, preferJdt);
		const fallbackClasses = path.resolve(proj.rootDir, proj.outputPath ?? 'classes');
		const sourceClassesDir = resolved ? resolved.dir : fallbackClasses;
		if (resolved) {
			const res = syncClassOutputDirectory(resolved.dir, destClassesDir, {
				isEjbModule,
				pruneStale: true,
			});
			copiedClassFiles += res.copiedFiles.length;
			removedClassFiles += res.removedFiles.length;
			classErrors.push(...res.errors);
		}
		classModules.push({
			projectName: proj.name,
			moduleName,
			sourceClassesDir,
			jdtBinDir: path.resolve(proj.rootDir, DEFAULT_JDT_BIN_DIR),
			explodedClassesDir: destClassesDir,
			isEjbModule,
		});
	};

	if (request.profile.profileType === 'ear') {
		const deps = resolveEarDependencies(request.workspace, request.profile);
		const ejbUris: string[] = [];
		const webXmlMods: Array<{ webUri: string; contextRoot?: string }> = [];
		const earLevelJars: string[] = [];

		for (const dep of deps) {
			const modFileName = getModuleArchiveFileName(dep.profile);
			if (dep.profile.profileType === 'ejb') {
				ejbUris.push(modFileName);
				const ejbDir = path.join(resolvedExploded, modFileName);
				fs.mkdirSync(ejbDir, { recursive: true });
				syncModuleClasses(dep.project, modFileName, ejbDir, true);
				writeFileIfChanged(
					path.join(ejbDir, 'META-INF', 'MANIFEST.MF'),
					'Manifest-Version: 1.0\r\n'
				);
				const jarsRes = collectProjectDeployedJars(request.workspace, dep.project, false);
				jarsRes.missingJars.forEach((m) => missingJarSet.add(m));
				earLevelJars.push(...jarsRes.jars);
			} else if (dep.profile.profileType === 'war') {
				const rawCtx =
					dep.profile.contextRoot ?? dep.project.webContextRoot ?? dep.project.name;
				const contextRoot = normalizeContextRoot(rawCtx) || dep.project.name;
				webXmlMods.push({ webUri: modFileName, contextRoot });

				const warDir = path.join(resolvedExploded, modFileName);
				const webRoot = path.resolve(
					dep.project.rootDir,
					dep.project.webContentPaths[0] ?? 'public_html'
				);
				fs.mkdirSync(warDir, { recursive: true });
				const webSync = syncDirectoryChangedFiles(webRoot, warDir, {
					mode: 'web',
					contextRoot,
				});
				copiedWebFiles += webSync.copiedFiles.length;

				const wlsXmlPath = path.join(warDir, 'WEB-INF', 'weblogic.xml');
				const srcWlsXml = path.join(webRoot, 'WEB-INF', 'weblogic.xml');
				const existingWls = fs.existsSync(srcWlsXml)
					? fs.readFileSync(srcWlsXml, 'utf8')
					: fs.existsSync(wlsXmlPath)
						? fs.readFileSync(wlsXmlPath, 'utf8')
						: undefined;
				writeFileIfChanged(wlsXmlPath, patchWebLogicXmlForDevReload(existingWls, contextRoot));

				syncModuleClasses(dep.project, modFileName, path.join(warDir, 'WEB-INF', 'classes'), false);

				const jarsRes = collectProjectDeployedJars(request.workspace, dep.project, true);
				jarsRes.missingJars.forEach((m) => missingJarSet.add(m));
				const jarStats = diffCopyJarFiles(jarsRes.jars, path.join(warDir, 'WEB-INF', 'lib'));
				copiedJars += jarStats.copied;
				skippedJars += jarStats.skipped;

				webModules.push({
					projectName: dep.project.name,
					warModuleName: modFileName,
					sourceWebRootDir: webRoot,
					explodedWarDir: warDir,
					contextRoot,
				});
			}
		}

		const dedupedEarJars = Array.from(new Set(earLevelJars));
		const earJarStats = diffCopyJarFiles(dedupedEarJars, path.join(resolvedExploded, 'lib'));
		copiedJars += earJarStats.copied;
		skippedJars += earJarStats.skipped;

		const rawManifest =
			findWorkspaceMetaInfFile(request.workspace, 'MANIFEST.MF') ?? 'Manifest-Version: 1.0\r\n';
		writeFileIfChanged(
			path.join(resolvedExploded, 'META-INF', 'MANIFEST.MF'),
			stripManifestApplicationVersion(rawManifest)
		);

		const rawAppXml =
			findWorkspaceMetaInfFile(request.workspace, 'application.xml') ??
			generateApplicationXml({ ejbModules: ejbUris, webModules: webXmlMods });
		writeFileIfChanged(path.join(resolvedExploded, 'META-INF', 'application.xml'), rawAppXml);

		const srcWlsAppXml = findWorkspaceMetaInfFile(request.workspace, 'weblogic-application.xml');
		writeFileIfChanged(
			path.join(resolvedExploded, 'META-INF', 'weblogic-application.xml'),
			patchWebLogicApplicationXmlForFastSwap(srcWlsAppXml, enableFastSwap)
		);
	} else {
		const ownerProject =
			request.project ??
			request.workspace.projects.find((p) => p.name === request.profile.ownerProject);
		if (ownerProject) {
			const rawCtx =
				request.profile.contextRoot ??
				ownerProject.webContextRoot ??
				request.profile.enterpriseAppName ??
				request.profile.name;
			const contextRoot = normalizeContextRoot(rawCtx) || ownerProject.name;
			const webRoot = path.resolve(
				ownerProject.rootDir,
				ownerProject.webContentPaths[0] ?? 'public_html'
			);
			const modFileName = getModuleArchiveFileName(request.profile);

			const webSync = syncDirectoryChangedFiles(webRoot, resolvedExploded, {
				mode: 'web',
				contextRoot,
			});
			copiedWebFiles += webSync.copiedFiles.length;

			const wlsXmlPath = path.join(resolvedExploded, 'WEB-INF', 'weblogic.xml');
			const srcWlsXml = path.join(webRoot, 'WEB-INF', 'weblogic.xml');
			const existingWls = fs.existsSync(srcWlsXml)
				? fs.readFileSync(srcWlsXml, 'utf8')
				: undefined;
			writeFileIfChanged(wlsXmlPath, patchWebLogicXmlForDevReload(existingWls, contextRoot));

			syncModuleClasses(
				ownerProject,
				modFileName,
				path.join(resolvedExploded, 'WEB-INF', 'classes'),
				false
			);

			const jarsRes = collectProjectDeployedJars(request.workspace, ownerProject, true);
			jarsRes.missingJars.forEach((m) => missingJarSet.add(m));
			const jarStats = diffCopyJarFiles(
				jarsRes.jars,
				path.join(resolvedExploded, 'WEB-INF', 'lib')
			);
			copiedJars += jarStats.copied;
			skippedJars += jarStats.skipped;

			webModules.push({
				projectName: ownerProject.name,
				warModuleName: modFileName,
				sourceWebRootDir: webRoot,
				explodedWarDir: resolvedExploded,
				contextRoot,
			});
		}
	}

	const now = Date.now();
	const metadata: ExplodedDeploymentMetadata = {
		version: 1,
		workspaceFilePath: path.resolve(request.workspace.filePath),
		profileName: request.profile.name,
		profileScope: request.profile.scope,
		appName: request.profile.enterpriseAppName || request.profile.name,
		explodedDir: resolvedExploded,
		sourceArchivePath: request.workspace.filePath,
		assemblyMode: 'direct',
		fastSwapEnabled: enableFastSwap,
		createdAt: now,
		lastWebSyncAt: now,
		lastJavaSyncAt: now,
		webModules,
		classModules,
	};
	if (request.domainId) {
		metadata.domainId = request.domainId;
	}

	writeExplodedMetadata(metadata);
	ensureWorkspaceRootGitExclude(request.workspace.rootDir);

	return {
		metadata,
		copiedWebFiles,
		copiedClassFiles,
		removedClassFiles,
		copiedJars,
		skippedJars,
		missingJars: Array.from(missingJarSet),
		classErrors,
	};
}

/**
 * Bounded-concurrency async variant of `assembleDirectExplodedDeployment`
 * (parallelizes independent EAR modules, 16-way web/class copy, and 4-way JAR copy).
 */
export async function assembleDirectExplodedDeploymentAsync(
	request: DirectExplodedAssemblyRequest
): Promise<DirectExplodedAssemblyResult> {
	const resolvedExploded = path.resolve(request.explodedDir);
	const preferJdt = request.preferJdtClasses !== false;
	const enableFastSwap = request.enableFastSwap === true;
	fs.mkdirSync(resolvedExploded, { recursive: true });

	const webModules: ExplodedWebModuleMapping[] = [];
	const classModules: ExplodedClassModuleMapping[] = [];
	let copiedWebFiles = 0;
	let copiedClassFiles = 0;
	let removedClassFiles = 0;
	let copiedJars = 0;
	let skippedJars = 0;
	const missingJarSet = new Set<string>();
	const classErrors: string[] = [];

	const syncModuleClassesAsync = async (
		proj: JDeveloperProject,
		moduleName: string,
		destClassesDir: string,
		isEjbModule: boolean
	): Promise<ExplodedClassModuleMapping> => {
		const resolved = resolvePreferredClassOutputDir(proj, preferJdt);
		const fallbackClasses = path.resolve(proj.rootDir, proj.outputPath ?? 'classes');
		const sourceClassesDir = resolved ? resolved.dir : fallbackClasses;
		if (resolved) {
			const res = await syncClassOutputDirectoryAsync(resolved.dir, destClassesDir, {
				isEjbModule,
				pruneStale: true,
			});
			copiedClassFiles += res.copiedFiles.length;
			removedClassFiles += res.removedFiles.length;
			classErrors.push(...res.errors);
		}
		return {
			projectName: proj.name,
			moduleName,
			sourceClassesDir,
			jdtBinDir: path.resolve(proj.rootDir, DEFAULT_JDT_BIN_DIR),
			explodedClassesDir: destClassesDir,
			isEjbModule,
		};
	};

	if (request.profile.profileType === 'ear') {
		const deps = resolveEarDependencies(request.workspace, request.profile);
		const ejbUris: string[] = [];
		const webXmlMods: Array<{ webUri: string; contextRoot?: string }> = [];
		const earLevelJars: string[] = [];

		const depResults = await Promise.all(
			deps.map(async (dep) => {
				const modFileName = getModuleArchiveFileName(dep.profile);
				if (dep.profile.profileType === 'ejb') {
					const ejbDir = path.join(resolvedExploded, modFileName);
					fs.mkdirSync(ejbDir, { recursive: true });
					const clsMod = await syncModuleClassesAsync(dep.project, modFileName, ejbDir, true);
					writeFileIfChanged(
						path.join(ejbDir, 'META-INF', 'MANIFEST.MF'),
						'Manifest-Version: 1.0\r\n'
					);
					const jarsRes = collectProjectDeployedJars(request.workspace, dep.project, false);
					return {
						kind: 'ejb' as const,
						modFileName,
						clsMod,
						earJars: jarsRes.jars,
						missingJars: jarsRes.missingJars,
					};
				}
				if (dep.profile.profileType === 'war') {
					const rawCtx =
						dep.profile.contextRoot ?? dep.project.webContextRoot ?? dep.project.name;
					const contextRoot = normalizeContextRoot(rawCtx) || dep.project.name;
					const warDir = path.join(resolvedExploded, modFileName);
					const webRoot = path.resolve(
						dep.project.rootDir,
						dep.project.webContentPaths[0] ?? 'public_html'
					);
					fs.mkdirSync(warDir, { recursive: true });

					const wlsXmlPath = path.join(warDir, 'WEB-INF', 'weblogic.xml');
					const srcWlsXml = path.join(webRoot, 'WEB-INF', 'weblogic.xml');
					const existingWls = fs.existsSync(srcWlsXml)
						? fs.readFileSync(srcWlsXml, 'utf8')
						: fs.existsSync(wlsXmlPath)
							? fs.readFileSync(wlsXmlPath, 'utf8')
							: undefined;

					const jarsRes = collectProjectDeployedJars(request.workspace, dep.project, true);
					jarsRes.missingJars.forEach((m) => missingJarSet.add(m));
					const [webSync, clsMod, jarStats] = await Promise.all([
						syncDirectoryChangedFilesAsync(webRoot, warDir, {
							mode: 'web',
							contextRoot,
						}),
						syncModuleClassesAsync(
							dep.project,
							modFileName,
							path.join(warDir, 'WEB-INF', 'classes'),
							false
						),
						diffCopyJarFilesAsync(jarsRes.jars, path.join(warDir, 'WEB-INF', 'lib')),
					]);
					writeFileIfChanged(
						wlsXmlPath,
						patchWebLogicXmlForDevReload(existingWls, contextRoot)
					);
					copiedWebFiles += webSync.copiedFiles.length;
					copiedJars += jarStats.copied;
					skippedJars += jarStats.skipped;
					return {
						kind: 'war' as const,
						modFileName,
						contextRoot,
						clsMod,
						webMod: {
							projectName: dep.project.name,
							warModuleName: modFileName,
							sourceWebRootDir: webRoot,
							explodedWarDir: warDir,
							contextRoot,
						} satisfies ExplodedWebModuleMapping,
					};
				}
				return undefined;
			})
		);

		for (const item of depResults) {
			if (!item) {
				continue;
			}
			classModules.push(item.clsMod);
			if (item.kind === 'ejb') {
				ejbUris.push(item.modFileName);
				earLevelJars.push(...item.earJars);
				item.missingJars.forEach((m) => missingJarSet.add(m));
			} else {
				webXmlMods.push({ webUri: item.modFileName, contextRoot: item.contextRoot });
				webModules.push(item.webMod);
			}
		}

		const dedupedEarJars = Array.from(new Set(earLevelJars));
		const earJarStats = await diffCopyJarFilesAsync(
			dedupedEarJars,
			path.join(resolvedExploded, 'lib')
		);
		copiedJars += earJarStats.copied;
		skippedJars += earJarStats.skipped;

		const rawManifest =
			findWorkspaceMetaInfFile(request.workspace, 'MANIFEST.MF') ?? 'Manifest-Version: 1.0\r\n';
		writeFileIfChanged(
			path.join(resolvedExploded, 'META-INF', 'MANIFEST.MF'),
			stripManifestApplicationVersion(rawManifest)
		);

		const rawAppXml =
			findWorkspaceMetaInfFile(request.workspace, 'application.xml') ??
			generateApplicationXml({ ejbModules: ejbUris, webModules: webXmlMods });
		writeFileIfChanged(path.join(resolvedExploded, 'META-INF', 'application.xml'), rawAppXml);

		const srcWlsAppXml = findWorkspaceMetaInfFile(request.workspace, 'weblogic-application.xml');
		writeFileIfChanged(
			path.join(resolvedExploded, 'META-INF', 'weblogic-application.xml'),
			patchWebLogicApplicationXmlForFastSwap(srcWlsAppXml, enableFastSwap)
		);
	} else {
		const ownerProject =
			request.project ??
			request.workspace.projects.find((p) => p.name === request.profile.ownerProject);
		if (ownerProject) {
			const rawCtx =
				request.profile.contextRoot ??
				ownerProject.webContextRoot ??
				request.profile.enterpriseAppName ??
				request.profile.name;
			const contextRoot = normalizeContextRoot(rawCtx) || ownerProject.name;
			const webRoot = path.resolve(
				ownerProject.rootDir,
				ownerProject.webContentPaths[0] ?? 'public_html'
			);
			const modFileName = getModuleArchiveFileName(request.profile);
			const jarsRes = collectProjectDeployedJars(request.workspace, ownerProject, true);
			jarsRes.missingJars.forEach((m) => missingJarSet.add(m));

			const [webSync, clsMod, jarStats] = await Promise.all([
				syncDirectoryChangedFilesAsync(webRoot, resolvedExploded, {
					mode: 'web',
					contextRoot,
				}),
				syncModuleClassesAsync(
					ownerProject,
					modFileName,
					path.join(resolvedExploded, 'WEB-INF', 'classes'),
					false
				),
				diffCopyJarFilesAsync(jarsRes.jars, path.join(resolvedExploded, 'WEB-INF', 'lib')),
			]);

			const wlsXmlPath = path.join(resolvedExploded, 'WEB-INF', 'weblogic.xml');
			const srcWlsXml = path.join(webRoot, 'WEB-INF', 'weblogic.xml');
			const existingWls = fs.existsSync(srcWlsXml)
				? fs.readFileSync(srcWlsXml, 'utf8')
				: undefined;
			writeFileIfChanged(wlsXmlPath, patchWebLogicXmlForDevReload(existingWls, contextRoot));

			copiedWebFiles += webSync.copiedFiles.length;
			copiedJars += jarStats.copied;
			skippedJars += jarStats.skipped;
			classModules.push(clsMod);
			webModules.push({
				projectName: ownerProject.name,
				warModuleName: modFileName,
				sourceWebRootDir: webRoot,
				explodedWarDir: resolvedExploded,
				contextRoot,
			});
		}
	}

	const now = Date.now();
	const metadata: ExplodedDeploymentMetadata = {
		version: 1,
		workspaceFilePath: path.resolve(request.workspace.filePath),
		profileName: request.profile.name,
		profileScope: request.profile.scope,
		appName: request.profile.enterpriseAppName || request.profile.name,
		explodedDir: resolvedExploded,
		sourceArchivePath: request.workspace.filePath,
		assemblyMode: 'direct',
		fastSwapEnabled: enableFastSwap,
		createdAt: now,
		lastWebSyncAt: now,
		lastJavaSyncAt: now,
		webModules,
		classModules,
	};
	if (request.domainId) {
		metadata.domainId = request.domainId;
	}

	writeExplodedMetadata(metadata);
	ensureWorkspaceRootGitExclude(request.workspace.rootDir);

	return {
		metadata,
		copiedWebFiles,
		copiedClassFiles,
		removedClassFiles,
		copiedJars,
		skippedJars,
		missingJars: Array.from(missingJarSet),
		classErrors,
	};
}
