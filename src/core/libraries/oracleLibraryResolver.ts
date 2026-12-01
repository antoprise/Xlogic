import * as fs from 'fs';
import * as path from 'path';
import { XMLParser } from 'fast-xml-parser';
import { isRecord } from '../xml/jdevXmlHelper';
import {
	jarContainsAnyPackage,
	parseManifestClassPath,
	readJarEntry,
	readJarManifestInfo,
} from '../zip/jarEntryReader';

const MAX_ALIAS_HOPS = 10;
const MAX_UMBRELLA_DEPTH = 5;

export interface ResolvedOracleHomes {
	valid: boolean;
	oracleHome?: string;
	jdevHome?: string;
	weblogicHome?: string;
	error?: string;
}

export interface OracleLibraryDefinition {
	name: string;
	sourceFile: string;
	entries: Array<{
		path: string;
		expandManifest: boolean;
	}>;
	exportedPackages?: ReadonlySet<string>;
}

export interface OracleLibraryResolutionResult {
	jars: string[];
	unresolvedLibraries: string[];
	missingJars: string[];
	skippedOptionalManifestEntries: number;
}

interface OracleLibraryCatalog {
	definitions: Map<string, OracleLibraryDefinition>;
	aliases: Map<string, string>;
}

const libraryFileParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: '@_',
	parseAttributeValue: false,
	parseTagValue: false,
	trimValues: true,
	isArray: (tagName: string): boolean =>
		tagName === 'classpath' || tagName === 'export-specification',
});

const extensionLibrariesParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: '@_',
	parseAttributeValue: false,
	parseTagValue: false,
	trimValues: true,
	isArray: (tagName: string): boolean =>
		tagName === 'library' || tagName === 'alias' || tagName === 'classpath',
});

function normalizeKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDirectory(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

export function resolveOracleHomes(
	jdeveloperHome?: string,
	weblogicHome?: string
): ResolvedOracleHomes {
	const trimmedJdev = (jdeveloperHome ?? '').trim();
	if (trimmedJdev.length === 0) {
		return {
			valid: false,
			error: 'Setting "jdeveloper.jdeveloperHome" is not configured.',
		};
	}

	const candidate = path.resolve(trimmedJdev);
	if (!isDirectory(candidate)) {
		return {
			valid: false,
			error: `JDeveloper home directory does not exist: ${candidate}`,
		};
	}

	let jdevHome: string | undefined;
	let oracleHome: string | undefined;

	if (isDirectory(path.join(candidate, 'jdev', 'extensions'))) {
		jdevHome = candidate;
		oracleHome = path.dirname(candidate);
	} else if (isDirectory(path.join(candidate, 'jdeveloper', 'jdev', 'extensions'))) {
		oracleHome = candidate;
		jdevHome = path.join(candidate, 'jdeveloper');
	} else {
		return {
			valid: false,
			error: `Could not find "jdev/extensions" under "${candidate}". Set "jdeveloper.jdeveloperHome" to your Oracle_Home or jdeveloper directory.`,
		};
	}

	const trimmedWls = (weblogicHome ?? '').trim();
	let resolvedWls: string | undefined;
	if (trimmedWls.length > 0 && isDirectory(path.resolve(trimmedWls))) {
		resolvedWls = path.resolve(trimmedWls);
	} else {
		const siblingWls = path.join(oracleHome, 'wlserver');
		if (isDirectory(siblingWls)) {
			resolvedWls = siblingWls;
		}
	}

	return {
		valid: true,
		oracleHome,
		jdevHome,
		weblogicHome: resolvedWls,
	};
}

function unescapePropertiesValue(value: string): string {
	return value
		.replace(/\\:/g, ':')
		.replace(/\\=/g, '=')
		.replace(/\\\\/g, '\\')
		.trim();
}

function loadMacros(jdevHome: string): Map<string, string> {
	const macros = new Map<string, string>();
	const macrosDir = path.join(jdevHome, 'ide', 'macros');
	if (!isDirectory(macrosDir)) {
		return macros;
	}

	let files: string[];
	try {
		files = fs.readdirSync(macrosDir).filter((f) => f.endsWith('.properties'));
	} catch {
		return macros;
	}

	for (const file of files) {
		const content = fs.readFileSync(path.join(macrosDir, file), 'utf8');
		for (const rawLine of content.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (line.length === 0 || line.startsWith('#') || line.startsWith('!')) {
				continue;
			}
			const sepIndex = line.search(/(?<!\\)[=:]/);
			if (sepIndex <= 0) {
				continue;
			}
			const key = line.slice(0, sepIndex).trim();
			const rawValue = line.slice(sepIndex + 1);
			if (key.length > 0) {
				macros.set(key, unescapePropertiesValue(rawValue));
			}
		}
	}

	return macros;
}

function stripFileProtocol(rawPath: string): string {
	if (/^file:\/\/\/[A-Za-z]:/i.test(rawPath)) {
		return rawPath.slice('file:///'.length);
	}
	if (/^file:\/\//i.test(rawPath)) {
		return rawPath.slice('file://'.length);
	}
	if (/^file:/i.test(rawPath)) {
		return rawPath.slice('file:'.length);
	}
	return rawPath;
}

function resolveClasspathEntry(
	rawEntry: string,
	baseDir: string,
	macros: Map<string, string>
): string | undefined {
	let expanded = rawEntry.trim();
	if (expanded.length === 0) {
		return undefined;
	}

	let missingMacro = false;
	expanded = expanded.replace(/\$\{([^}]+)\}/g, (_match, key: string) => {
		const value = macros.get(key);
		if (value === undefined) {
			missingMacro = true;
			return '';
		}
		return value;
	});

	if (missingMacro) {
		return undefined;
	}

	const stripped = stripFileProtocol(expanded.trim());
	if (stripped.length === 0) {
		return undefined;
	}

	return path.resolve(baseDir, stripped);
}

function extractClasspathItems(
	rawClasspaths: unknown,
	baseDir: string,
	macros: Map<string, string>
): Array<{ path: string; expandManifest: boolean }> {
	if (!Array.isArray(rawClasspaths)) {
		return [];
	}

	const entries: Array<{ path: string; expandManifest: boolean }> = [];
	for (const node of rawClasspaths) {
		let rawText: string | undefined;
		let expandManifest = true;

		if (typeof node === 'string') {
			rawText = node;
		} else if (isRecord(node)) {
			const textVal = node['#text'];
			if (typeof textVal === 'string') {
				rawText = textVal;
			}
			if (node['@_manifest'] === 'false') {
				expandManifest = false;
			}
		}

		if (!rawText) {
			continue;
		}

		const resolved = resolveClasspathEntry(rawText, baseDir, macros);
		if (resolved) {
			entries.push({ path: resolved, expandManifest });
		}
	}

	return entries;
}

function collectProductClusterLibraryDirs(
	oracleHome: string,
	weblogicHome?: string
): string[] {
	const dirs = new Set<string>();
	const addIfExists = (dirPath: string): void => {
		if (isDirectory(dirPath)) {
			dirs.add(path.resolve(dirPath));
		}
	};

	try {
		for (const entry of fs.readdirSync(oracleHome, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				addIfExists(path.join(oracleHome, entry.name, 'plugins', 'jdeveloper', 'libraries'));
			}
		}
	} catch {
		// Ignore unreadable Oracle_Home directory
	}

	if (weblogicHome) {
		addIfExists(path.join(weblogicHome, 'plugins', 'jdeveloper', 'libraries'));
	}

	return Array.from(dirs);
}

function collectExtensionJarDirs(oracleHome: string, jdevHome: string): string[] {
	const dirs = new Set<string>();
	const addIfExists = (dirPath: string): void => {
		if (isDirectory(dirPath)) {
			dirs.add(path.resolve(dirPath));
		}
	};

	addIfExists(path.join(jdevHome, 'jdev', 'extensions'));
	addIfExists(path.join(jdevHome, 'ide', 'extensions'));

	try {
		for (const entry of fs.readdirSync(oracleHome, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				addIfExists(path.join(oracleHome, entry.name, 'plugins', 'jdeveloper', 'extensions'));
			}
		}
	} catch {
		// Ignore unreadable Oracle_Home directory
	}

	return Array.from(dirs);
}

function loadExportedPackages(
	rawSpecs: unknown,
	libDir: string
): ReadonlySet<string> | undefined {
	if (!Array.isArray(rawSpecs) || rawSpecs.length === 0) {
		return undefined;
	}

	const packages = new Set<string>();
	for (const spec of rawSpecs) {
		let specName: string | undefined;
		if (typeof spec === 'string') {
			specName = spec.trim();
		} else if (isRecord(spec) && typeof spec['#text'] === 'string') {
			specName = spec['#text'].trim();
		}
		if (!specName) {
			continue;
		}

		const exportsPath = path.resolve(libDir, specName);
		if (!fs.existsSync(exportsPath)) {
			continue;
		}

		try {
			const content = fs.readFileSync(exportsPath, 'utf8');
			for (const match of content.matchAll(/<package\s+name="([^"]+)"/g)) {
				const pkgName = match[1].trim();
				if (pkgName.length > 0) {
					packages.add(`${pkgName.replace(/\./g, '/')}/`);
				}
			}
		} catch {
			// Skip unreadable .exports files non-fatally
		}
	}

	return packages.size > 0 ? packages : undefined;
}

function parseLibraryFiles(
	libDirs: readonly string[],
	macros: Map<string, string>,
	definitions: Map<string, OracleLibraryDefinition>
): void {
	for (const libDir of libDirs) {
		let files: string[];
		try {
			files = fs.readdirSync(libDir).filter((f) => f.endsWith('.library'));
		} catch {
			continue;
		}

		for (const file of files) {
			const filePath = path.join(libDir, file);
			try {
				const xml = fs.readFileSync(filePath, 'utf8');
				const parsed: unknown = libraryFileParser.parse(xml);
				if (!isRecord(parsed) || !isRecord(parsed.library)) {
					continue;
				}
				const libNode = parsed.library;
				const name = typeof libNode['@_name'] === 'string' ? libNode['@_name'].trim() : '';
				if (!name) {
					continue;
				}
				const entries = extractClasspathItems(libNode.classpath, libDir, macros);
				if (entries.length > 0 && !definitions.has(name)) {
					const exportedPackages = loadExportedPackages(
						libNode['export-specification'],
						libDir
					);
					definitions.set(name, { name, sourceFile: filePath, entries, exportedPackages });
				}
			} catch {
				// Skip malformed .library files non-fatally
			}
		}
	}
}

function parseExtensionJars(
	extDirs: readonly string[],
	macros: Map<string, string>,
	definitions: Map<string, OracleLibraryDefinition>,
	aliases: Map<string, string>
): void {
	for (const extDir of extDirs) {
		let files: string[];
		try {
			files = fs.readdirSync(extDir).filter((f) => f.endsWith('.jar'));
		} catch {
			continue;
		}

		for (const file of files) {
			const jarPath = path.join(extDir, file);
			const xml = readJarEntry(jarPath, 'META-INF/extension.xml');
			if (!xml || !xml.includes('jdev-libraries')) {
				continue;
			}

			const matches = xml.matchAll(/<libraries\b[^>]*jdev-libraries[^>]*>[\s\S]*?<\/libraries>/g);
			for (const match of matches) {
				try {
					const parsed: unknown = extensionLibrariesParser.parse(match[0]);
					if (!isRecord(parsed) || !isRecord(parsed.libraries)) {
						continue;
					}
					const libsNode = parsed.libraries;

					if (Array.isArray(libsNode.alias)) {
						for (const aliasNode of libsNode.alias) {
							if (!isRecord(aliasNode)) {
								continue;
							}
							const from = typeof aliasNode['@_from'] === 'string' ? aliasNode['@_from'].trim() : '';
							const to = typeof aliasNode['@_to'] === 'string' ? aliasNode['@_to'].trim() : '';
							if (from && to && !aliases.has(from)) {
								aliases.set(from, to);
							}
						}
					}

					if (Array.isArray(libsNode.library)) {
						for (const libNode of libsNode.library) {
							if (!isRecord(libNode)) {
								continue;
							}
							const name = typeof libNode['@_name'] === 'string' ? libNode['@_name'].trim() : '';
							if (!name || definitions.has(name)) {
								continue;
							}
							const entries = extractClasspathItems(libNode.classpath, extDir, macros);
							if (entries.length > 0) {
								definitions.set(name, { name, sourceFile: jarPath, entries });
							}
						}
					}
				} catch {
					// Skip malformed <libraries> blocks non-fatally
				}
			}
		}
	}
}

const JERSEY_1X_MODULE_JARS = [
	'com.sun.jersey.jersey-core.jar',
	'com.sun.jersey.jersey-client.jar',
	'com.sun.jersey.jersey-json.jar',
	'com.sun.jersey.contribs.jersey-multipart.jar',
	'com.sun.jersey.contribs.jersey-oauth.oauth-client.jar',
	'com.sun.jersey.contribs.jersey-oauth.oauth-signature.jar',
];

function registerBuiltInOracleLibraries(
	oracleHome: string,
	definitions: Map<string, OracleLibraryDefinition>,
	aliases: Map<string, string>
): void {
	const oracleCommonModulesDir = path.join(oracleHome, 'oracle_common', 'modules');
	if (isDirectory(oracleCommonModulesDir)) {
		const entries = JERSEY_1X_MODULE_JARS
			.map((jarName) => path.join(oracleCommonModulesDir, jarName))
			.filter((jarPath) => fs.existsSync(jarPath))
			.map((jarPath) => ({ path: jarPath, expandManifest: false }));

		if (entries.length > 0) {
			for (const name of [
				'JAX-RS Jersey 1.x',
				'JAX-RS Jersey 1.x Client',
				'JAX-RS Jersey 1.x (Bundled)',
			]) {
				if (!definitions.has(name)) {
					definitions.set(name, {
						name,
						sourceFile: 'built-in:oracle_common/modules',
						entries,
					});
				}
			}
			if (!aliases.has('Jersey 1.x')) {
				aliases.set('Jersey 1.x', 'JAX-RS Jersey 1.x');
			}
			if (!aliases.has('Jersey 1.x Client')) {
				aliases.set('Jersey 1.x Client', 'JAX-RS Jersey 1.x Client');
			}
		}
	}
}

function getBundleVendorPrefix(jarPath: string): string | undefined {
	const base = path.basename(jarPath).toLowerCase();
	const parts = base.split('.');
	return parts.length >= 4 ? `${parts.slice(0, 3).join('.')}.` : undefined;
}

export class OracleLibraryResolver {
	private readonly catalogCache = new Map<string, OracleLibraryCatalog>();
	private readonly manifestInfoCache = new Map<
		string,
		ReturnType<typeof readJarManifestInfo>
	>();

	constructor(private readonly homes: ResolvedOracleHomes) {}

	clearCache(): void {
		this.catalogCache.clear();
		this.manifestInfoCache.clear();
	}

	getCatalogStats(): { definitionCount: number; aliasCount: number } {
		const catalog = this.getOrLoadCatalog();
		return {
			definitionCount: catalog.definitions.size,
			aliasCount: catalog.aliases.size,
		};
	}

	resolveLibrary(
		libraryName: string,
		requiredPackages?: ReadonlySet<string>
	): OracleLibraryResolutionResult {
		return this.resolveLibraries([libraryName], requiredPackages);
	}

	resolveLibraries(
		libraryNames: readonly string[],
		requiredPackages?: ReadonlySet<string>
	): OracleLibraryResolutionResult {
		const catalog = this.getOrLoadCatalog();
		const jars: string[] = [];
		const addedJarKeys = new Set<string>();
		const unresolvedLibraries: string[] = [];
		const missingJars: string[] = [];
		const stats = { skippedOptionalManifestEntries: 0 };
		const expandedVisited = new Set<string>();

		for (const rawName of libraryNames) {
			const canonicalName = this.resolveAlias(rawName, catalog.aliases);
			const def = catalog.definitions.get(canonicalName);
			if (!def) {
				if (!unresolvedLibraries.includes(rawName)) {
					unresolvedLibraries.push(rawName);
				}
				continue;
			}

			for (const entry of def.entries) {
				if (!fs.existsSync(entry.path)) {
					if (!missingJars.includes(entry.path)) {
						missingJars.push(entry.path);
					}
					continue;
				}

				if (entry.expandManifest && entry.path.toLowerCase().endsWith('.jar')) {
					const entryInfo = this.getCachedManifestInfo(path.resolve(entry.path));
					const isUmbrella = !entryInfo.hasClassFiles && Boolean(entryInfo.manifestText);

					if (isUmbrella && def.exportedPackages && def.exportedPackages.size > 0) {
						const expandedCandidates: string[] = [];
						const localAdded = new Set<string>();
						const localVisited = new Set<string>();
						this.expandJarIfUmbrella(
							entry.path,
							0,
							localVisited,
							localAdded,
							expandedCandidates,
							stats
						);

						const filtered = expandedCandidates.filter((jar) =>
							jarContainsAnyPackage(jar, def.exportedPackages!)
						);
						const selected = [...(filtered.length > 0 ? filtered : expandedCandidates)];
						if (requiredPackages && requiredPackages.size > 0) {
							const extraMatched = expandedCandidates.filter((jar) =>
								jarContainsAnyPackage(jar, requiredPackages)
							);
							const companionPrefixes = new Set<string>();
							for (const jar of extraMatched) {
								selected.push(jar);
								const prefix = getBundleVendorPrefix(jar);
								if (prefix) {
									companionPrefixes.add(prefix);
								}
							}
							if (companionPrefixes.size > 0) {
								for (const jar of expandedCandidates) {
									const base = path.basename(jar).toLowerCase();
									if (
										(base.includes('core') || base.includes('common')) &&
										Array.from(companionPrefixes).some((prefix) => base.startsWith(prefix))
									) {
										selected.push(jar);
									}
								}
							}
						}
						for (const jar of selected) {
							const key = normalizeKey(jar);
							if (!addedJarKeys.has(key)) {
								addedJarKeys.add(key);
								jars.push(path.resolve(jar));
							}
						}
					} else {
						this.expandJarIfUmbrella(
							entry.path,
							0,
							expandedVisited,
							addedJarKeys,
							jars,
							stats
						);
					}
				} else {
					const key = normalizeKey(entry.path);
					if (!addedJarKeys.has(key)) {
						addedJarKeys.add(key);
						jars.push(path.resolve(entry.path));
					}
				}
			}
		}

		return {
			jars,
			unresolvedLibraries,
			missingJars,
			skippedOptionalManifestEntries: stats.skippedOptionalManifestEntries,
		};
	}

	private getOrLoadCatalog(): OracleLibraryCatalog {
		if (!this.homes.valid || !this.homes.oracleHome || !this.homes.jdevHome) {
			return { definitions: new Map(), aliases: new Map() };
		}

		const cacheKey = [
			normalizeKey(this.homes.oracleHome),
			normalizeKey(this.homes.jdevHome),
			this.homes.weblogicHome ? normalizeKey(this.homes.weblogicHome) : '',
		].join('|');

		const cached = this.catalogCache.get(cacheKey);
		if (cached) {
			return cached;
		}

		const macros = loadMacros(this.homes.jdevHome);
		const definitions = new Map<string, OracleLibraryDefinition>();
		const aliases = new Map<string, string>();

		const clusterLibDirs = collectProductClusterLibraryDirs(
			this.homes.oracleHome,
			this.homes.weblogicHome
		);
		parseLibraryFiles(clusterLibDirs, macros, definitions);

		const extDirs = collectExtensionJarDirs(this.homes.oracleHome, this.homes.jdevHome);
		parseExtensionJars(extDirs, macros, definitions, aliases);
		registerBuiltInOracleLibraries(this.homes.oracleHome, definitions, aliases);

		const catalog: OracleLibraryCatalog = { definitions, aliases };
		this.catalogCache.set(cacheKey, catalog);
		return catalog;
	}

	private resolveAlias(name: string, aliases: Map<string, string>): string {
		let current = name;
		const seen = new Set<string>([current]);
		for (let i = 0; i < MAX_ALIAS_HOPS; i++) {
			const next = aliases.get(current);
			if (!next || seen.has(next)) {
				break;
			}
			seen.add(next);
			current = next;
		}
		return current;
	}

	private getCachedManifestInfo(jarPath: string): ReturnType<typeof readJarManifestInfo> {
		const key = normalizeKey(jarPath);
		const cached = this.manifestInfoCache.get(key);
		if (cached) {
			return cached;
		}
		const info = readJarManifestInfo(jarPath);
		this.manifestInfoCache.set(key, info);
		return info;
	}

	private expandJarIfUmbrella(
		jarPath: string,
		depth: number,
		visited: Set<string>,
		addedJarKeys: Set<string>,
		outJars: string[],
		stats: { skippedOptionalManifestEntries: number }
	): boolean {
		const resolved = path.resolve(jarPath);
		const key = normalizeKey(resolved);
		if (visited.has(key)) {
			return false;
		}
		visited.add(key);

		const info = this.getCachedManifestInfo(resolved);
		if (!info.hasClassFiles && info.manifestText && depth < MAX_UMBRELLA_DEPTH) {
			const manifestTargets = parseManifestClassPath(info.manifestText, resolved);
			let expandedAny = false;

			for (const target of manifestTargets) {
				if (!fs.existsSync(target)) {
					stats.skippedOptionalManifestEntries++;
					continue;
				}
				if (target.toLowerCase().endsWith('.jar')) {
					const addedFromChild = this.expandJarIfUmbrella(
						target,
						depth + 1,
						visited,
						addedJarKeys,
						outJars,
						stats
					);
					if (addedFromChild || addedJarKeys.has(normalizeKey(target))) {
						expandedAny = true;
					}
				} else {
					const targetKey = normalizeKey(target);
					if (!addedJarKeys.has(targetKey)) {
						addedJarKeys.add(targetKey);
						outJars.push(path.resolve(target));
					}
					expandedAny = true;
				}
			}

			if (expandedAny) {
				return true;
			}
		}

		if (!addedJarKeys.has(key)) {
			addedJarKeys.add(key);
			outJars.push(resolved);
			return true;
		}
		return false;
	}
}
