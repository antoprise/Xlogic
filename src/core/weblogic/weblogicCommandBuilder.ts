import * as fs from 'fs';
import * as path from 'path';
import { normalizeCliPath } from '../deploy/ojdeployCommandBuilder';
import { resolveOracleHomes } from '../libraries/oracleLibraryResolver';
import {
	WebLogicAppDeployment,
	WebLogicDomainProfile,
} from './weblogicDomainInspector';
import { parseVersionedAppReference } from './weblogicOutputParser';

export type WebLogicDeployerAction = 'deploy' | 'redeploy' | 'undeploy' | 'listapps';

export interface ResolvedWebLogicJar {
	valid: boolean;
	weblogicJarPath?: string;
	weblogicHome?: string;
	error?: string;
}

export interface StartWebLogicCommandRequest {
	domain: WebLogicDomainProfile;
	debugMode?: boolean;
	debugPort?: number;
	userMemArgs?: string;
	disableDerby?: boolean;
	fastServerStartup?: boolean;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	comSpec?: string;
}

export interface StopWebLogicCommandRequest {
	domain: WebLogicDomainProfile;
	adminUrl?: string;
	username?: string;
	password?: string;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	comSpec?: string;
}

export interface WebLogicDeployerCommandRequest {
	javaHome: string;
	weblogicJarPath: string;
	adminUrl: string;
	username: string;
	password: string;
	action: WebLogicDeployerAction;
	appName?: string;
	appVersion?: string;
	allVersions?: boolean;
	targetServer?: string;
	archivePath?: string;
	verbose?: boolean;
	upload?: boolean;
	nostage?: boolean;
	useNonExclusiveLock?: boolean;
	platform?: NodeJS.Platform;
}

export interface WebLogicCommandSpec {
	label: string;
	executablePath: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
}

function isFile(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isFile();
	} catch {
		return false;
	}
}

function copyProcessEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value === 'string') {
			env[key] = value;
		}
	}
	return env;
}

export function resolveWebLogicJar(
	weblogicHome?: string,
	jdeveloperHome?: string,
	platform: NodeJS.Platform = process.platform
): ResolvedWebLogicJar {
	const candidates: string[] = [];

	const trimmedWls = (weblogicHome ?? '').trim();
	if (trimmedWls.length > 0) {
		candidates.push(trimmedWls);
	}

	const homes = resolveOracleHomes(jdeveloperHome, weblogicHome);
	if (homes.weblogicHome && !candidates.includes(homes.weblogicHome)) {
		candidates.push(homes.weblogicHome);
	}

	for (const wlsRoot of candidates) {
		const jarPath = path.join(wlsRoot, 'server', 'lib', 'weblogic.jar');
		if (isFile(jarPath)) {
			return {
				valid: true,
				weblogicJarPath: normalizeCliPath(jarPath, platform),
				weblogicHome: normalizeCliPath(wlsRoot, platform),
			};
		}
	}

	return {
		valid: false,
		error:
			'Could not locate "server\\lib\\weblogic.jar". Configure "jdeveloper.weblogicHome" (e.g., C:\\Oracle\\Middleware\\Oracle_Home\\wlserver) or "jdeveloper.jdeveloperHome" in settings.',
	};
}

function appendUniqueJvmFlag(
	currentOptions: string,
	flag: string,
	matchPattern?: RegExp
): string {
	const trimmed = currentOptions.trim();
	if (matchPattern ? matchPattern.test(trimmed) : trimmed.includes(flag)) {
		return trimmed;
	}
	return trimmed.length > 0 ? `${trimmed} ${flag}` : flag;
}

export function buildStartWebLogicCommand(
	request: StartWebLogicCommandRequest
): WebLogicCommandSpec {
	const platform = request.platform ?? process.platform;
	const debugMode = request.debugMode === true;
	const debugPort = request.debugPort ?? 8453;
	const disableDerby = request.disableDerby === true;
	const fastServerStartup = request.fastServerStartup !== false;
	const env = copyProcessEnv(request.baseEnv);

	// Always keep setDomainEnv debugFlag=false to avoid -Djava.compiler=NONE JIT penalty;
	// use standard JDWP -agentlib:jdwp in JAVA_OPTIONS when debugMode is enabled.
	env.debugFlag = 'false';
	if (disableDerby) {
		env.DERBY_FLAG = 'false';
	}

	let javaOptions = env.JAVA_OPTIONS ?? '';
	if (debugMode) {
		env.DEBUG_PORT = String(debugPort);
		javaOptions = appendUniqueJvmFlag(
			javaOptions,
			`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=${debugPort}`,
			/(?:-agentlib:jdwp|-Xrunjdwp)\b/i
		);
	}
	if (fastServerStartup) {
		javaOptions = appendUniqueJvmFlag(javaOptions, '-XX:+TieredCompilation', /-XX:[+-]TieredCompilation\b/);
		javaOptions = appendUniqueJvmFlag(javaOptions, '-XX:TieredStopAtLevel=1', /-XX:TieredStopAtLevel=/);
		javaOptions = appendUniqueJvmFlag(javaOptions, '-noverify', /-noverify\b/);
		if (!(request.userMemArgs?.trim()) && !(env.USER_MEM_ARGS?.trim())) {
			env.USER_MEM_ARGS = '-Xms1024m -Xmx1024m -XX:+UseParallelGC';
		}
	}
	if (javaOptions.length > 0) {
		env.JAVA_OPTIONS = javaOptions;
	}

	if (request.userMemArgs && request.userMemArgs.trim().length > 0) {
		env.USER_MEM_ARGS = request.userMemArgs.trim();
	}

	const cwd = normalizeCliPath(request.domain.domainHome, platform);
	const scriptPath = normalizeCliPath(request.domain.startScriptPath, platform);
	const modeSuffix = debugMode ? ` (Debug :${debugPort})` : '';
	const label = `Start ${request.domain.adminServerName} [${request.domain.displayName}]${modeSuffix}`;
	const scriptFlags = disableDerby ? ['nodebug', 'noderby'] : ['nodebug'];

	if (platform === 'win32') {
		const comSpec = request.comSpec ?? env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe';
		return {
			label,
			executablePath: comSpec,
			args: ['/d', '/c', scriptPath, ...scriptFlags],
			cwd,
			env,
		};
	}

	return {
		label,
		executablePath: scriptPath,
		args: scriptFlags,
		cwd,
		env,
	};
}

/**
 * Escapes Windows `cmd.exe` batch metacharacters so unquoted
 * `set wlsUserID=%userID%` / `set wlsPassword=%password%` inside Oracle's
 * `stopWebLogic.cmd` preserves special characters without truncation or syntax errors.
 */
export function escapeForStopWebLogicBatch(value: string): string {
	return value.replace(/([\^&|<>()])/g, '^$1');
}

/**
 * Builds the graceful shutdown command via `stopWebLogic.cmd`.
 * Credentials are passed strictly via environment variables (`userID`, `password`, `ADMIN_URL`),
 * NEVER as command-line arguments, and `cwd` is set to `domainHome` so temporary
 * `shutdown-*.py` files remain inside the domain directory.
 */
export function buildStopWebLogicCommand(
	request: StopWebLogicCommandRequest
): WebLogicCommandSpec {
	const platform = request.platform ?? process.platform;
	const env = copyProcessEnv(request.baseEnv);

	// Remove case-insensitive duplicates so Windows env lookups cannot shadow our values.
	for (const existingKey of Object.keys(env)) {
		if (/^(?:userid|password|admin_url|wlsuserid|wlspassword)$/i.test(existingKey)) {
			delete env[existingKey];
		}
	}

	env.ADMIN_URL = (request.adminUrl ?? request.domain.adminUrl).trim();
	if (request.username && request.username.trim().length > 0) {
		const trimmedUser = request.username.trim();
		env.userID = platform === 'win32' ? escapeForStopWebLogicBatch(trimmedUser) : trimmedUser;
	}
	if (request.password !== undefined && request.password.length > 0) {
		env.password =
			platform === 'win32'
				? escapeForStopWebLogicBatch(request.password)
				: request.password;
	}

	const cwd = normalizeCliPath(request.domain.domainHome, platform);
	const scriptPath = normalizeCliPath(request.domain.stopScriptPath, platform);
	const label = `Stop ${request.domain.adminServerName} [${request.domain.displayName}]`;

	if (platform === 'win32') {
		const comSpec = request.comSpec ?? env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe';
		return {
			label,
			executablePath: comSpec,
			args: ['/d', '/c', scriptPath],
			cwd,
			env,
		};
	}

	return {
		label,
		executablePath: scriptPath,
		args: [],
		cwd,
		env,
	};
}

export function buildWebLogicDeployerCommand(
	request: WebLogicDeployerCommandRequest
): WebLogicCommandSpec {
	const platform = request.platform ?? process.platform;
	const javaBin = platform === 'win32' ? 'java.exe' : 'java';
	const javaExe = normalizeCliPath(path.join(request.javaHome, 'bin', javaBin), platform);
	const jarPath = normalizeCliPath(request.weblogicJarPath, platform);

	const args: string[] = [
		'-cp',
		jarPath,
		'weblogic.Deployer',
		'-adminurl',
		request.adminUrl.trim(),
		'-username',
		request.username.trim(),
		'-password',
		request.password,
	];

	if (request.verbose !== false && request.action !== 'listapps') {
		args.push('-verbose');
	}
	if (request.useNonExclusiveLock === true && request.action !== 'listapps') {
		args.push('-usenonexclusivelock');
	}

	if (request.action === 'listapps') {
		args.push('-listapps');
	} else if (request.action === 'deploy') {
		if (!request.archivePath || request.archivePath.trim().length === 0) {
			throw new Error('Archive path is required for WebLogic -deploy action.');
		}
		const normalizedArchive = normalizeCliPath(request.archivePath, platform);
		const appName =
			(request.appName ?? '').trim() ||
			path.basename(normalizedArchive, path.extname(normalizedArchive));
		args.push('-deploy', '-name', appName, '-source', normalizedArchive);
		if (request.targetServer && request.targetServer.trim().length > 0) {
			args.push('-targets', request.targetServer.trim());
		}
		if (request.nostage) {
			args.push('-nostage');
		}
		if (request.upload) {
			args.push('-upload');
		}
	} else if (request.action === 'redeploy') {
		const appName = (request.appName ?? '').trim();
		if (!appName) {
			throw new Error('Application name is required for WebLogic -redeploy action.');
		}
		args.push('-redeploy', '-name', appName);
		if (request.archivePath && request.archivePath.trim().length > 0) {
			args.push('-source', normalizeCliPath(request.archivePath, platform));
		}
		if (request.targetServer && request.targetServer.trim().length > 0) {
			args.push('-targets', request.targetServer.trim());
		}
		if (request.upload) {
			args.push('-upload');
		}
	} else if (request.action === 'undeploy') {
		const appName = (request.appName ?? '').trim();
		if (!appName) {
			throw new Error('Application name is required for WebLogic -undeploy action.');
		}
		args.push('-undeploy', '-name', appName);
		const appVersion = (request.appVersion ?? '').trim();
		if (request.allVersions) {
			args.push('-allversions');
		} else if (appVersion.length > 0) {
			args.push('-appversion', appVersion);
		}
		if (request.targetServer && request.targetServer.trim().length > 0) {
			args.push('-targets', request.targetServer.trim());
		}
	}

	const trimmedAppVersion = (request.appVersion ?? '').trim();
	const versionSuffix = trimmedAppVersion.length > 0 ? `#${trimmedAppVersion}` : '';
	const labelTarget = request.appName ? ` ${request.appName}${versionSuffix}` : '';
	const actionTitle =
		request.action === 'listapps'
			? 'List Deployed Apps'
			: `${request.action.charAt(0).toUpperCase()}${request.action.slice(1)}${labelTarget}`;

	return {
		label: `${actionTitle} (${request.adminUrl.trim()})`,
		executablePath: javaExe,
		args,
		cwd: request.archivePath
			? normalizeCliPath(path.dirname(request.archivePath), platform)
			: normalizeCliPath(path.dirname(jarPath), platform),
		env: copyProcessEnv(process.env),
	};
}

export interface DeploymentMatchResult {
	matches: boolean;
	hasAnyExisting: boolean;
	reason?: string;
	existingEntries: WebLogicAppDeployment[];
}

export function normalizeComparablePath(
	rawPath: string,
	domainHome: string | undefined,
	platform: NodeJS.Platform = process.platform
): string {
	const trimmed = rawPath.trim();
	if (platform === 'win32') {
		const backslashed = trimmed.replace(/\//g, '\\');
		const resolved =
			domainHome && !path.win32.isAbsolute(backslashed)
				? path.win32.resolve(domainHome.replace(/\//g, '\\'), backslashed)
				: normalizeCliPath(backslashed, 'win32');
		const stripped = /^[a-zA-Z]:\\$/.test(resolved) ? resolved : resolved.replace(/\\+$/, '');
		return stripped.toLowerCase();
	}
	const resolved =
		domainHome && !path.posix.isAbsolute(trimmed)
			? path.posix.resolve(domainHome, trimmed)
			: path.posix.normalize(path.posix.resolve(trimmed));
	return resolved === '/' ? resolved : resolved.replace(/\/+$/, '');
}

function findMatchingDeployments(
	appName: string,
	configApps: readonly WebLogicAppDeployment[],
	liveApps: readonly string[]
): {
	hasAnyExisting: boolean;
	matchingConfig: WebLogicAppDeployment[];
	hasVersioned: boolean;
} {
	const lowerApp = appName.trim().toLowerCase();
	const matchingConfig = configApps.filter(
		(app) => parseVersionedAppReference(app.name).name.toLowerCase() === lowerApp
	);
	const matchingLive = liveApps.filter(
		(entry) => parseVersionedAppReference(entry).name.toLowerCase() === lowerApp
	);
	const hasAnyExisting = matchingConfig.length > 0 || matchingLive.length > 0;
	const hasVersioned =
		matchingConfig.some((app) => Boolean(parseVersionedAppReference(app.name).appVersion)) ||
		matchingLive.some((entry) => Boolean(parseVersionedAppReference(entry).appVersion));
	return { hasAnyExisting, matchingConfig, hasVersioned };
}

function matchExistingDeploymentSource(options: {
	appName: string;
	targetSourcePath: string;
	configApps: readonly WebLogicAppDeployment[];
	liveApps?: readonly string[];
	domainHome?: string;
	expectedStagingMode?: string;
	platform?: NodeJS.Platform;
}): DeploymentMatchResult {
	const platform = options.platform ?? process.platform;
	const { hasAnyExisting, matchingConfig, hasVersioned } = findMatchingDeployments(
		options.appName,
		options.configApps,
		options.liveApps ?? []
	);
	if (hasVersioned) {
		return {
			matches: false,
			hasAnyExisting,
			reason: 'existing versioned deployment detected',
			existingEntries: matchingConfig,
		};
	}
	if (matchingConfig.length === 0) {
		return {
			matches: false,
			hasAnyExisting,
			reason: 'application not registered in config.xml',
			existingEntries: [],
		};
	}
	if (matchingConfig.length > 1) {
		return {
			matches: false,
			hasAnyExisting,
			reason: 'multiple existing deployments found',
			existingEntries: matchingConfig,
		};
	}

	const existing = matchingConfig[0];
	if (!existing.sourcePath) {
		return {
			matches: false,
			hasAnyExisting,
			reason: 'source-path mismatch (missing source-path)',
			existingEntries: matchingConfig,
		};
	}

	const existingSourceKey = normalizeComparablePath(
		existing.sourcePath,
		options.domainHome,
		platform
	);
	const targetSourceKey = normalizeComparablePath(options.targetSourcePath, undefined, platform);
	if (existingSourceKey !== targetSourceKey) {
		return {
			matches: false,
			hasAnyExisting,
			reason: `source-path mismatch (existing: "${existing.sourcePath}")`,
			existingEntries: matchingConfig,
		};
	}

	if (
		options.expectedStagingMode &&
		existing.stagingMode &&
		existing.stagingMode.trim().toLowerCase() !== options.expectedStagingMode.toLowerCase()
	) {
		return {
			matches: false,
			hasAnyExisting,
			reason: `staging-mode mismatch (existing: "${existing.stagingMode}", expected: "${options.expectedStagingMode}")`,
			existingEntries: matchingConfig,
		};
	}

	return {
		matches: true,
		hasAnyExisting,
		existingEntries: matchingConfig,
	};
}

/**
 * Checks whether the domain's live/config deployment for `appName` matches the target
 * unversioned exploded directory with `nostage` mode so `-redeploy` is safe.
 */
export function matchesExistingExplodedDeployment(options: {
	appName: string;
	explodedDir: string;
	configApps: readonly WebLogicAppDeployment[];
	liveApps?: readonly string[];
	domainHome?: string;
	platform?: NodeJS.Platform;
}): DeploymentMatchResult {
	return matchExistingDeploymentSource({
		appName: options.appName,
		targetSourcePath: options.explodedDir,
		configApps: options.configApps,
		liveApps: options.liveApps,
		domainHome: options.domainHome,
		expectedStagingMode: 'nostage',
		platform: options.platform,
	});
}

/**
 * Checks whether the domain's live/config deployment for `appName` matches the target
 * unversioned archive path so `-redeploy` is safe.
 */
export function matchesExistingArchiveDeployment(options: {
	appName: string;
	archivePath: string;
	configApps: readonly WebLogicAppDeployment[];
	liveApps?: readonly string[];
	domainHome?: string;
	platform?: NodeJS.Platform;
}): DeploymentMatchResult {
	return matchExistingDeploymentSource({
		appName: options.appName,
		targetSourcePath: options.archivePath,
		configApps: options.configApps,
		liveApps: options.liveApps,
		domainHome: options.domainHome,
		platform: options.platform,
	});
}

export {
	extractPreviouslyDeployedVersion,
	extractWebLogicErrorSummary,
	isAlreadyDeployedError,
	isEditLockError,
	isExistingDeploymentConflictError,
	isServerAlreadyStoppingError,
	isWebLogicAuthError,
	maskSensitiveArgs,
	maskSensitiveLogLine,
	parseListAppsOutput,
	parseVersionedAppReference,
	VersionedAppReference,
} from './weblogicOutputParser';
