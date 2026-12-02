import * as fs from 'fs';
import * as path from 'path';
import {
	isExistingDirectory,
	normalizeJprSourcePaths,
} from '../adapter/sourceRootHelper';
import {
	JDeveloperLibraryRef,
	JDeveloperProject,
	JDeveloperProjectDependency,
} from '../models/jdeveloperModel';
import {
	getHash,
	getHashes,
	getList,
	getStrings,
	getUrl,
	getUrlPaths,
	getValue,
	isRecord,
	JdevHashNode,
	normalizeJdevUrlPath,
	parseDeploymentProfiles,
	parseJdevXml,
} from '../xml/jdevXmlHelper';

export interface ParseOptions {
	checkFileSystem?: boolean;
}

interface InternalLibraryDef {
	deployedByDefault?: boolean;
	classPaths: string[];
}

function appendUniqueStrings(target: string[], additions: readonly string[]): void {
	const existing = new Set(target);
	for (const item of additions) {
		if (!existing.has(item)) {
			existing.add(item);
			target.push(item);
		}
	}
}

function parseLibraries(
	projectRoot: JdevHashNode,
	warnings: string[]
): {
	libraries: JDeveloperLibraryRef[];
	jdkReference?: { idPath?: string; version?: string };
} {
	const jProjectLibs = getHash(projectRoot, 'oracle.jdevimpl.config.JProjectLibraries');
	if (!jProjectLibs) {
		return { libraries: [] };
	}

	const jdkHash = getHash(jProjectLibs, 'jdkReference');
	const jdkIdPath = jdkHash ? getUrl(jdkHash, 'id')?.['@_path'] : undefined;
	const jdkVersion = jdkHash ? getValue(jdkHash, 'jdkVersion') : undefined;
	const jdkReference = jdkIdPath || jdkVersion
		? { idPath: jdkIdPath, version: jdkVersion }
		: undefined;

	const internalDefs = new Map<string, InternalLibraryDef>();
	const libDefsList = getList(getHash(jProjectLibs, 'internalDefinitions'), 'libraryDefinitions');
	for (const defHash of getHashes(libDefsList)) {
		const id = getValue(defHash, 'id');
		if (!id) {
			continue;
		}
		const deployedByDefaultRaw = getValue(defHash, 'deployedByDefault');
		const deployedByDefault =
			deployedByDefaultRaw === undefined ? undefined : deployedByDefaultRaw === 'true';
		const rawClassPaths = getUrlPaths(getList(defHash, 'classPath'))
			.map(normalizeJdevUrlPath)
			.filter((cp) => cp.length > 0);
		const existingDef = internalDefs.get(id);
		if (existingDef) {
			appendUniqueStrings(existingDef.classPaths, rawClassPaths);
			if (deployedByDefault !== undefined) {
				existingDef.deployedByDefault = Boolean(existingDef.deployedByDefault || deployedByDefault);
			}
		} else {
			const classPaths: string[] = [];
			appendUniqueStrings(classPaths, rawClassPaths);
			internalDefs.set(id, { deployedByDefault, classPaths });
		}
	}

	const exportedIds = new Set<string>();
	for (const refHash of getHashes(getList(jProjectLibs, 'exportedReferences'))) {
		const id = getValue(refHash, 'id');
		const isJdk = getValue(refHash, 'isJDK') === 'true';
		if (id && !isJdk) {
			exportedIds.add(id);
		}
	}

	const dedupedById = new Map<string, JDeveloperLibraryRef>();
	const warnDupOnce = new Set<string>();

	const upsertLibraryRef = (id: string, isExported: boolean): void => {
		const internalDef = internalDefs.get(id);
		const existing = dedupedById.get(id);

		if (existing) {
			if (!warnDupOnce.has(id)) {
				warnDupOnce.add(id);
				warnings.push(`Duplicate library reference "${id}" deduplicated.`);
			}
			existing.exported = existing.exported || isExported;
			if (internalDef) {
				existing.kind = 'internal';
				if (existing.deployedByDefault === undefined) {
					existing.deployedByDefault = internalDef.deployedByDefault;
				}
				appendUniqueStrings(existing.classPaths, internalDef.classPaths);
			}
			return;
		}

		const lib: JDeveloperLibraryRef = {
			id,
			kind: internalDef ? 'internal' : 'named',
			exported: isExported,
			classPaths: internalDef ? [...internalDef.classPaths] : [],
		};
		if (internalDef?.deployedByDefault !== undefined) {
			lib.deployedByDefault = internalDef.deployedByDefault;
		}
		dedupedById.set(id, lib);
	};

	for (const refHash of getHashes(getList(jProjectLibs, 'libraryReferences'))) {
		const id = getValue(refHash, 'id');
		const isJdk = getValue(refHash, 'isJDK') === 'true';
		if (!id || isJdk) {
			continue;
		}
		upsertLibraryRef(id, exportedIds.has(id));
	}

	for (const exportedId of exportedIds) {
		if (!dedupedById.has(exportedId)) {
			upsertLibraryRef(exportedId, true);
		}
	}

	return {
		libraries: Array.from(dedupedById.values()),
		jdkReference,
	};
}

function parseProjectDependencies(projectRoot: JdevHashNode): JDeveloperProjectDependency[] {
	const depConfig = getHash(projectRoot, 'oracle.ide.model.DependencyConfiguration');
	const depList = getList(depConfig, 'dependencyList');
	const dependencies: JDeveloperProjectDependency[] = [];

	for (const depHash of getHashes(depList)) {
		const dependable = getHash(depHash, 'dependable');
		const projectPath = dependable ? getUrl(dependable, 'sourceURL')?.['@_path'] : undefined;
		if (!projectPath) {
			continue;
		}

		const dep: JDeveloperProjectDependency = { projectPath };
		const sourceOwnerPath = dependable ? getUrl(dependable, 'sourceOwnerURL')?.['@_path'] : undefined;
		const recognizerId = getValue(depHash, 'recognizerId');
		if (sourceOwnerPath) {
			dep.sourceOwnerPath = sourceOwnerPath;
		}
		if (recognizerId) {
			dep.recognizerId = recognizerId;
		}
		dependencies.push(dep);
	}

	return dependencies;
}

function collectFilesystemWarnings(project: JDeveloperProject): void {
	for (const srcPath of project.sourcePaths) {
		const resolved = path.resolve(project.rootDir, srcPath);
		if (!fs.existsSync(resolved)) {
			project.warnings.push(`Source path not found on disk: ${srcPath}`);
		}
	}

	for (const webPath of project.webContentPaths) {
		const resolved = path.resolve(project.rootDir, webPath);
		if (!fs.existsSync(resolved)) {
			project.warnings.push(`Web content path not found on disk: ${webPath}`);
		}
	}

	for (const lib of project.libraries) {
		if (lib.kind !== 'internal') {
			continue;
		}
		for (const cp of lib.classPaths) {
			const resolved = path.resolve(project.rootDir, cp);
			if (!fs.existsSync(resolved)) {
				project.warnings.push(`Library "${lib.id}" classpath not found: ${cp}`);
			}
		}
	}

	for (const dep of project.projectDependencies) {
		const resolved = path.resolve(project.rootDir, dep.projectPath);
		if (!fs.existsSync(resolved)) {
			project.warnings.push(`Project dependency not found: ${dep.projectPath}`);
		}
	}

	if (project.jdkReference?.idPath && !fs.existsSync(project.jdkReference.idPath)) {
		project.warnings.push(
			`Declared JDK reference (${project.jdkReference.version ?? 'unknown'}) path not found: ${project.jdkReference.idPath}`
		);
	}
}

function parseSourceConfiguration(
	projectRoot: JdevHashNode,
	rootDir: string,
	checkFileSystem: boolean
): { sourcePaths: string[]; sourcePatternFilters: string[] } {
	const rawPaths: string[] = [];
	const rawFilters: string[] = [];

	const pathsConfig = getHash(projectRoot, 'oracle.jdeveloper.model.PathsConfiguration');
	const javaContentSet = getHash(pathsConfig, 'javaContentSet');
	const hasExplicitContentSetUrlList =
		Boolean(getList(javaContentSet, 'url-path')) ||
		Boolean(getList(javaContentSet, 'source-path'));
	rawPaths.push(...getUrlPaths(getList(javaContentSet, 'url-path')));
	rawPaths.push(...getUrlPaths(getList(javaContentSet, 'source-path')));
	rawFilters.push(...getStrings(getList(javaContentSet, 'pattern-filters')));

	for (const constituent of getHashes(getList(javaContentSet, 'constituent-sets'))) {
		rawPaths.push(...getUrlPaths(getList(constituent, 'url-path')));
		rawPaths.push(...getUrlPaths(getList(constituent, 'source-path')));
		rawFilters.push(...getStrings(getList(constituent, 'pattern-filters')));
	}

	const jProjectPaths = getHash(projectRoot, 'oracle.jdevimpl.config.JProjectPaths');
	const legacySourceList = getList(jProjectPaths, 'sourcePath');
	const additionalSourceList = getList(jProjectPaths, 'additionalSourcePath');
	const legacySourceUrl = getUrl(jProjectPaths, 'sourcePath')?.['@_path'];
	rawPaths.push(...getUrlPaths(legacySourceList));
	rawPaths.push(...getUrlPaths(additionalSourceList));
	if (legacySourceUrl) {
		rawPaths.push(legacySourceUrl);
	}

	let sourcePaths = normalizeJprSourcePaths(rawPaths);
	const hasExplicitDeclarations =
		hasExplicitContentSetUrlList ||
		rawPaths.length > 0;
	if (sourcePaths.length === 0) {
		if (checkFileSystem) {
			if (isExistingDirectory(path.join(rootDir, 'src'))) {
				sourcePaths = ['src/'];
			}
		} else if (!hasExplicitDeclarations) {
			sourcePaths = ['src/'];
		}
	}

	const sourcePatternFilters: string[] = [];
	appendUniqueStrings(sourcePatternFilters, rawFilters);
	return { sourcePaths, sourcePatternFilters };
}

export function parseJprContent(
	xmlContent: string,
	filePath: string,
	options?: ParseOptions
): JDeveloperProject {
	const parsed = parseJdevXml(xmlContent);
	const rawProject = parsed['jpr:project'];
	if (!isRecord(rawProject)) {
		throw new Error(`Not a valid JDeveloper .jpr file (missing <jpr:project> root): ${filePath}`);
	}

	const projectRoot = rawProject as JdevHashNode;
	const resolvedPath = path.resolve(filePath);
	const rootDir = path.dirname(resolvedPath);
	const name = path.basename(resolvedPath, path.extname(resolvedPath));
	const warnings: string[] = [];
	const checkFileSystem = options?.checkFileSystem !== false;

	const techScopeHash = getHash(projectRoot, 'oracle.ide.model.TechnologyScopeConfiguration');
	const technologyScope = getStrings(getList(techScopeHash, 'technologyScope'));

	const { sourcePaths, sourcePatternFilters } = parseSourceConfiguration(
		projectRoot,
		rootDir,
		checkFileSystem
	);

	const j2eeSettings = getHash(projectRoot, 'oracle.jdeveloper.model.J2eeSettings');
	const webContentSet = getHash(j2eeSettings, 'webContentSet');
	const webContentPaths = getUrlPaths(getList(webContentSet, 'url-path'));
	const webAppName = getValue(j2eeSettings, 'j2eeWebAppName');
	const webContextRoot = getValue(j2eeSettings, 'j2eeWebContextRoot');

	const jProjectPaths = getHash(projectRoot, 'oracle.jdevimpl.config.JProjectPaths');
	const outputPath = jProjectPaths ? getUrl(jProjectPaths, 'outputDirectory')?.['@_path'] : undefined;

	const ojcConfig = getHash(projectRoot, 'oracle.jdeveloper.compiler.OjcConfiguration');
	const encoding = ojcConfig ? getValue(ojcConfig, 'internalEncoding') : undefined;

	const { libraries, jdkReference } = parseLibraries(projectRoot, warnings);
	const projectDependencies = parseProjectDependencies(projectRoot);
	const deploymentProfiles = parseDeploymentProfiles(projectRoot, 'project', name);

	const project: JDeveloperProject = {
		name,
		filePath: resolvedPath,
		rootDir,
		technologyScope,
		sourcePaths,
		sourcePatternFilters,
		webContentPaths,
		libraries,
		projectDependencies,
		deploymentProfiles,
		warnings,
	};

	if (webAppName) {
		project.webAppName = webAppName;
	}
	if (webContextRoot) {
		project.webContextRoot = webContextRoot;
	}
	if (outputPath) {
		project.outputPath = outputPath;
	}
	if (encoding) {
		project.encoding = encoding;
	}
	if (jdkReference) {
		project.jdkReference = jdkReference;
	}

	if (checkFileSystem) {
		collectFilesystemWarnings(project);
	}

	return project;
}

export async function parseJprFile(
	filePath: string,
	options?: ParseOptions
): Promise<JDeveloperProject> {
	const xmlContent = await fs.promises.readFile(filePath, 'utf8');
	return parseJprContent(xmlContent, filePath, options);
}
