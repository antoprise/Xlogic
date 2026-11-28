import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_OUTPUT_DIR } from '../adapter/eclipseProjectGenerator';
import {
	ResolvedOracleHomes,
	resolveOracleHomes,
} from '../libraries/oracleLibraryResolver';
import { JDeveloperProject, JDeveloperWorkspace } from '../models/jdeveloperModel';

export type OjmakeAction = 'make' | 'rebuild';

export interface ResolvedOjmakeExecutable {
	valid: boolean;
	executablePath?: string;
	homes?: ResolvedOracleHomes;
	error?: string;
}

export interface OjmakeCommandRequest {
	executablePath: string;
	workspace: JDeveloperWorkspace;
	project?: JDeveloperProject;
	action: OjmakeAction;
	noDependencies?: boolean;
	javaHome?: string;
	baseEnv?: NodeJS.ProcessEnv;
}

export interface OjmakeCommandSpec {
	label: string;
	executablePath: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
}

export interface SafeCleanTarget {
	projectName: string;
	relativePath: string;
	dirPath: string;
}

export interface RejectedCleanTarget {
	projectName: string;
	rawPath: string;
	reason: string;
}

export interface SafeCleanPlan {
	targets: SafeCleanTarget[];
	rejectedTargets: RejectedCleanTarget[];
}

export interface SafeCleanExecutionResult {
	cleanedDirs: string[];
	skippedMissing: string[];
}

function normalizePathKey(targetPath: string, platform: NodeJS.Platform = process.platform): string {
	const resolved = path.resolve(targetPath);
	return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinOrEqual(candidatePath: string, baseDirPath: string): boolean {
	const candKey = normalizePathKey(candidatePath);
	const baseKey = normalizePathKey(baseDirPath);
	const rel = path.relative(baseKey, candKey);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isFile(targetPath: string): boolean {
	try {
		return fs.statSync(targetPath).isFile();
	} catch {
		return false;
	}
}

export function resolveOjmakeExecutable(
	jdeveloperHome?: string,
	weblogicHome?: string,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch
): ResolvedOjmakeExecutable {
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
				? ['ojmake.exe', 'ojmake64.exe']
				: ['ojmake64.exe', 'ojmake.exe']
			: ['ojmake'];

	for (const candidate of candidates) {
		const fullPath = path.join(binDir, candidate);
		if (isFile(fullPath)) {
			return {
				valid: true,
				executablePath: fullPath,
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

export function buildOjmakeEnv(
	javaHome?: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value === 'string') {
			env[key] = value;
		}
	}

	const trimmedJavaHome = (javaHome ?? '').trim();
	if (trimmedJavaHome.length === 0) {
		return env;
	}

	const resolvedJavaHome = path.resolve(trimmedJavaHome);
	const javaBinDir = path.join(resolvedJavaHome, 'bin');
	env.JAVA_HOME = resolvedJavaHome;

	const pathKey =
		Object.keys(env).find((key) => key.toLowerCase() === 'path') ??
		(platform === 'win32' ? 'Path' : 'PATH');
	const currentPath = env[pathKey];
	const separator = platform === 'win32' ? ';' : ':';
	env[pathKey] = currentPath ? `${javaBinDir}${separator}${currentPath}` : javaBinDir;

	return env;
}

export function buildOjmakeCommand(request: OjmakeCommandRequest): OjmakeCommandSpec {
	const args: string[] = [];
	if (request.action === 'rebuild') {
		args.push('-cleanall', '-rebuild');
	}
	if (request.noDependencies && request.project) {
		args.push('-nodependencies');
	}

	args.push(path.resolve(request.workspace.filePath));
	if (request.project) {
		args.push(path.resolve(request.project.filePath));
	}

	const actionTitle = request.action === 'rebuild' ? 'Rebuild' : 'Make';
	const label = request.project
		? `${actionTitle} ${request.project.name} (${request.workspace.name})`
		: `${actionTitle} ${request.workspace.name}`;

	return {
		label,
		executablePath: path.resolve(request.executablePath),
		args,
		cwd: path.resolve(request.workspace.rootDir),
		env: buildOjmakeEnv(request.javaHome, request.baseEnv),
	};
}

export function planSafeCleanTargets(
	workspace: JDeveloperWorkspace,
	targetProject?: JDeveloperProject
): SafeCleanPlan {
	const projects = targetProject ? [targetProject] : workspace.projects;
	const targets: SafeCleanTarget[] = [];
	const rejectedTargets: RejectedCleanTarget[] = [];
	const seenKeys = new Set<string>();

	const wsRoot = path.resolve(workspace.rootDir);

	for (const project of projects) {
		const projRoot = path.resolve(project.rootDir);
		const protectedDirs: Array<{ label: string; dir: string }> = [
			...project.sourcePaths.map((p) => ({ label: `source path "${p}"`, dir: path.resolve(projRoot, p) })),
			...project.webContentPaths.map((p) => ({
				label: `web content path "${p}"`,
				dir: path.resolve(projRoot, p),
			})),
			...workspace.applicationSrcPaths.map((p) => ({
				label: `application source path "${p}"`,
				dir: path.resolve(wsRoot, p),
			})),
			{ label: 'deploy directory', dir: path.join(projRoot, 'deploy') },
			{ label: 'workspace deploy directory', dir: path.join(wsRoot, 'deploy') },
			{ label: '.git directory', dir: path.join(projRoot, '.git') },
			{ label: '.settings directory', dir: path.join(projRoot, '.settings') },
		];

		const rawCandidates = [project.outputPath, DEFAULT_OUTPUT_DIR].filter(
			(val): val is string => typeof val === 'string' && val.trim().length > 0
		);

		for (const rawCandidate of rawCandidates) {
			const trimmed = rawCandidate.trim();
			const resolvedTarget = path.resolve(projRoot, trimmed);
			const key = normalizePathKey(resolvedTarget);

			if (key === normalizePathKey(projRoot) || key === normalizePathKey(wsRoot)) {
				rejectedTargets.push({
					projectName: project.name,
					rawPath: trimmed,
					reason: 'Target resolves to project or workspace root directory.',
				});
				continue;
			}

			if (!isWithinOrEqual(resolvedTarget, projRoot)) {
				rejectedTargets.push({
					projectName: project.name,
					rawPath: trimmed,
					reason: 'Target escapes project root directory.',
				});
				continue;
			}

			const overlapping = protectedDirs.find(
				(item) =>
					isWithinOrEqual(resolvedTarget, item.dir) || isWithinOrEqual(item.dir, resolvedTarget)
			);
			if (overlapping) {
				rejectedTargets.push({
					projectName: project.name,
					rawPath: trimmed,
					reason: `Target overlaps protected ${overlapping.label}.`,
				});
				continue;
			}

			if (seenKeys.has(key)) {
				continue;
			}
			seenKeys.add(key);

			targets.push({
				projectName: project.name,
				relativePath: path.relative(projRoot, resolvedTarget).replace(/\\/g, '/'),
				dirPath: resolvedTarget,
			});
		}
	}

	return { targets, rejectedTargets };
}

export async function executeSafeClean(plan: SafeCleanPlan): Promise<SafeCleanExecutionResult> {
	const cleanedDirs: string[] = [];
	const skippedMissing: string[] = [];

	for (const target of plan.targets) {
		if (!fs.existsSync(target.dirPath)) {
			skippedMissing.push(target.dirPath);
			continue;
		}
		await fs.promises.rm(target.dirPath, { recursive: true, force: true });
		cleanedDirs.push(target.dirPath);
	}

	return { cleanedDirs, skippedMissing };
}
