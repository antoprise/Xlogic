import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { normalizeCliPath } from '../deploy/ojdeployCommandBuilder';
import { resolveOracleHomes } from '../libraries/oracleLibraryResolver';
import { FAST_DOMAIN_MARKER_FILE } from '../server/fastDomainBuilder';

export interface WebLogicAppDeployment {
	name: string;
	moduleType?: string;
	target?: string;
	sourcePath?: string;
	stagingMode?: string;
}

export interface WebLogicDataSource {
	name: string;
	target?: string;
}

export type WebLogicDomainSource = 'configured' | 'jdeveloper-default' | 'oracle-home' | 'xlogic-fast';

export interface WebLogicDomainProfile {
	id: string;
	displayName: string;
	domainName: string;
	domainHome: string;
	domainVersion?: string;
	adminServerName: string;
	listenAddress: string;
	connectHost: string;
	listenPort: number;
	sslEnabled: boolean;
	sslListenPort?: number;
	adminUrl: string;
	consoleUrl: string;
	hasBootProperties: boolean;
	startScriptPath: string;
	stopScriptPath: string;
	configXmlPath: string;
	apps: WebLogicAppDeployment[];
	dataSources: WebLogicDataSource[];
	source: WebLogicDomainSource;
	isPrimaryJdev12c: boolean;
	isFastBasicDomain?: boolean;
}

export interface ParsedWebLogicConfig {
	domainName: string;
	domainVersion?: string;
	adminServerName: string;
	listenAddress: string;
	connectHost: string;
	listenPort: number;
	sslEnabled: boolean;
	sslListenPort?: number;
	apps: WebLogicAppDeployment[];
	dataSources: WebLogicDataSource[];
}

export interface DiscoverDomainsOptions {
	configuredDomainHome?: string;
	jdeveloperHome?: string;
	weblogicHome?: string;
	appDataDir?: string;
	xlogicDomainsDir?: string;
	additionalDomainHomes?: readonly string[];
	platform?: NodeJS.Platform;
}

const ARRAY_TAGS = new Set(['server', 'app-deployment', 'jdbc-system-resource']);

const configXmlParser = new XMLParser({
	ignoreAttributes: true,
	parseTagValue: false,
	trimValues: true,
	isArray: (tagName: string): boolean => ARRAY_TAGS.has(tagName),
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringField(node: Record<string, unknown>, key: string): string | undefined {
	const raw = node[key];
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (typeof raw === 'number' || typeof raw === 'boolean') {
		return String(raw);
	}
	return undefined;
}

function parsePort(value: string | undefined, fallback: number): number {
	if (!value) {
		return fallback;
	}
	const parsed = Number.parseInt(value.trim(), 10);
	return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

function normalizeConnectHost(listenAddress?: string): string {
	const trimmed = (listenAddress ?? '').trim();
	if (trimmed.length === 0 || trimmed === '0.0.0.0' || trimmed === '::') {
		return '127.0.0.1';
	}
	return trimmed;
}

export const WEBLOGIC_SECRET_KEY_PREFIX = 'jdeveloper.weblogic.password.';

export function normalizeDomainId(
	domainHome: string,
	platform: NodeJS.Platform = process.platform
): string {
	const normalized = normalizeCliPath(domainHome, platform);
	return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function buildWebLogicSecretKey(
	domainHome: string,
	platform: NodeJS.Platform = process.platform
): string {
	return `${WEBLOGIC_SECRET_KEY_PREFIX}${normalizeDomainId(domainHome, platform)}`;
}

function isDirectory(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isDirectory();
	} catch {
		return false;
	}
}

function isFile(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isFile();
	} catch {
		return false;
	}
}

/**
 * Parses safe non-credential metadata from a WebLogic domain `config/config.xml`.
 * Never reads or returns password/credential fields.
 */
export function parseWebLogicConfigXml(
	xmlContent: string,
	fallbackDomainName = 'DefaultDomain'
): ParsedWebLogicConfig {
	const validation = XMLValidator.validate(xmlContent);
	if (validation !== true) {
		const err = validation.err;
		throw new Error(`Invalid WebLogic config.xml at line ${err.line}, col ${err.col}: ${err.msg}`);
	}

	const parsed: unknown = configXmlParser.parse(xmlContent);
	if (!isRecord(parsed) || !isRecord(parsed.domain)) {
		throw new Error('Not a valid WebLogic config.xml (missing <domain> root element).');
	}

	const domainNode = parsed.domain;
	const domainName = readStringField(domainNode, 'name') ?? fallbackDomainName;
	const domainVersion = readStringField(domainNode, 'domain-version');
	const adminServerName = readStringField(domainNode, 'admin-server-name') ?? 'AdminServer';

	const rawServers = Array.isArray(domainNode.server) ? domainNode.server : [];
	let matchedServer: Record<string, unknown> | undefined;
	for (const candidate of rawServers) {
		if (!isRecord(candidate)) {
			continue;
		}
		if (!matchedServer) {
			matchedServer = candidate;
		}
		if (readStringField(candidate, 'name') === adminServerName) {
			matchedServer = candidate;
			break;
		}
	}

	const effectiveServerName =
		(matchedServer ? readStringField(matchedServer, 'name') : undefined) ?? adminServerName;
	const listenAddress =
		(matchedServer ? readStringField(matchedServer, 'listen-address') : undefined) ?? '127.0.0.1';
	const connectHost = normalizeConnectHost(listenAddress);

	// Read direct child <listen-port> of <server>, NOT <server><ssl><listen-port>.
	const listenPort = parsePort(
		matchedServer ? readStringField(matchedServer, 'listen-port') : undefined,
		7001
	);

	let sslEnabled = false;
	let sslListenPort: number | undefined;
	if (matchedServer && isRecord(matchedServer.ssl)) {
		const sslNode = matchedServer.ssl;
		sslEnabled = readStringField(sslNode, 'enabled')?.toLowerCase() === 'true';
		const rawSslPort = readStringField(sslNode, 'listen-port');
		if (rawSslPort || sslEnabled) {
			sslListenPort = parsePort(rawSslPort, 7002);
		}
	}

	const apps: WebLogicAppDeployment[] = [];
	const rawApps = Array.isArray(domainNode['app-deployment']) ? domainNode['app-deployment'] : [];
	for (const rawApp of rawApps) {
		if (!isRecord(rawApp)) {
			continue;
		}
		const name = readStringField(rawApp, 'name');
		if (!name) {
			continue;
		}
		const app: WebLogicAppDeployment = { name };
		const moduleType = readStringField(rawApp, 'module-type');
		const target = readStringField(rawApp, 'target');
		const sourcePath = readStringField(rawApp, 'source-path');
		const stagingMode = readStringField(rawApp, 'staging-mode');
		if (moduleType) {
			app.moduleType = moduleType;
		}
		if (target) {
			app.target = target;
		}
		if (sourcePath) {
			app.sourcePath = sourcePath;
		}
		if (stagingMode) {
			app.stagingMode = stagingMode;
		}
		apps.push(app);
	}

	const dataSources: WebLogicDataSource[] = [];
	const rawJdbc = Array.isArray(domainNode['jdbc-system-resource'])
		? domainNode['jdbc-system-resource']
		: [];
	for (const rawDs of rawJdbc) {
		if (!isRecord(rawDs)) {
			continue;
		}
		const name = readStringField(rawDs, 'name');
		if (!name) {
			continue;
		}
		const ds: WebLogicDataSource = { name };
		const target = readStringField(rawDs, 'target');
		if (target) {
			ds.target = target;
		}
		dataSources.push(ds);
	}

	const result: ParsedWebLogicConfig = {
		domainName,
		adminServerName: effectiveServerName,
		listenAddress,
		connectHost,
		listenPort,
		sslEnabled,
		apps,
		dataSources,
	};
	if (domainVersion) {
		result.domainVersion = domainVersion;
	}
	if (sslListenPort !== undefined) {
		result.sslListenPort = sslListenPort;
	}
	return result;
}

/**
 * Re-reads `<app-deployment>` entries directly from `config/config.xml` on disk
 * so pre-deploy checks reflect deployments performed after domain discovery.
 */
export function readCurrentDomainApps(configXmlPath: string): WebLogicAppDeployment[] {
	if (!configXmlPath || !isFile(configXmlPath)) {
		return [];
	}
	try {
		const xmlContent = fs.readFileSync(configXmlPath, 'utf8');
		return parseWebLogicConfigXml(xmlContent).apps;
	} catch {
		return [];
	}
}

function buildDisplayLabel(
	domainName: string,
	domainHome: string,
	domainVersion: string | undefined,
	source: WebLogicDomainSource,
	isFastBasicDomain = false
): { displayName: string; isPrimaryJdev12c: boolean } {
	const parentDirName = path.basename(path.dirname(domainHome));

	if (source === 'jdeveloper-default' && /^system/i.test(parentDirName)) {
		const suffixMatch = /^system(\d+\.\d+\.\d+\.\d+)(?:\.[^_]*)?(?:_(.+))?$/i.exec(parentDirName);
		const shortVer = suffixMatch?.[1] ?? domainVersion ?? parentDirName;
		const suffix = suffixMatch?.[2];
		const isPrimary12c = shortVer.startsWith('12.2.1.4') && !suffix;
		const tag = suffix ? `${shortVer}_${suffix}` : shortVer;
		return {
			displayName: `${domainName} (${tag})`,
			isPrimaryJdev12c: isPrimary12c,
		};
	}

	const xlogicSuffix = isFastBasicDomain ? ' · Xlogic' : '';
	const versionTag = domainVersion ? ` (${domainVersion}${xlogicSuffix})` : isFastBasicDomain ? ' (Xlogic)' : '';
	return {
		displayName: `${domainName}${versionTag}`,
		isPrimaryJdev12c: false,
	};
}

export function inspectWebLogicDomain(
	domainHome: string,
	source: WebLogicDomainSource = 'configured',
	adminUrlOverride?: string,
	platform: NodeJS.Platform = process.platform
): WebLogicDomainProfile | undefined {
	const normalizedHome = normalizeCliPath(domainHome, platform);
	const configXmlPath = path.join(normalizedHome, 'config', 'config.xml');
	if (!isFile(configXmlPath)) {
		return undefined;
	}

	let parsed: ParsedWebLogicConfig;
	try {
		const xmlContent = fs.readFileSync(configXmlPath, 'utf8');
		parsed = parseWebLogicConfigXml(xmlContent, path.basename(normalizedHome));
	} catch {
		return undefined;
	}

	const scriptExt = platform === 'win32' ? '.cmd' : '.sh';
	const binStart = path.join(normalizedHome, 'bin', `startWebLogic${scriptExt}`);
	const rootStart = path.join(normalizedHome, `startWebLogic${scriptExt}`);
	const startScriptPath = normalizeCliPath(
		isFile(binStart) ? binStart : rootStart,
		platform
	);
	const stopScriptPath = normalizeCliPath(
		path.join(normalizedHome, 'bin', `stopWebLogic${scriptExt}`),
		platform
	);

	// Check existence ONLY — never read boot.properties contents.
	const bootPropsPath = path.join(
		normalizedHome,
		'servers',
		parsed.adminServerName,
		'security',
		'boot.properties'
	);
	const hasBootProperties = isFile(bootPropsPath);

	const effectiveAdminUrl =
		adminUrlOverride && adminUrlOverride.trim().length > 0
			? adminUrlOverride.trim()
			: `t3://${parsed.connectHost}:${parsed.listenPort}`;
	const consoleUrl = `http://${parsed.connectHost}:${parsed.listenPort}/console`;

	const isFastBasicDomain =
		source === 'xlogic-fast' || isFile(path.join(normalizedHome, FAST_DOMAIN_MARKER_FILE));

	const { displayName, isPrimaryJdev12c } = buildDisplayLabel(
		parsed.domainName,
		normalizedHome,
		parsed.domainVersion,
		source,
		isFastBasicDomain
	);

	const profile: WebLogicDomainProfile = {
		id: normalizeDomainId(normalizedHome, platform),
		displayName,
		domainName: parsed.domainName,
		domainHome: normalizedHome,
		adminServerName: parsed.adminServerName,
		listenAddress: parsed.listenAddress,
		connectHost: parsed.connectHost,
		listenPort: parsed.listenPort,
		sslEnabled: parsed.sslEnabled,
		adminUrl: effectiveAdminUrl,
		consoleUrl: consoleUrl,
		hasBootProperties,
		startScriptPath,
		stopScriptPath,
		configXmlPath: normalizeCliPath(configXmlPath, platform),
		apps: parsed.apps,
		dataSources: parsed.dataSources,
		source,
		isPrimaryJdev12c,
		isFastBasicDomain,
	};

	if (parsed.domainVersion) {
		profile.domainVersion = parsed.domainVersion;
	}
	if (parsed.sslListenPort !== undefined) {
		profile.sslListenPort = parsed.sslListenPort;
	}

	return profile;
}

function rankDomainProfile(profile: WebLogicDomainProfile): number {
	if (profile.source === 'configured') {
		return 0;
	}
	if (profile.isPrimaryJdev12c) {
		return 1;
	}
	if (profile.source === 'xlogic-fast' || profile.isFastBasicDomain) {
		return 2;
	}
	if (profile.domainVersion?.startsWith('12.2.1.4')) {
		return 3;
	}
	if (profile.domainVersion?.startsWith('12.')) {
		return 4;
	}
	if (profile.source === 'oracle-home') {
		return 5;
	}
	return 6;
}

export function discoverLocalWebLogicDomains(
	options: DiscoverDomainsOptions = {}
): WebLogicDomainProfile[] {
	const platform = options.platform ?? process.platform;
	const discovered = new Map<string, WebLogicDomainProfile>();

	const tryAdd = (candidatePath: string, source: WebLogicDomainSource): void => {
		const profile = inspectWebLogicDomain(candidatePath, source, undefined, platform);
		if (!profile) {
			return;
		}
		if (!discovered.has(profile.id)) {
			discovered.set(profile.id, profile);
		}
	};

	// 1. Explicitly configured domain home takes top precedence
	const configuredHome = (options.configuredDomainHome ?? '').trim();
	if (configuredHome.length > 0) {
		tryAdd(configuredHome, 'configured');
	}

	// 2. JDeveloper Integrated WebLogic DefaultDomain under %APPDATA%\JDeveloper (or ~/.jdeveloper)
	const jdevUserRoot =
		options.appDataDir !== undefined
			? path.join(options.appDataDir, 'JDeveloper')
			: platform === 'win32'
				? process.env.APPDATA
					? path.join(process.env.APPDATA, 'JDeveloper')
					: ''
				: path.join(os.homedir(), '.jdeveloper');

	if (jdevUserRoot && isDirectory(jdevUserRoot)) {
		try {
			const entries = fs.readdirSync(jdevUserRoot, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isDirectory()) {
					continue;
				}
				const defaultDomainDir = path.join(jdevUserRoot, entry.name, 'DefaultDomain');
				if (isDirectory(defaultDomainDir)) {
					tryAdd(defaultDomainDir, 'jdeveloper-default');
				}
			}
		} catch {
			// Ignore unreadable profile directories
		}
	}

	// 3. Standalone domains under <Oracle_Home>\user_projects\domains\*
	const homes = resolveOracleHomes(options.jdeveloperHome, options.weblogicHome);
	if (homes.oracleHome) {
		const domainsRoot = path.join(homes.oracleHome, 'user_projects', 'domains');
		if (isDirectory(domainsRoot)) {
			try {
				const entries = fs.readdirSync(domainsRoot, { withFileTypes: true });
				for (const entry of entries) {
					if (!entry.isDirectory()) {
						continue;
					}
					tryAdd(path.join(domainsRoot, entry.name), 'oracle-home');
				}
			} catch {
				// Ignore unreadable domains directory
			}
		}
	}

	// 4. Xlogic Fast Basic Domains under ~/xlogic_domains (isolated in unit tests passing appDataDir)
	const xlogicDomainsDir =
		options.xlogicDomainsDir !== undefined
			? options.xlogicDomainsDir
			: options.appDataDir === undefined
				? path.join(os.homedir(), 'xlogic_domains')
				: '';
	if (xlogicDomainsDir && isDirectory(xlogicDomainsDir)) {
		try {
			const entries = fs.readdirSync(xlogicDomainsDir, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isDirectory()) {
					continue;
				}
				tryAdd(path.join(xlogicDomainsDir, entry.name), 'xlogic-fast');
			}
		} catch {
			// Ignore unreadable Xlogic domains directory
		}
	}

	// 5. Additional user-registered domain homes (e.g. FastDomains in custom locations)
	for (const extraHome of options.additionalDomainHomes ?? []) {
		const trimmed = extraHome.trim();
		if (trimmed.length === 0) {
			continue;
		}
		const hasFastMarker = isFile(path.join(trimmed, FAST_DOMAIN_MARKER_FILE));
		tryAdd(trimmed, hasFastMarker ? 'xlogic-fast' : 'configured');
	}

	return Array.from(discovered.values()).sort((a, b) => {
		const rankDiff = rankDomainProfile(a) - rankDomainProfile(b);
		if (rankDiff !== 0) {
			return rankDiff;
		}
		return a.displayName.localeCompare(b.displayName);
	});
}
