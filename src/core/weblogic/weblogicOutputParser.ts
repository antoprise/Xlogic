/**
 * Pure log-masking and stdout/stderr parser utilities for `weblogic.Deployer` and WLST output.
 */

export interface VersionedAppReference {
	name: string;
	appVersion?: string;
}

const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
	/\bAuthentication\s+(?:denied|failed)\b/i,
	/\bFailed\s+to\s+authenticate\b/i,
	/\bInvalid\s+user\s*name\s+or\s+password\b/i,
	/\bIncorrect\s+user\s*name\s+or\s+password\b/i,
	/\bUser:?\s+[^\r\n,]+,?\s+failed\s+to\s+be\s+authenticated\b/i,
	/\b(?:Security|BEA)-?0?9030[234]\b/i,
	/\bFailedLoginException\b/i,
	/\bjavax\.security\.auth\.login\.LoginException\b/i,
	/\bUser:?\s+[^\r\n]+?\s+is\s+locked\b/i,
	/\bBoot\s+identity\s+not\s+valid\b/i,
];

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
 * Splits a WebLogic deployment entry such as `CFS#20261105_v1` or
 * `CFS [Version=20261105_v1]` into its base application name and optional version.
 */
export function parseVersionedAppReference(entry: string): VersionedAppReference {
	const trimmed = entry.trim();
	const bracketMatch = /^(.+?)\s*\[Version\s*=\s*([^\]]+)\]$/i.exec(trimmed);
	if (bracketMatch) {
		const name = bracketMatch[1].trim();
		const appVersion = bracketMatch[2].trim();
		return appVersion.length > 0 ? { name, appVersion } : { name };
	}

	const hashIdx = trimmed.indexOf('#');
	if (hashIdx > 0) {
		const name = trimmed.slice(0, hashIdx).trim();
		const appVersion = trimmed.slice(hashIdx + 1).trim();
		return appVersion.length > 0 ? { name, appVersion } : { name };
	}

	return { name: trimmed };
}

/**
 * Extracts the active version identifier from WebLogic `[Deployer:149082]` output
 * when deploying an unversioned archive/directory over a previously versioned app.
 */
export function extractPreviouslyDeployedVersion(output: string): string | undefined {
	const quotedMatch = /previously\s+deployed\s+with\s+version\s+["']([^"'\r\n]+)["']/i.exec(
		output
	);
	if (quotedMatch) {
		const ver = quotedMatch[1].trim();
		return ver.length > 0 ? ver : undefined;
	}
	const unquotedMatch = /previously\s+deployed\s+with\s+version\s+([^\s"'.,;)\r\n]+)/i.exec(
		output
	);
	if (unquotedMatch) {
		const ver = unquotedMatch[1].trim();
		return ver.length > 0 ? ver : undefined;
	}
	return undefined;
}

/**
 * Strictly identifies WebLogic / WLST authentication errors.
 * Never matches deployment version conflicts (`[Deployer:149082]`), JNDI lookups,
 * network failures, or general CLI errors.
 */
export function isWebLogicAuthError(output: string): boolean {
	if (!output || output.trim().length === 0) {
		return false;
	}
	return AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(output));
}

function truncateErrorSummary(line: string, maxLen = 220): string {
	return line.length > maxLen ? `${line.slice(0, maxLen - 3)}...` : line;
}

/**
 * Extracts a concise single-line summary of the root error from WebLogic/WLST output.
 */
export function extractWebLogicErrorSummary(output: string): string | undefined {
	if (!output || output.trim().length === 0) {
		return undefined;
	}
	const lines = output
		.split(/\r?\n/)
		.map((raw) => maskSensitiveLogLine(raw.trim()))
		.filter((line) => line.length > 0);

	const matchers: readonly ((line: string) => boolean)[] = [
		(line) => /\[Deployer:\d+\]/i.test(line),
		(line) => isWebLogicAuthError(line),
		(line) =>
			/\b(?:WLSTException|Unable\s+to\s+connect|NameNotFoundException|DeploymentException|ModuleException|Connection\s+refused|Destination\s+unreachable)\b/i.test(
				line
			),
		(line) => /^(?:ERROR:|Exception\b)/i.test(line),
	];

	for (const matcher of matchers) {
		const hit = lines.find(matcher);
		if (hit) {
			return truncateErrorSummary(hit);
		}
	}

	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (
			/^weblogic\.Deployer\s+invoked\s+with\s+options:/i.test(line) ||
			/^Java\s+HotSpot/i.test(line) ||
			/^<[^>]+>\s*<Info>/i.test(line)
		) {
			continue;
		}
		return truncateErrorSummary(line);
	}
	return undefined;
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
		// Indented lines or standalone app name entries (including `[Version=...]`) from `-listapps`
		if (/^[\s]*[A-Za-z0-9._#\- ()[\]=]+$/.test(rawLine)) {
			if (!seen.has(trimmed)) {
				seen.add(trimmed);
				apps.push(trimmed);
			}
		}
	}

	return apps;
}
