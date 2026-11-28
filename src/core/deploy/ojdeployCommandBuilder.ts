import * as fs from 'fs';
import * as path from 'path';
import { buildOjmakeEnv } from '../build/ojmakeCommandBuilder';
import {
	ResolvedOracleHomes,
	resolveOracleHomes,
} from '../libraries/oracleLibraryResolver';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../models/jdeveloperModel';

export type OjdeployMode = 'deploy' | 'deployNoCompile' | 'cleanAndDeploy';

export interface ResolvedOjdeployExecutable {
	valid: boolean;
	executablePath?: string;
	homes?: ResolvedOracleHomes;
	error?: string;
}

export interface OjdeployCommandRequest {
	executablePath: string;
	workspace: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile: JDeveloperDeploymentProfile;
	mode?: OjdeployMode;
	javaHome?: string;
	baseEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}

export interface OjdeployCommandSpec {
	label: string;
	mode: OjdeployMode;
	executablePath: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
	expectedArchivePath?: string;
}

const WROTE_MODULE_PATTERN = /\bWrote\s+[\w\s]+?Module\s+to\s+(.+?)\s*$/i;

function isFile(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isFile();
	} catch {
		return false;
	}
}

/**
 * Normalizes CLI paths for the target platform.
 * On Windows, Oracle's ojdeploy64.exe launcher requires backslashes (`\`)
 * and can fail with a native dialog if forward slashes (`/`) are passed.
 */
export function normalizeCliPath(
	targetPath: string,
	platform: NodeJS.Platform = process.platform
): string {
	const trimmed = targetPath.trim();
	if (platform === 'win32') {
		const backslashed = trimmed.replace(/\//g, '\\');
		return path.win32.normalize(path.win32.resolve(backslashed));
	}
	return path.resolve(trimmed);
}

export function resolveOjdeployExecutable(
	jdeveloperHome?: string,
	weblogicHome?: string,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch
): ResolvedOjdeployExecutable {
	const homes = resolveOracleHomes(jdeveloperHome, weblogicHome);
	if (!homes.valid || !homes.jdevHome) {
		return {
			valid: false,
			homes,
			error: homes.error ?? 'Invalid JDeveloper Home configuration.',
		};
	}

	const binDir = path.join(homes.jdevHome, 'jdev', 'bin');
	const candidates =
		platform === 'win32'
			? arch === 'ia32'
				? ['ojdeploy.exe', 'ojdeploy64.exe']
				: ['ojdeploy64.exe', 'ojdeploy.exe']
			: ['ojdeploy'];

	for (const candidate of candidates) {
		const fullPath = path.join(binDir, candidate);
		if (isFile(fullPath)) {
			return {
				valid: true,
				executablePath: normalizeCliPath(fullPath, platform),
				homes,
			};
		}
	}

	return {
		valid: false,
		homes,
		error: `Could not find ${candidates.join(' or ')} under "${binDir}".`,
	};
}

export function resolveExpectedArchivePath(
	workspace: JDeveloperWorkspace,
	profile: JDeveloperDeploymentProfile,
	project?: JDeveloperProject,
	platform: NodeJS.Platform = process.platform
): string | undefined {
	const rawArchive = profile.archivePath?.trim();
	if (!rawArchive) {
		return undefined;
	}

	let baseDir = workspace.rootDir;
	if (profile.scope === 'project') {
		const ownerProject =
			project ??
			workspace.projects.find((candidate) => candidate.name === profile.ownerProject);
		if (ownerProject) {
			baseDir = ownerProject.rootDir;
		}
	}

	if (platform === 'win32') {
		const resolved = path.win32.resolve(
			baseDir.replace(/\//g, '\\'),
			rawArchive.replace(/\//g, '\\')
		);
		return path.win32.normalize(resolved);
	}

	return path.resolve(baseDir, rawArchive);
}

export function buildOjdeployCommand(request: OjdeployCommandRequest): OjdeployCommandSpec {
	const mode: OjdeployMode = request.mode ?? 'deploy';
	const platform: NodeJS.Platform = request.platform ?? process.platform;

	const executablePath = normalizeCliPath(request.executablePath, platform);
	const workspacePath = normalizeCliPath(request.workspace.filePath, platform);
	const cwd = normalizeCliPath(request.workspace.rootDir, platform);

	const args: string[] = ['-profile', request.profile.name, '-workspace', workspacePath];

	let projectName: string | undefined;
	if (request.profile.scope === 'project') {
		projectName = (request.project?.name ?? request.profile.ownerProject ?? '').trim();
		if (projectName.length === 0) {
			throw new Error(
				`Project-level deployment profile "${request.profile.name}" is missing an owner project name.`
			);
		}
		args.push('-project', projectName);
	}

	if (mode === 'deployNoCompile') {
		args.push('-nocompile', '-forcerewrite');
	} else if (mode === 'cleanAndDeploy') {
		args.push('-clean', '-forcerewrite');
	} else {
		args.push('-forcerewrite');
	}

	const actionPrefix = mode === 'cleanAndDeploy' ? 'Clean & Deploy' : 'Deploy';
	const modeSuffix = mode === 'deployNoCompile' ? ' (No Compile)' : '';
	const targetLabel =
		request.profile.scope === 'project' && projectName
			? `${request.profile.name} [${projectName}]`
			: `${request.profile.name} (${request.workspace.name})`;

	const expectedArchivePath = resolveExpectedArchivePath(
		request.workspace,
		request.profile,
		request.project,
		platform
	);

	const env = buildOjmakeEnv(request.javaHome, request.baseEnv, platform);

	const spec: OjdeployCommandSpec = {
		label: `${actionPrefix} ${targetLabel}${modeSuffix}`,
		mode,
		executablePath,
		args,
		cwd,
		env,
	};
	if (expectedArchivePath) {
		spec.expectedArchivePath = expectedArchivePath;
	}
	return spec;
}

export function parseWrittenArchivePath(
	line: string,
	platform: NodeJS.Platform = process.platform
): string | undefined {
	const match = WROTE_MODULE_PATTERN.exec(line.trim());
	if (!match) {
		return undefined;
	}

	let rawTarget = match[1].trim();
	if (
		(rawTarget.startsWith('"') && rawTarget.endsWith('"')) ||
		(rawTarget.startsWith("'") && rawTarget.endsWith("'"))
	) {
		rawTarget = rawTarget.slice(1, -1).trim();
	}
	if (rawTarget.length === 0) {
		return undefined;
	}

	if (/^file:/i.test(rawTarget)) {
		rawTarget = rawTarget.replace(/^file:\/{0,2}/i, '');
		if (/^\/[A-Za-z]:[\\/]/.test(rawTarget)) {
			rawTarget = rawTarget.slice(1);
		}
		try {
			rawTarget = decodeURIComponent(rawTarget);
		} catch {
			// Keep original text if percent-encoding is malformed
		}
	}

	return normalizeCliPath(rawTarget, platform);
}

export function extractWrittenArchivePaths(
	lines: readonly string[],
	platform: NodeJS.Platform = process.platform
): string[] {
	const results: string[] = [];
	const seen = new Set<string>();

	for (const line of lines) {
		const parsed = parseWrittenArchivePath(line, platform);
		if (!parsed) {
			continue;
		}
		const key = platform === 'win32' ? parsed.toLowerCase() : parsed;
		if (!seen.has(key)) {
			seen.add(key);
			results.push(parsed);
		}
	}

	return results;
}
