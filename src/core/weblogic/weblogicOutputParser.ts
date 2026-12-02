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
 * Detects WebLogic/WLST responses indicating a server shutdown/suspension is already in progress.
 */
export function isServerAlreadyStoppingError(output: string): boolean {
	if (!output || output.trim().length === 0) {
		return false;
	}
	return (
		/\bpresent\s+state\s+(?:SUSPENDING|FORCE_SUSPENDING|SHUTTING_DOWN|SHUTDOWN)\b/i.test(output) ||
		/\balready\s+(?:shutting\s+down|suspending)\b/i.test(output) ||
		/\b(?:in|current)\s+state\s+(?:SUSPENDING|FORCE_SUSPENDING|SHUTTING_DOWN)\b/i.test(output)
	);
}

/**
 * Detects WebLogic `[Deployer:149163]` edit lock contention errors.
 */
export function isEditLockError(output: string): boolean {
	if (!output || output.trim().length === 0) {
		return false;
	}
	return (
		/\[Deployer:149163\]|\bdomain\s+edit\s+lock\s+is\s+owned\b|\bedit\s+lock\s+is\s+owned\b|\bexclusive\s+access\s+to\s+the\s+edit\s+lock\b/i.test(
			output
		)
	);
}

/**
 * Identifies WebLogic deployment failures caused by a conflicting existing deployment
 * of the target application (version mismatch, staging-mode mismatch, source-path mismatch,
 * archived vs exploded mismatch, or stuck invalid state) where undeploying the matching
 * app and retrying `-deploy` can safely recover.
 * Excludes auth failures, edit locks, connectivity failures, and runtime app exceptions.
 */
export function isExistingDeploymentConflictError(output: string): boolean {
	if (!output || output.trim().length === 0) {
		return false;
	}
	if (
		isWebLogicAuthError(output) ||
		isEditLockError(output) ||
		/\b(?:Connection\s+refused|Destination\s+unreachable|Unable\s+to\s+connect|ConnectException|UnknownHostException)\b/i.test(
			output
		) ||
		/\b(?:ClassNotFoundException|NoClassDefFoundError|NoSuchMethodError|UnsupportedClassVersionError|SQLException|NamingException|NameNotFoundException|NameAlreadyBoundException|LinkException)\b/i.test(
			output
		) ||
		/\bpreviously\s+bound\s+from\s+another\s+application\b/i.test(output)
	) {
		return false;
	}

	return (
		extractPreviouslyDeployedVersion(output) !== undefined ||
		/\[Deployer:(?:149080|149082|149164)\]/i.test(output) ||
		isAlreadyDeployedError(output) ||
		/\bcannot\s+change\s+(?:the\s+)?staging\s+mode\b/i.test(output) ||
		/\bstaging\s+mode\b.*\b(?:cannot|differ|mismatch|incompatible)\b/i.test(output) ||
		/\bsource\s*(?:path|location)?\b.*\b(?:mismatch|does\s+not\s+match|cannot\s+be\s+changed|differs)\b/i.test(
			output
		) ||
		/\bcannot\s+(?:redeploy|deploy)\b.*\b(?:archived|archive|exploded|directory|version)\b/i.test(
			output
		) ||
		/\b(?:not\s+in\s+a\s+valid\s+state|invalid\s+state|cannot\s+be\s+redeployed|unable\s+to\s+redeploy)\b/i.test(
			output
		) ||
		/\bapplication\s+["']?[^"'\r\n]+["']?\s+(?:is\s+)?currently\s+(?:in\s+)?(?:state\s+)?(?:PREPARED|FAILED|NEW|ADMIN)\b/i.test(
			output
		)
	);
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

function isInformationalDeployerLine(line: string): boolean {
	return (
		/^weblogic\.Deployer\s+invoked\s+with\s+options:/i.test(line) ||
		/^Java\s+HotSpot/i.test(line) ||
		/^\[jvm-warning\]/i.test(line) ||
		/^<[^>]+>\s*<(?:Info|Notice)>/i.test(line) ||
		/^Task\s+\d+\s+(?:initiated|failed):/i.test(line) ||
		/\[Deployer:(?:149023|149026|149074|149191|149192)\]/i.test(line) ||
		/^Target\s+state:.*(?:completed|initiated)\b/i.test(line)
	);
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
	const candidateLines = lines.filter((line) => !isInformationalDeployerLine(line));

	const authHit = candidateLines.find((line) => isWebLogicAuthError(line));
	if (authHit) {
		return truncateErrorSummary(authHit);
	}

	for (let i = candidateLines.length - 1; i >= 0; i--) {
		if (/^Caused\s+by:\s*.+/i.test(candidateLines[i])) {
			return truncateErrorSummary(candidateLines[i]);
		}
	}

	const secondaryMatchers: readonly ((line: string) => boolean)[] = [
		(line) =>
			/\b(?:ClassNotFoundException|NoClassDefFoundError|NoSuchMethodError|UnsupportedClassVersionError|NameNotFoundException|NamingException|SQLException|WLSTException)\b/i.test(
				line
			),
		(line) => /\[Deployer:(?!149023\b|149026\b|149074\b|149191\b|149192\b)\d+\]/i.test(line),
		(line) => /\b(?:DeploymentException|ModuleException|ManagementException)\b/i.test(line),
		(line) =>
			/\b(?:Unable\s+to\s+connect|Connection\s+refused|Destination\s+unreachable)\b/i.test(
				line
			) || /^Target\s+state:.*\bfailed\b/i.test(line),
		(line) =>
			/^(?:ERROR:|Error:|Exception\b|[a-z][a-z0-9_.]*\.[A-Za-z0-9_$]*(?:Exception|Error)\b)/i.test(
				line
			),
	];

	for (const matcher of secondaryMatchers) {
		const hit = candidateLines.find(matcher);
		if (hit) {
			return truncateErrorSummary(hit);
		}
	}

	for (let i = candidateLines.length - 1; i >= 0; i--) {
		const line = candidateLines[i];
		if (/^at\s+/.test(line) || /^\.\.\.\s+\d+\s+more\b/.test(line)) {
			continue;
		}
		return truncateErrorSummary(line);
	}

	for (let i = lines.length - 1; i >= 0; i--) {
		if (/^Task\s+\d+\s+failed:/i.test(lines[i])) {
			return truncateErrorSummary(lines[i]);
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
