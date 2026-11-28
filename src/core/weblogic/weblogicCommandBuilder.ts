import * as fs from 'fs';
import * as path from 'path';
import { normalizeCliPath } from '../deploy/ojdeployCommandBuilder';
import { resolveOracleHomes } from '../libraries/oracleLibraryResolver';
import { WebLogicDomainProfile } from './weblogicDomainInspector';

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
	targetServer?: string;
	archivePath?: string;
	verbose?: boolean;
	upload?: boolean;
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

export function buildStartWebLogicCommand(
	request: StartWebLogicCommandRequest
): WebLogicCommandSpec {
	const platform = request.platform ?? process.platform;
	const debugMode = request.debugMode === true;
	const debugPort = request.debugPort ?? 8453;
	const env = copyProcessEnv(request.baseEnv);

	env.debugFlag = debugMode ? 'true' : 'false';
	if (debugMode) {
		env.DEBUG_PORT = String(debugPort);
	}
	if (request.userMemArgs && request.userMemArgs.trim().length > 0) {
		env.USER_MEM_ARGS = request.userMemArgs.trim();
	}

	const cwd = normalizeCliPath(request.domain.domainHome, platform);
	const scriptPath = normalizeCliPath(request.domain.startScriptPath, platform);
	const modeSuffix = debugMode ? ` (Debug :${debugPort})` : '';
	const label = `Start ${request.domain.adminServerName} [${request.domain.displayName}]${modeSuffix}`;

	if (platform === 'win32') {
		const comSpec = request.comSpec ?? env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe';
		const args = debugMode ? ['/d', '/c', scriptPath] : ['/d', '/c', scriptPath, 'nodebug'];
		return {
			label,
			executablePath: comSpec,
			args,
			cwd,
			env,
		};
	}

	return {
		label,
		executablePath: scriptPath,
		args: debugMode ? [] : ['nodebug'],
		cwd,
		env,
	};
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

	env.ADMIN_URL = (request.adminUrl ?? request.domain.adminUrl).trim();
	if (request.username && request.username.trim().length > 0) {
		env.userID = request.username.trim();
	}
	if (request.password !== undefined && request.password.length > 0) {
		env.password = request.password;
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
		if (request.targetServer && request.targetServer.trim().length > 0) {
			args.push('-targets', request.targetServer.trim());
		}
	}

	const labelTarget = request.appName ? ` ${request.appName}` : '';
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

/**
 * Masks password flags and inline JVM password options before logging arguments.
 */
export function maskSensitiveArgs(args: readonly string[]): string[] {
	const masked: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		const lower = arg.toLowerCase();
		if (lower === '-password' || lower === '-pw') {
			masked.push(arg);
			if (i + 1 < args.length) {
				masked.push('******');
				i++;
			}
			continue;
		}
		masked.push(maskSensitiveLogLine(arg));
	}
	return masked;
}

/**
 * Masks sensitive credential patterns in streamed stdout/stderr lines.
 */
export function maskSensitiveLogLine(line: string): string {
	return line
		.replace(/(-password\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1******')
		.replace(/(-Dweblogic\.management\.password=)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1******')
		.replace(/(\b(?:WLS_PW|wlsPassword)\s*=\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1******')
		.replace(/(\bpassword\s*=\s*)(?!password=wlsPassword)(?:"[^"]*"|'[^']*'|[^,\s)]+)/gi, '$1******');
}

/**
 * Detects WebLogic Deployer error output indicating that an application name
 * is already deployed in the domain and should be retried with `-redeploy`.
 */
export function isAlreadyDeployedError(output: string): boolean {
	return /\b(?:already\s+exists|already\s+deployed|duplicate\s+application)\b/i.test(output);
}

/**
 * Extracts deployed application names from `weblogic.Deployer -listapps` output.
 */
export function parseListAppsOutput(stdout: string): string[] {
	const apps: string[] = [];
	const seen = new Set<string>();
	const lines = stdout.split(/\r?\n/);

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (trimmed.length === 0) {
			continue;
		}
		if (
			/^weblogic\.Deployer\b/i.test(trimmed) ||
			/^-\w+/.test(trimmed) ||
			/^</.test(trimmed) ||
			/^Number of Applications Found/i.test(trimmed) ||
			/^Total number of applications/i.test(trimmed) ||
			/^Target\b/i.test(trimmed) ||
			/^Application\s+Name\b/i.test(trimmed) ||
			/^[-=]+$/.test(trimmed) ||
			/^Java HotSpot/i.test(trimmed) ||
			/^\[|^ERROR:|^Exception\b/i.test(trimmed)
		) {
			continue;
		}
		// Indented lines or standalone app name entries from `-listapps`
		if (/^[\s]*[A-Za-z0-9._#\- ()]+$/.test(rawLine)) {
			if (!seen.has(trimmed)) {
				seen.add(trimmed);
				apps.push(trimmed);
			}
		}
	}

	return apps;
}
