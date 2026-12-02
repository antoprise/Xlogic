import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeCliPath } from '../deploy/ojdeployCommandBuilder';
import { resolveOracleHomes } from '../libraries/oracleLibraryResolver';
import {
	buildFastDomainWlstScript as buildRawFastDomainWlstScript,
	FastDomainScriptOptions,
} from './fastDomainScriptTemplate';

export {
	injectJdbcResourcesIntoConfigXml,
	isSystemJrfDataSource,
	parseSourceDomainDataSources,
	replaceEncryptedPasswordsInJdbcXml,
	SourceJdbcResource,
} from './fastDomainJdbcHelper';
export { escapePythonString, FastDomainScriptOptions } from './fastDomainScriptTemplate';

export const FAST_DOMAIN_MARKER_FILE = '.xlogic-fast-domain.json';
export const DEFAULT_FAST_DOMAINS_DIR_NAME = 'xlogic_domains';

const VALID_WLS_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const HAS_ALNUM_RE = /[A-Za-z0-9]/;

/**
 * Returns the default Xlogic Fast Basic Domain directory (`~/xlogic_domains/<domainName>`),
 * avoiding dots/spaces that trigger WebLogic `CFGFWK-60326`.
 */
export function getDefaultFastDomainDir(
	homeDir: string = os.homedir(),
	domainName = 'FastDomain'
): string {
	return path.join(homeDir, DEFAULT_FAST_DOMAINS_DIR_NAME, domainName);
}

/**
 * Validates that every directory segment after the drive/root matches `/^[A-Za-z0-9_-]+$/`
 * and contains at least one alphanumeric character so WLST `writeDomain()` never hits Error 60326.
 */
export function validateWebLogicDomainPath(
	targetPath: string,
	platform: NodeJS.Platform = process.platform
): { valid: boolean; error?: string } {
	const trimmed = targetPath.trim();
	if (trimmed.length === 0) {
		return { valid: false, error: 'Target domain directory is required.' };
	}

	let remainder = trimmed;
	if (platform === 'win32') {
		const driveMatch = /^[A-Za-z]:[\\/]+(.*)$/.exec(trimmed);
		if (!driveMatch) {
			return {
				valid: false,
				error: 'Enter an absolute Windows path (e.g., C:\\Users\\name\\xlogic_domains\\FastDomain).',
			};
		}
		remainder = driveMatch[1];
	} else if (trimmed.startsWith('/')) {
		remainder = trimmed.replace(/^\/+/, '');
	} else {
		return {
			valid: false,
			error: 'Enter an absolute domain path without dots or spaces.',
		};
	}

	const segments = remainder.split(/[\\/]+/).filter((seg) => seg.length > 0);
	if (segments.length === 0) {
		return { valid: false, error: 'Target domain path must include a domain folder name.' };
	}

	for (const segment of segments) {
		if (!VALID_WLS_SEGMENT_RE.test(segment) || !HAS_ALNUM_RE.test(segment)) {
			return {
				valid: false,
				error: `Invalid path segment "${segment}". WebLogic domain folders may only contain letters, digits, "_" or "-" (no ".", spaces, or special characters).`,
			};
		}
	}

	return { valid: true };
}

export function assertValidWebLogicDomainPath(
	targetPath: string,
	platform: NodeJS.Platform = process.platform
): void {
	const check = validateWebLogicDomainPath(targetPath, platform);
	if (!check.valid) {
		throw new Error(check.error ?? `Invalid WebLogic domain path: ${targetPath}`);
	}
}

/**
 * Validates `options.targetDomainDir` against WebLogic Error 60326 rules and builds
 * the Jython 2.2.1 WLST script.
 */
export function buildFastDomainWlstScript(options: FastDomainScriptOptions): string {
	const platform: NodeJS.Platform = /^[A-Za-z]:[\\/]/.test(options.targetDomainDir.trim())
		? 'win32'
		: options.targetDomainDir.trim().startsWith('/')
			? 'linux'
			: process.platform;
	assertValidWebLogicDomainPath(options.targetDomainDir, platform);
	return buildRawFastDomainWlstScript(options);
}

export interface WlstResolutionResult {
	valid: boolean;
	executablePath?: string;
	oracleHome?: string;
	weblogicHome?: string;
	wlsTemplateJarPath?: string;
	usedFallbackOracleCommon?: boolean;
	error?: string;
}

export interface WlstCommandRequest {
	wlstPath: string;
	scriptPath: string;
	javaHome?: string;
	cwd?: string;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	comSpec?: string;
}

export interface WlstCommandSpec {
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

function isDirectory(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Resolves `wlserver/common/bin/wlst.{cmd|sh}` (with fallback to `oracle_common/common/bin/wlst.{cmd|sh}`)
 * and locates the Basic WebLogic Server Domain `wls.jar` template if present.
 */
export function resolveWlstExecutable(
	weblogicHome?: string,
	jdeveloperHome?: string,
	platform: NodeJS.Platform = process.platform
): WlstResolutionResult {
	const wlstName = platform === 'win32' ? 'wlst.cmd' : 'wlst.sh';
	const homes = resolveOracleHomes(jdeveloperHome, weblogicHome);

	const wlsCandidates: string[] = [];
	const oracleHomeCandidates: string[] = [];

	const trimmedWls = (weblogicHome ?? '').trim();
	if (trimmedWls.length > 0 && isDirectory(trimmedWls)) {
		const resolvedWls = path.resolve(trimmedWls);
		if (isDirectory(path.join(resolvedWls, 'wlserver'))) {
			oracleHomeCandidates.push(resolvedWls);
			wlsCandidates.push(path.join(resolvedWls, 'wlserver'));
		} else {
			wlsCandidates.push(resolvedWls);
			oracleHomeCandidates.push(path.dirname(resolvedWls));
		}
	}

	if (homes.weblogicHome) {
		wlsCandidates.push(homes.weblogicHome);
	}
	if (homes.oracleHome) {
		oracleHomeCandidates.push(homes.oracleHome);
		wlsCandidates.push(path.join(homes.oracleHome, 'wlserver'));
	}

	let wlsTemplateJarPath: string | undefined;
	for (const wlsRoot of wlsCandidates) {
		const jarCandidate = path.join(wlsRoot, 'common', 'templates', 'wls', 'wls.jar');
		if (isFile(jarCandidate)) {
			wlsTemplateJarPath = normalizeCliPath(jarCandidate, platform);
			break;
		}
	}

	for (const wlsRoot of wlsCandidates) {
		const primary = path.join(wlsRoot, 'common', 'bin', wlstName);
		if (isFile(primary)) {
			return {
				valid: true,
				executablePath: normalizeCliPath(primary, platform),
				weblogicHome: normalizeCliPath(wlsRoot, platform),
				oracleHome: homes.oracleHome
					? normalizeCliPath(homes.oracleHome, platform)
					: normalizeCliPath(path.dirname(wlsRoot), platform),
				wlsTemplateJarPath,
				usedFallbackOracleCommon: false,
			};
		}
	}

	for (const oracleRoot of oracleHomeCandidates) {
		const fallback = path.join(oracleRoot, 'oracle_common', 'common', 'bin', wlstName);
		if (isFile(fallback)) {
			return {
				valid: true,
				executablePath: normalizeCliPath(fallback, platform),
				oracleHome: normalizeCliPath(oracleRoot, platform),
				weblogicHome: wlsCandidates[0] ? normalizeCliPath(wlsCandidates[0], platform) : undefined,
				wlsTemplateJarPath,
				usedFallbackOracleCommon: true,
			};
		}
	}

	return {
		valid: false,
		error: `Could not locate "${wlstName}" under wlserver/common/bin or oracle_common/common/bin. Configure "jdeveloper.weblogicHome" or "jdeveloper.jdeveloperHome" in settings.`,
	};
}

export function buildWlstRunCommand(request: WlstCommandRequest): WlstCommandSpec {
	const platform = request.platform ?? process.platform;
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(request.baseEnv ?? process.env)) {
		if (typeof v === 'string') {
			env[k] = v;
		}
	}
	if (request.javaHome && request.javaHome.trim().length > 0) {
		env.JAVA_HOME = normalizeCliPath(request.javaHome.trim(), platform);
	}

	const wlstPath = normalizeCliPath(request.wlstPath, platform);
	const scriptPath = normalizeCliPath(request.scriptPath, platform);
	const cwd = normalizeCliPath(request.cwd ?? path.dirname(wlstPath), platform);

	if (platform === 'win32') {
		const comSpec = request.comSpec ?? env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe';
		return {
			label: 'WLST Offline Fast Domain Setup',
			executablePath: comSpec,
			args: ['/d', '/c', 'call', wlstPath, scriptPath],
			cwd,
			env,
		};
	}

	return {
		label: 'WLST Offline Fast Domain Setup',
		executablePath: wlstPath,
		args: [scriptPath],
		cwd,
		env,
	};
}

/**
 * Writes `scriptContent` to a restrictive temporary `.py` file under `os.tmpdir()` (or `tempDir`),
 * runs `runner(scriptPath)`, and always removes the temp script in `finally` so no credentials remain on disk.
 */
export async function withTempWlstScript<T>(
	scriptContent: string,
	runner: (scriptPath: string) => Promise<T>,
	tempDir: string = os.tmpdir()
): Promise<T> {
	fs.mkdirSync(tempDir, { recursive: true });
	const fileName = `xlogic-fast-domain-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.py`;
	const scriptPath = path.join(tempDir, fileName);
	fs.writeFileSync(scriptPath, scriptContent, { encoding: 'utf8', mode: 0o600 });
	try {
		return await runner(scriptPath);
	} finally {
		fs.rmSync(scriptPath, { force: true });
	}
}
