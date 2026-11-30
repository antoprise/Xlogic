import * as fs from 'fs';
import * as path from 'path';

export interface JavaStackTraceLink {
	startIndex: number;
	length: number;
	className: string;
	packagePath: string;
	fileName: string;
	lineNumber: number;
	raw: string;
}

const ANSI_ESCAPE_REGEX = /\x1b\[[0-9;]*[A-Za-z]/g;
const ERROR_LINE_REGEX = /\bERROR\b|Exception\b|\bError:|Caused by:|<Error>|<Critical>|<Emergency>/;
const WARN_LINE_REGEX = /\bWARN(?:ING)?\b|<Warning>/;
const BEA_TAG_REGEX = /<BEA-\d+>/g;
const STATE_TOKEN_REGEX = /\b(RUNNING|ACTIVE)\b/g;
const STACK_FRAME_REGEX = /\bat\s+([\w.$]+)\(([^():\s]+\.java):(\d+)\)/g;

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';

const IGNORED_SCAN_DIRS = new Set([
	'node_modules',
	'.git',
	'.jdev-vscode',
	'classes',
	'deploy',
	'target',
	'out'
]);

/**
 * Removes ANSI escape sequences from a terminal/log string.
 */
export function stripAnsiCodes(text: string): string {
	return text.replace(ANSI_ESCAPE_REGEX, '');
}

/**
 * Formats a single WebLogic log line (or chunk) with ANSI colors and CRLF line endings.
 */
export function formatWebLogicLogLine(rawLine: string): string {
	const normalized = rawLine.replace(/\r?\n/g, '\r\n');
	return normalized
		.split('\r\n')
		.map((line) => formatSingleLine(line))
		.join('\r\n');
}

function formatSingleLine(line: string): string {
	if (!line) {
		return '';
	}

	let baseColor = '';
	if (ERROR_LINE_REGEX.test(line)) {
		baseColor = RED;
	} else if (WARN_LINE_REGEX.test(line)) {
		baseColor = YELLOW;
	}

	let colored = line.replace(BEA_TAG_REGEX, (tag) => `${CYAN}${tag}${RESET}${baseColor}`);

	if (!baseColor) {
		colored = colored.replace(STATE_TOKEN_REGEX, (token) => `${GREEN}${token}${RESET}`);
		return colored;
	}

	return `${baseColor}${colored}${RESET}`;
}

/**
 * Parses Java stack trace lines (e.g. `at pkg.Outer$Inner.m(Outer.java:142)`)
 * into clickable link spans against the ANSI-stripped line.
 */
export function parseJavaStackTraceLinks(line: string): JavaStackTraceLink[] {
	const clean = stripAnsiCodes(line);
	const results: JavaStackTraceLink[] = [];
	STACK_FRAME_REGEX.lastIndex = 0;

	let match: RegExpExecArray | null;
	while ((match = STACK_FRAME_REGEX.exec(clean)) !== null) {
		const fqnWithMethod = match[1];
		const fileName = match[2];
		const lineStr = match[3];
		const lineNumber = Number.parseInt(lineStr, 10);
		if (!Number.isFinite(lineNumber) || lineNumber <= 0) {
			continue;
		}

		const lastDot = fqnWithMethod.lastIndexOf('.');
		const rawClass = lastDot > 0 ? fqnWithMethod.slice(0, lastDot) : fqnWithMethod;
		const outerClass = rawClass.replace(/\$.*$/, '');
		const pkgDot = outerClass.lastIndexOf('.');
		const packageName = pkgDot > 0 ? outerClass.slice(0, pkgDot) : '';
		const packagePath = packageName ? packageName.replace(/\./g, '/') : '';

		const filePart = `${fileName}:${lineStr}`;
		const relOffset = match[0].lastIndexOf(filePart);
		const startIndex = match.index + (relOffset >= 0 ? relOffset : 0);

		results.push({
			startIndex,
			length: filePart.length,
			className: outerClass,
			packagePath,
			fileName,
			lineNumber,
			raw: filePart
		});
	}

	return results;
}

/**
 * Resolves a Java stack-trace frame to a source file path across workspace source directories.
 * Prefers exact package-path matches before falling back to a bounded filename scan.
 */
export function resolveStackTraceSourceFile(
	link: Pick<JavaStackTraceLink, 'packagePath' | 'fileName'>,
	sourceDirs: readonly string[],
	existsSyncFn: (candidatePath: string) => boolean = fs.existsSync
): string | undefined {
	const cleanDirs = Array.from(new Set(sourceDirs.filter((dir) => Boolean(dir && dir.trim()))));

	if (link.packagePath) {
		for (const dir of cleanDirs) {
			const candidate = path.join(dir, ...link.packagePath.split('/'), link.fileName);
			if (existsSyncFn(candidate)) {
				return candidate;
			}
		}
	}

	for (const dir of cleanDirs) {
		const directCandidate = path.join(dir, link.fileName);
		if (existsSyncFn(directCandidate)) {
			return directCandidate;
		}
	}

	for (const dir of cleanDirs) {
		if (!existsSyncFn(dir)) {
			continue;
		}
		const found = findFileByName(dir, link.fileName, 0, 12);
		if (found) {
			return found;
		}
	}

	return undefined;
}

function findFileByName(
	dir: string,
	targetName: string,
	depth: number,
	maxDepth: number
): string | undefined {
	if (depth > maxDepth) {
		return undefined;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return undefined;
	}

	for (const entry of entries) {
		if (entry.isFile() && entry.name === targetName) {
			return path.join(dir, entry.name);
		}
	}

	for (const entry of entries) {
		if (entry.isDirectory() && !IGNORED_SCAN_DIRS.has(entry.name)) {
			const nested = findFileByName(path.join(dir, entry.name), targetName, depth + 1, maxDepth);
			if (nested) {
				return nested;
			}
		}
	}

	return undefined;
}
