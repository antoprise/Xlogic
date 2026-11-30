import * as fs from 'fs';
import * as path from 'path';
import { XMLParser } from 'fast-xml-parser';
import { ensureWorkspaceRootGitExclude } from '../adapter/eclipseProjectGenerator';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../models/jdeveloperModel';
import { extractZipToDirectory } from '../zip/jarEntryReader';
import { normalizeContextRoot } from './webRunTargetResolver';

export const EXPLODED_META_FILENAME = '.jdev-exploded-meta.json';

export interface ExplodedWebModuleMapping {
	projectName: string;
	warModuleName: string;
	sourceWebRootDir: string;
	explodedWarDir: string;
	contextRoot: string;
}

export interface ExplodedClassModuleMapping {
	projectName: string;
	moduleName: string;
	sourceClassesDir: string;
	explodedClassesDir: string;
}

export interface ExplodedDeploymentMetadata {
	version: 1;
	workspaceFilePath: string;
	profileName: string;
	profileScope: 'application' | 'project';
	appName: string;
	explodedDir: string;
	sourceArchivePath: string;
	domainId?: string;
	createdAt: number;
	lastWebSyncAt: number;
	lastJavaSyncAt: number;
	webModules: ExplodedWebModuleMapping[];
	classModules: ExplodedClassModuleMapping[];
}

export interface ApplicationXmlModules {
	ejbModules: string[];
	webModules: Array<{ webUri: string; contextRoot?: string }>;
}

export interface PrepareExplodedDeploymentRequest {
	archivePath: string;
	explodedDir: string;
	workspace: JDeveloperWorkspace;
	profile: JDeveloperDeploymentProfile;
	project?: JDeveloperProject;
	domainId?: string;
}

export type WebAssetChangeKind = 'hotAsset' | 'descriptorRequiresRedeploy' | 'ignored';

export interface SyncDirectoryResult {
	copiedFiles: string[];
	descriptorFiles: string[];
	skippedCount: number;
}

const APP_XML_PARSER = new XMLParser({
	ignoreAttributes: true,
	parseTagValue: false,
	trimValues: true,
	isArray: (tagName: string): boolean => tagName === 'module',
});

// Exact official WebLogic 12.2.1.4 XSD element sequences for <jsp-descriptor> and <container-descriptor>
const JSP_DESCRIPTOR_BEFORE_PAGE_CHECK = ['keepgenerated', 'package-prefix', 'super-class'];
const JSP_DESCRIPTOR_AFTER_DEBUG = [
	'compress-html-template',
	'optimize-java-expression',
	'resource-provider-class',
	'strict-stale-check',
	'strict-jsp-document-validation',
	'expression-interceptor',
	'el-2.2-backward-compatible',
	'compiler-source-vm',
	'compiler-target-vm',
];
const CONTAINER_DESCRIPTOR_BEFORE_RESOURCE_RELOAD = [
	'referer-validation',
	'check-auth-on-forward',
	'filter-dispatched-requests-enabled',
	'redirect-content-type',
	'redirect-content',
	'redirect-with-absolute-url',
	'index-directory-enabled',
	'index-directory-sort-by',
	'servlet-reload-check-secs',
];

const DESCRIPTOR_PATTERNS: readonly RegExp[] = [
	/^WEB-INF\/web\.xml$/i,
	/^WEB-INF\/weblogic\.xml$/i,
	/^WEB-INF\/struts-config[^/]*\.xml$/i,
	/^WEB-INF\/faces-config[^/]*\.xml$/i,
	/^WEB-INF\/tiles[^/]*\.xml$/i,
	/^WEB-INF\/ejb-jar\.xml$/i,
	/^WEB-INF\/trinidad-config\.xml$/i,
	/^WEB-INF\/adfc-config\.xml$/i,
	/^META-INF\/application\.xml$/i,
	/^META-INF\/weblogic-application\.xml$/i,
	/^META-INF\/persistence\.xml$/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getExplodedAppDir(workspaceRootDir: string, profileName: string): string {
	const safeName = profileName.trim().replace(/[^A-Za-z0-9._-]/g, '_') || 'default';
	return path.resolve(workspaceRootDir, '.jdev-vscode', 'exploded', safeName);
}

/**
 * Removes `Weblogic-Application-Version` from an exploded copy's MANIFEST.MF
 * so Fast Dev `-nostage` deployment does not collide with side-by-side versioned EAR archives.
 */
export function stripManifestApplicationVersion(manifestText: string): string {
	const eol = manifestText.includes('\r\n') ? '\r\n' : '\n';
	const lines = manifestText.split(/\r?\n/);
	const kept: string[] = [];
	let skippingContinuation = false;

	for (const line of lines) {
		if (skippingContinuation) {
			if (line.startsWith(' ')) {
				continue;
			}
			skippingContinuation = false;
		}
		if (/^Weblogic-Application-Version\s*:/i.test(line)) {
			skippingContinuation = true;
			continue;
		}
		kept.push(line);
	}

	const joined = kept.join(eol).replace(/(?:\r?\n)+$/, '');
	return joined.length > 0 ? `${joined}${eol}` : '';
}

function insertChildInXsdSequence(
	blockContent: string,
	openTag: string,
	closeTag: string,
	precedingElementNames: readonly string[],
	followingElementNames: readonly string[] | undefined,
	elementXml: string
): string {
	const openMatch = new RegExp(`<${openTag}\\b[^>]*>`, 'i').exec(blockContent);
	const closeIdx = blockContent.toLowerCase().lastIndexOf(`</${closeTag.toLowerCase()}>`);
	if (!openMatch || closeIdx < 0) {
		return blockContent;
	}

	const bodyStart = openMatch.index + openMatch[0].length;
	const body = blockContent.slice(bodyStart, closeIdx);

	let insertOffset = 0;
	for (const name of precedingElementNames) {
		const re = new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>|<${name}\\b[^>]*\\/>`, 'gi');
		let match: RegExpExecArray | null;
		while ((match = re.exec(body)) !== null) {
			const end = match.index + match[0].length;
			if (end > insertOffset) {
				insertOffset = end;
			}
		}
	}

	if (insertOffset === 0 && followingElementNames) {
		let earliestFollowing = body.length;
		for (const name of followingElementNames) {
			const re = new RegExp(`<${name}\\b`, 'i');
			const match = re.exec(body);
			if (match && match.index < earliestFollowing) {
				earliestFollowing = match.index;
			}
		}
		insertOffset = earliestFollowing;
	}

	const before = body.slice(0, insertOffset);
	const after = body.slice(insertOffset);
	const patchedBody = `${before}\n        ${elementXml}${after.startsWith('\n') ? after : `\n    ${after}`}`;
	return `${blockContent.slice(0, bodyStart)}${patchedBody}${blockContent.slice(closeIdx)}`;
}

/**
 * Generates or patches an exploded WAR's `WEB-INF/weblogic.xml` strictly respecting
 * WebLogic 12.2.1.4 XSD element ordering (`jsp-descriptorType` & `container-descriptorType`)
 * so JSP and static asset edits reload within 1 second.
 * NEVER call on tracked source files — only on the exploded copy.
 */
export function patchWebLogicXmlForDevReload(
	existingXml?: string,
	contextRoot?: string
): string {
	const cleanContextRoot = normalizeContextRoot(contextRoot);

	if (!existingXml || existingXml.trim().length === 0) {
		const lines = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<weblogic-web-app xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
			'                  xsi:schemaLocation="http://xmlns.oracle.com/weblogic/weblogic-web-app http://xmlns.oracle.com/weblogic/weblogic-web-app/1.7/weblogic-web-app.xsd"',
			'                  xmlns="http://xmlns.oracle.com/weblogic/weblogic-web-app">',
			'    <jsp-descriptor>',
			'        <page-check-seconds>1</page-check-seconds>',
			'        <debug>true</debug>',
			'    </jsp-descriptor>',
			'    <container-descriptor>',
			'        <resource-reload-check-secs>1</resource-reload-check-secs>',
			'    </container-descriptor>',
		];
		if (cleanContextRoot.length > 0) {
			lines.push(`    <context-root>${cleanContextRoot}</context-root>`);
		}
		lines.push('</weblogic-web-app>', '');
		return lines.join('\n');
	}

	let result = existingXml;
	if (!/<\/weblogic-web-app>/i.test(result)) {
		result = result.replace(
			/<weblogic-web-app(\b[^>]*?)\s*\/>/i,
			'<weblogic-web-app$1>\n</weblogic-web-app>'
		);
	}
	if (!/<\/weblogic-web-app>/i.test(result)) {
		return patchWebLogicXmlForDevReload(undefined, cleanContextRoot);
	}

	const jspRegex = /<jsp-descriptor\b[^>]*>[\s\S]*?<\/jsp-descriptor>/i;
	const jspMatch = jspRegex.exec(result);
	if (jspMatch) {
		let jspBlock = jspMatch[0];
		if (/<page-check-seconds\b[^>]*>[\s\S]*?<\/page-check-seconds>/i.test(jspBlock)) {
			jspBlock = jspBlock.replace(
				/<page-check-seconds\b[^>]*>[\s\S]*?<\/page-check-seconds>/i,
				'<page-check-seconds>1</page-check-seconds>'
			);
		} else {
			jspBlock = insertChildInXsdSequence(
				jspBlock,
				'jsp-descriptor',
				'jsp-descriptor',
				JSP_DESCRIPTOR_BEFORE_PAGE_CHECK,
				undefined,
				'<page-check-seconds>1</page-check-seconds>'
			);
		}

		if (!/<debug\b[^>]*>[\s\S]*?<\/debug>/i.test(jspBlock)) {
			jspBlock = insertChildInXsdSequence(
				jspBlock,
				'jsp-descriptor',
				'jsp-descriptor',
				[],
				JSP_DESCRIPTOR_AFTER_DEBUG,
				'<debug>true</debug>'
			);
		}
		result = `${result.slice(0, jspMatch.index)}${jspBlock}${result.slice(jspMatch.index + jspMatch[0].length)}`;
	} else {
		const jspFragment = [
			'    <jsp-descriptor>',
			'        <page-check-seconds>1</page-check-seconds>',
			'        <debug>true</debug>',
			'    </jsp-descriptor>',
		].join('\n');
		result = result.replace(/<\/weblogic-web-app>/i, `${jspFragment}\n</weblogic-web-app>`);
	}

	const containerRegex = /<container-descriptor\b[^>]*>[\s\S]*?<\/container-descriptor>/i;
	const containerMatch = containerRegex.exec(result);
	if (containerMatch) {
		let containerBlock = containerMatch[0];
		if (
			/<resource-reload-check-secs\b[^>]*>[\s\S]*?<\/resource-reload-check-secs>/i.test(
				containerBlock
			)
		) {
			containerBlock = containerBlock.replace(
				/<resource-reload-check-secs\b[^>]*>[\s\S]*?<\/resource-reload-check-secs>/i,
				'<resource-reload-check-secs>1</resource-reload-check-secs>'
			);
		} else {
			containerBlock = insertChildInXsdSequence(
				containerBlock,
				'container-descriptor',
				'container-descriptor',
				CONTAINER_DESCRIPTOR_BEFORE_RESOURCE_RELOAD,
				undefined,
				'<resource-reload-check-secs>1</resource-reload-check-secs>'
			);
		}
		result = `${result.slice(0, containerMatch.index)}${containerBlock}${result.slice(containerMatch.index + containerMatch[0].length)}`;
	} else {
		const containerFragment = [
			'    <container-descriptor>',
			'        <resource-reload-check-secs>1</resource-reload-check-secs>',
			'    </container-descriptor>',
		].join('\n');
		result = result.replace(
			/<\/weblogic-web-app>/i,
			`${containerFragment}\n</weblogic-web-app>`
		);
	}

	return result;
}

export function parseApplicationXmlModules(xmlContent: string): ApplicationXmlModules {
	const ejbModules: string[] = [];
	const webModules: Array<{ webUri: string; contextRoot?: string }> = [];

	const parsed: unknown = APP_XML_PARSER.parse(xmlContent);
	if (!isRecord(parsed) || !isRecord(parsed.application)) {
		return { ejbModules, webModules };
	}

	const rawModules = parsed.application.module;
	if (!Array.isArray(rawModules)) {
		return { ejbModules, webModules };
	}

	for (const mod of rawModules) {
		if (!isRecord(mod)) {
			continue;
		}
		if (typeof mod.ejb === 'string' && mod.ejb.trim().length > 0) {
			ejbModules.push(mod.ejb.trim());
		}
		if (isRecord(mod.web)) {
			const webUri = typeof mod.web['web-uri'] === 'string' ? mod.web['web-uri'].trim() : '';
			const contextRoot =
				typeof mod.web['context-root'] === 'string'
					? normalizeContextRoot(mod.web['context-root'])
					: undefined;
			if (webUri.length > 0) {
				webModules.push(contextRoot ? { webUri, contextRoot } : { webUri });
			}
		}
	}

	return { ejbModules, webModules };
}

function explodeNestedArchiveInPlace(archiveFilePath: string): void {
	if (!fs.existsSync(archiveFilePath) || !fs.statSync(archiveFilePath).isFile()) {
		return;
	}
	const tempArchivePath = `${archiveFilePath}.unpacking.tmp`;
	fs.renameSync(archiveFilePath, tempArchivePath);
	try {
		extractZipToDirectory(tempArchivePath, archiveFilePath);
	} finally {
		if (fs.existsSync(tempArchivePath)) {
			fs.rmSync(tempArchivePath, { force: true });
		}
	}
}

function applyExplodedWarWebLogicXmlPatch(warDir: string, contextRoot?: string): void {
	const webInfDir = path.join(warDir, 'WEB-INF');
	fs.mkdirSync(webInfDir, { recursive: true });
	const wlsXmlPath = path.join(webInfDir, 'weblogic.xml');
	const existing = fs.existsSync(wlsXmlPath) ? fs.readFileSync(wlsXmlPath, 'utf8') : undefined;
	const patched = patchWebLogicXmlForDevReload(existing, contextRoot);
	fs.writeFileSync(wlsXmlPath, patched, 'utf8');
}

function findProjectForModuleArchive(
	workspace: JDeveloperWorkspace,
	earProfile: JDeveloperDeploymentProfile,
	moduleArchiveName: string
): { project: JDeveloperProject; profile?: JDeveloperDeploymentProfile } | undefined {
	const targetLower = moduleArchiveName.toLowerCase();

	if (earProfile.dependencies) {
		for (const dep of earProfile.dependencies) {
			const resolvedDepJpr = path.resolve(workspace.rootDir, dep.ownerProjectPath);
			const proj = workspace.projects.find(
				(candidate) => normalizePathKey(candidate.filePath) === normalizePathKey(resolvedDepJpr)
			);
			if (!proj) {
				continue;
			}
			const depProfile = proj.deploymentProfiles.find((p) => p.name === dep.profileName);
			if (!depProfile) {
				continue;
			}
			const expectedFileName = depProfile.archivePath
				? path.basename(depProfile.archivePath).toLowerCase()
				: `${depProfile.name.toLowerCase()}.${depProfile.profileType === 'war' ? 'war' : 'jar'}`;
			if (expectedFileName === targetLower) {
				return { project: proj, profile: depProfile };
			}
		}
	}

	for (const proj of workspace.projects) {
		for (const p of proj.deploymentProfiles) {
			const base = p.archivePath ? path.basename(p.archivePath).toLowerCase() : '';
			if (base === targetLower) {
				return { project: proj, profile: p };
			}
		}
	}

	return undefined;
}

function resolveProjectWebRootDir(project: JDeveloperProject): string {
	const rawWebRoot = project.webContentPaths[0] ?? 'public_html';
	return path.resolve(project.rootDir, rawWebRoot);
}

function resolveProjectClassesDir(project: JDeveloperProject): string {
	const rawOut = project.outputPath ?? 'classes';
	return path.resolve(project.rootDir, rawOut);
}

export function prepareExplodedDeployment(
	request: PrepareExplodedDeploymentRequest
): ExplodedDeploymentMetadata {
	const resolvedArchive = path.resolve(request.archivePath);
	const resolvedExploded = path.resolve(request.explodedDir);

	if (!fs.existsSync(resolvedArchive)) {
		throw new Error(`Archive not found for exploded extraction: ${resolvedArchive}`);
	}

	extractZipToDirectory(resolvedArchive, resolvedExploded);

	const webModules: ExplodedWebModuleMapping[] = [];
	const classModules: ExplodedClassModuleMapping[] = [];

	if (request.profile.profileType === 'ear') {
		const manifestPath = path.join(resolvedExploded, 'META-INF', 'MANIFEST.MF');
		if (fs.existsSync(manifestPath)) {
			const rawManifest = fs.readFileSync(manifestPath, 'utf8');
			const stripped = stripManifestApplicationVersion(rawManifest);
			if (stripped !== rawManifest) {
				fs.writeFileSync(manifestPath, stripped, 'utf8');
			}
		}

		const appXmlPath = path.join(resolvedExploded, 'META-INF', 'application.xml');
		const appModules = fs.existsSync(appXmlPath)
			? parseApplicationXmlModules(fs.readFileSync(appXmlPath, 'utf8'))
			: { ejbModules: [], webModules: [] };

		for (const ejbUri of appModules.ejbModules) {
			const ejbPath = path.join(resolvedExploded, ejbUri);
			explodeNestedArchiveInPlace(ejbPath);
			const owner = findProjectForModuleArchive(request.workspace, request.profile, ejbUri);
			if (owner) {
				classModules.push({
					projectName: owner.project.name,
					moduleName: ejbUri,
					sourceClassesDir: resolveProjectClassesDir(owner.project),
					explodedClassesDir: ejbPath,
				});
			}
		}

		for (const webMod of appModules.webModules) {
			const warPath = path.join(resolvedExploded, webMod.webUri);
			explodeNestedArchiveInPlace(warPath);
			applyExplodedWarWebLogicXmlPatch(warPath, webMod.contextRoot);

			const owner = findProjectForModuleArchive(
				request.workspace,
				request.profile,
				webMod.webUri
			);
			if (owner) {
				const effectiveContextRoot =
					webMod.contextRoot ??
					normalizeContextRoot(
						owner.profile?.contextRoot ?? owner.project.webContextRoot ?? owner.project.name
					);
				webModules.push({
					projectName: owner.project.name,
					warModuleName: webMod.webUri,
					sourceWebRootDir: resolveProjectWebRootDir(owner.project),
					explodedWarDir: warPath,
					contextRoot: effectiveContextRoot,
				});
				classModules.push({
					projectName: owner.project.name,
					moduleName: webMod.webUri,
					sourceClassesDir: resolveProjectClassesDir(owner.project),
					explodedClassesDir: path.join(warPath, 'WEB-INF', 'classes'),
				});
			}
		}
	} else {
		const ownerProject =
			request.project ??
			request.workspace.projects.find((p) => p.name === request.profile.ownerProject);
		const contextRoot = normalizeContextRoot(
			request.profile.contextRoot ??
				ownerProject?.webContextRoot ??
				request.profile.enterpriseAppName ??
				request.profile.name
		);
		applyExplodedWarWebLogicXmlPatch(resolvedExploded, contextRoot);

		if (ownerProject) {
			webModules.push({
				projectName: ownerProject.name,
				warModuleName: path.basename(resolvedArchive),
				sourceWebRootDir: resolveProjectWebRootDir(ownerProject),
				explodedWarDir: resolvedExploded,
				contextRoot,
			});
			classModules.push({
				projectName: ownerProject.name,
				moduleName: path.basename(resolvedArchive),
				sourceClassesDir: resolveProjectClassesDir(ownerProject),
				explodedClassesDir: path.join(resolvedExploded, 'WEB-INF', 'classes'),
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
		sourceArchivePath: resolvedArchive,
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
	return metadata;
}

export function writeExplodedMetadata(metadata: ExplodedDeploymentMetadata): void {
	const metaPath = path.join(metadata.explodedDir, EXPLODED_META_FILENAME);
	fs.mkdirSync(metadata.explodedDir, { recursive: true });
	fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2), 'utf8');
}

export function readExplodedMetadata(explodedDir: string): ExplodedDeploymentMetadata | undefined {
	const metaPath = path.join(path.resolve(explodedDir), EXPLODED_META_FILENAME);
	if (!fs.existsSync(metaPath)) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(
			fs.readFileSync(metaPath, 'utf8')
		) as Partial<ExplodedDeploymentMetadata>;
		if (
			parsed.version !== 1 ||
			typeof parsed.explodedDir !== 'string' ||
			typeof parsed.appName !== 'string' ||
			!Array.isArray(parsed.webModules) ||
			!Array.isArray(parsed.classModules)
		) {
			return undefined;
		}
		return parsed as ExplodedDeploymentMetadata;
	} catch {
		return undefined;
	}
}

export function classifyWebAssetChange(relativeWebPath: string): WebAssetChangeKind {
	const normalized = relativeWebPath.replace(/\\/g, '/').replace(/^\/+/, '');
	if (normalized.length === 0) {
		return 'ignored';
	}

	const segments = normalized.split('/');
	const fileName = segments[segments.length - 1];
	if (
		segments.some((seg) => seg === '.git' || seg === '.svn' || seg === '.data') ||
		fileName === '.DS_Store' ||
		fileName === 'Thumbs.db' ||
		/\.(?:bak|tmp|swp|orig)$/i.test(fileName) ||
		fileName.startsWith('~') ||
		/^WEB-INF\/(?:classes|lib)\//i.test(normalized)
	) {
		return 'ignored';
	}

	if (DESCRIPTOR_PATTERNS.some((pattern) => pattern.test(normalized))) {
		return 'descriptorRequiresRedeploy';
	}

	return 'hotAsset';
}

export function syncSingleWebAssetFile(
	sourceFilePath: string,
	destFilePath: string,
	relativeWebPath: string,
	contextRoot?: string
): WebAssetChangeKind {
	const kind = classifyWebAssetChange(relativeWebPath);
	if (kind === 'ignored' || !fs.existsSync(sourceFilePath)) {
		return 'ignored';
	}

	fs.mkdirSync(path.dirname(destFilePath), { recursive: true });

	if (/^WEB-INF\/weblogic\.xml$/i.test(relativeWebPath.replace(/\\/g, '/'))) {
		const raw = fs.readFileSync(sourceFilePath, 'utf8');
		const patched = patchWebLogicXmlForDevReload(raw, contextRoot);
		fs.writeFileSync(destFilePath, patched, 'utf8');
		return 'descriptorRequiresRedeploy';
	}

	fs.copyFileSync(sourceFilePath, destFilePath);
	const now = new Date();
	try {
		fs.utimesSync(destFilePath, now, now);
	} catch {
		// Ignore utimes error if unsupported
	}
	return kind;
}

export function syncDirectoryChangedFiles(
	srcDir: string,
	destDir: string,
	options?: {
		mode: 'web' | 'classes';
		contextRoot?: string;
	}
): SyncDirectoryResult {
	const copiedFiles: string[] = [];
	const descriptorFiles: string[] = [];
	let skippedCount = 0;

	if (!fs.existsSync(srcDir)) {
		return { copiedFiles, descriptorFiles, skippedCount };
	}

	const mode = options?.mode ?? 'web';

	const walk = (currentSrc: string, relBase: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(currentSrc, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (
				entry.name === '.data' ||
				entry.name === '.wlsjsps' ||
				entry.name === '.git' ||
				entry.name === '.svn'
			) {
				continue;
			}
			const srcChild = path.join(currentSrc, entry.name);
			const relChild = relBase ? `${relBase}/${entry.name}` : entry.name;
			const destChild = path.join(destDir, ...relChild.split('/'));

			if (entry.isDirectory()) {
				walk(srcChild, relChild);
				continue;
			}
			if (!entry.isFile()) {
				continue;
			}

			if (mode === 'web') {
				const kind = classifyWebAssetChange(relChild);
				if (kind === 'ignored') {
					skippedCount++;
					continue;
				}
				if (!needsCopy(srcChild, destChild)) {
					skippedCount++;
					continue;
				}
				const applied = syncSingleWebAssetFile(srcChild, destChild, relChild, options?.contextRoot);
				if (applied === 'descriptorRequiresRedeploy') {
					descriptorFiles.push(relChild);
				} else if (applied === 'hotAsset') {
					copiedFiles.push(relChild);
				}
			} else {
				if (!needsCopy(srcChild, destChild)) {
					skippedCount++;
					continue;
				}
				fs.mkdirSync(path.dirname(destChild), { recursive: true });
				fs.copyFileSync(srcChild, destChild);
				copiedFiles.push(relChild);
			}
		}
	};

	walk(srcDir, '');
	return { copiedFiles, descriptorFiles, skippedCount };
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

export function hasJavaFilesModifiedSince(
	workspace: JDeveloperWorkspace,
	sinceMs: number
): boolean {
	const checkDir = (dirPath: string): boolean => {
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
				if (checkDir(full)) {
					return true;
				}
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.java')) {
				try {
					if (fs.statSync(full).mtimeMs > sinceMs) {
						return true;
					}
				} catch {
					// Ignore unreadable file
				}
			}
		}
		return false;
	};

	for (const project of workspace.projects) {
		for (const srcPath of project.sourcePaths) {
			const resolvedSrc = path.resolve(project.rootDir, srcPath);
			if (checkDir(resolvedSrc)) {
				return true;
			}
		}
	}
	return false;
}

export async function removeDirectoryWithRetry(
	dirPath: string,
	retries = 3,
	delayMs = 600
): Promise<{ removed: boolean; lockedError?: string }> {
	if (!fs.existsSync(dirPath)) {
		return { removed: true };
	}

	let lastError: unknown;
	for (let attempt = 1; attempt <= retries; attempt++) {
		try {
			await fs.promises.rm(dirPath, { recursive: true, force: true });
			return { removed: true };
		} catch (error) {
			lastError = error;
			const code =
				typeof error === 'object' && error !== null && 'code' in error
					? String((error as { code?: unknown }).code)
					: '';
			if (attempt < retries && (code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY')) {
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				continue;
			}
			break;
		}
	}

	const message = lastError instanceof Error ? lastError.message : String(lastError);
	return { removed: false, lockedError: message };
}
