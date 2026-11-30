import * as fs from 'fs';
import * as path from 'path';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../models/jdeveloperModel';

export const SUPPORTED_WEB_EXTENSIONS = ['.jsp', '.jspx', '.html', '.xhtml'] as const;

export interface WebRunProfileCandidate {
	workspace: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile: JDeveloperDeploymentProfile;
	linkedWarProfile?: JDeveloperDeploymentProfile;
	contextRoot: string;
	label: string;
}

export interface ResolvedWebRunTarget {
	workspace: JDeveloperWorkspace;
	project: JDeveloperProject;
	filePath: string;
	webRootDir: string;
	relativeWebPath: string;
	candidates: WebRunProfileCandidate[];
}

export interface ResolveWebRunOptions {
	checkFileSystem?: boolean;
}

function normalizePathKey(targetPath: string, platform: NodeJS.Platform = process.platform): string {
	const resolved = path.resolve(targetPath);
	return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getRelativePathInside(targetPath: string, baseDir: string): string | undefined {
	const targetKey = normalizePathKey(targetPath);
	const baseKey = normalizePathKey(baseDir);
	if (targetKey === baseKey) {
		return undefined;
	}
	const relCheck = path.relative(baseKey, targetKey);
	if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
		return undefined;
	}
	// Preserve original casing from path.resolve on Windows
	const rawRel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
	return rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function isSupportedWebFile(filePath: string): boolean {
	const ext = path.extname(filePath).toLowerCase();
	return (SUPPORTED_WEB_EXTENSIONS as readonly string[]).includes(ext);
}

export function normalizeContextRoot(raw?: string): string {
	if (!raw) {
		return '';
	}
	return raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function readWebLogicXmlContextRoot(webRootDir: string): string | undefined {
	const descriptorPath = path.join(webRootDir, 'WEB-INF', 'weblogic.xml');
	try {
		if (!fs.existsSync(descriptorPath)) {
			return undefined;
		}
		const content = fs.readFileSync(descriptorPath, 'utf8');
		const match = /<context-root>\s*([^<]+?)\s*<\/context-root>/i.exec(content);
		if (!match) {
			return undefined;
		}
		const normalized = normalizeContextRoot(match[1]);
		return normalized.length > 0 ? normalized : undefined;
	} catch {
		return undefined;
	}
}

export function buildTargetWebUrl(
	host: string,
	port: number,
	contextRoot: string,
	relativeWebPath: string,
	protocol: 'http' | 'https' = 'http'
): string {
	const cleanHost = (host || '127.0.0.1').trim();
	const cleanContext = normalizeContextRoot(contextRoot);
	const cleanRelPath = relativeWebPath
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\/+/, '');

	const encodeSegments = (value: string): string =>
		value
			.split('/')
			.filter((segment) => segment.length > 0)
			.map((segment) => encodeURIComponent(segment))
			.join('/');

	const parts: string[] = [];
	if (cleanContext.length > 0) {
		parts.push(encodeSegments(cleanContext));
	}
	if (cleanRelPath.length > 0) {
		parts.push(encodeSegments(cleanRelPath));
	}

	const pathSuffix = parts.length > 0 ? `/${parts.join('/')}` : '/';
	return `${protocol}://${cleanHost}:${port}${pathSuffix}`;
}

function resolveCandidateContextRoot(
	project: JDeveloperProject,
	profile: JDeveloperDeploymentProfile,
	linkedWarProfile: JDeveloperDeploymentProfile | undefined,
	weblogicXmlContextRoot: string | undefined
): string {
	const sources = [
		linkedWarProfile?.contextRoot,
		profile.contextRoot,
		project.webContextRoot,
		weblogicXmlContextRoot,
		profile.enterpriseAppName,
		profile.name,
	];

	for (const candidate of sources) {
		const normalized = normalizeContextRoot(candidate);
		if (normalized.length > 0) {
			return normalized;
		}
	}
	return '';
}

function buildCandidatesForProject(
	workspace: JDeveloperWorkspace,
	project: JDeveloperProject,
	weblogicXmlContextRoot: string | undefined
): WebRunProfileCandidate[] {
	const earCandidates: WebRunProfileCandidate[] = [];
	const warCandidates: WebRunProfileCandidate[] = [];

	const projectFileKey = normalizePathKey(project.filePath);

	for (const appProfile of workspace.deploymentProfiles) {
		if (appProfile.profileType !== 'ear' || !appProfile.dependencies) {
			continue;
		}

		const matchingDep = appProfile.dependencies.find((dep) => {
			const resolvedDepPath = path.resolve(workspace.rootDir, dep.ownerProjectPath);
			return normalizePathKey(resolvedDepPath) === projectFileKey;
		});
		if (!matchingDep) {
			continue;
		}

		const linkedWarProfile = project.deploymentProfiles.find(
			(projProf) => projProf.name === matchingDep.profileName
		);
		const contextRoot = resolveCandidateContextRoot(
			project,
			appProfile,
			linkedWarProfile,
			weblogicXmlContextRoot
		);

		earCandidates.push({
			workspace,
			profile: appProfile,
			linkedWarProfile,
			contextRoot,
			label: `${appProfile.name} (EAR → /${contextRoot})`,
		});
	}

	// Prefer the EAR profile matching workspace.name (e.g., PMS before PMS_TEST)
	earCandidates.sort((a, b) => {
		const aPrimary = a.profile.name.toLowerCase() === workspace.name.toLowerCase() ? 0 : 1;
		const bPrimary = b.profile.name.toLowerCase() === workspace.name.toLowerCase() ? 0 : 1;
		if (aPrimary !== bPrimary) {
			return aPrimary - bPrimary;
		}
		return a.profile.name.localeCompare(b.profile.name);
	});

	for (const projProfile of project.deploymentProfiles) {
		if (projProfile.profileType !== 'war') {
			continue;
		}
		const contextRoot = resolveCandidateContextRoot(
			project,
			projProfile,
			undefined,
			weblogicXmlContextRoot
		);
		warCandidates.push({
			workspace,
			project,
			profile: projProfile,
			contextRoot,
			label: `${projProfile.name} (WAR [${project.name}] → /${contextRoot})`,
		});
	}

	return [...earCandidates, ...warCandidates];
}

export function resolveWebRunTarget(
	filePath: string,
	workspaces: readonly JDeveloperWorkspace[],
	options?: ResolveWebRunOptions
): ResolvedWebRunTarget | undefined {
	const resolvedFile = path.resolve(filePath);
	const checkFs = options?.checkFileSystem !== false;

	for (const workspace of workspaces) {
		for (const project of workspace.projects) {
			// JDeveloper defaults web content to `public_html/` even when webContentSet is omitted in .jpr
			const effectiveWebRoots =
				project.webContentPaths.length > 0 ? project.webContentPaths : ['public_html'];

			for (const rawWebRoot of effectiveWebRoots) {
				const webRootDir = path.resolve(project.rootDir, rawWebRoot);
				const relativeWebPath = getRelativePathInside(resolvedFile, webRootDir);
				if (!relativeWebPath) {
					continue;
				}

				const weblogicXmlContextRoot = checkFs
					? readWebLogicXmlContextRoot(webRootDir)
					: undefined;
				const candidates = buildCandidatesForProject(
					workspace,
					project,
					weblogicXmlContextRoot
				);

				return {
					workspace,
					project,
					filePath: resolvedFile,
					webRootDir,
					relativeWebPath,
					candidates,
				};
			}
		}
	}

	return undefined;
}
