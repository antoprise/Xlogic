import * as fs from 'fs';
import * as path from 'path';
import { JDeveloperDeploymentProfile, JDeveloperProject, JDeveloperWorkspace } from '../models/jdeveloperModel';
import {
	getHash,
	getHashes,
	getList,
	getUrl,
	getUrlPaths,
	getValue,
	isRecord,
	JdevHashNode,
	parseDeploymentProfiles,
	parseJdevXml,
} from '../xml/jdevXmlHelper';
import { ParseOptions, parseJprFile } from './jprParser';

export interface ParsedJwsMetadata {
	name: string;
	filePath: string;
	rootDir: string;
	applicationSrcPaths: string[];
	serverBinding?: string;
	projectRefs: string[];
	deploymentProfiles: JDeveloperDeploymentProfile[];
}

export function parseJwsContent(xmlContent: string, filePath: string): ParsedJwsMetadata {
	const parsed = parseJdevXml(xmlContent);
	const rawWorkspace = parsed['jws:workspace'];
	if (!isRecord(rawWorkspace)) {
		throw new Error(`Not a valid JDeveloper .jws file (missing <jws:workspace> root): ${filePath}`);
	}

	const workspaceRoot = rawWorkspace as JdevHashNode;
	const resolvedPath = path.resolve(filePath);
	const rootDir = path.dirname(resolvedPath);
	const name = path.basename(resolvedPath, path.extname(resolvedPath));

	const projectRefs: string[] = [];
	for (const childHash of getHashes(getList(workspaceRoot, 'listOfChildren'))) {
		const childPath = getUrl(childHash, 'URL')?.['@_path'];
		if (childPath) {
			projectRefs.push(childPath);
		}
	}

	const pathsConfig = getHash(workspaceRoot, 'oracle.jdeveloper.model.PathsConfiguration');
	const appSrcSet = getHash(pathsConfig, 'ApplicationSrcContentSet');
	const applicationSrcPaths = getUrlPaths(getList(appSrcSet, 'url-path'));

	const adrsProps = getHash(workspaceRoot, 'adrs-workspace-properties');
	const serverBinding = adrsProps ? getValue(adrsProps, 'adrs-instance-binding') : undefined;

	const deploymentProfiles = parseDeploymentProfiles(workspaceRoot, 'application');

	const result: ParsedJwsMetadata = {
		name,
		filePath: resolvedPath,
		rootDir,
		applicationSrcPaths,
		projectRefs,
		deploymentProfiles,
	};

	if (serverBinding) {
		result.serverBinding = serverBinding;
	}

	return result;
}

export async function parseJwsFile(
	filePath: string,
	options?: ParseOptions
): Promise<JDeveloperWorkspace> {
	const xmlContent = await fs.promises.readFile(filePath, 'utf8');
	const meta = parseJwsContent(xmlContent, filePath);
	const warnings: string[] = [];
	const checkFs = options?.checkFileSystem !== false;

	if (checkFs) {
		for (const appSrc of meta.applicationSrcPaths) {
			const resolvedSrc = path.resolve(meta.rootDir, appSrc);
			if (!fs.existsSync(resolvedSrc)) {
				warnings.push(`Application source path not found on disk: ${appSrc}`);
			}
		}
	}

	const projects: JDeveloperProject[] = [];
	for (const projectRef of meta.projectRefs) {
		const resolvedJprPath = path.resolve(meta.rootDir, projectRef);
		if (!fs.existsSync(resolvedJprPath)) {
			warnings.push(`Referenced project file not found: ${projectRef}`);
			continue;
		}
		try {
			const project = await parseJprFile(resolvedJprPath, options);
			projects.push(project);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			warnings.push(`Failed to parse project "${projectRef}": ${message}`);
		}
	}

	const workspace: JDeveloperWorkspace = {
		name: meta.name,
		filePath: meta.filePath,
		rootDir: meta.rootDir,
		applicationSrcPaths: meta.applicationSrcPaths,
		projects,
		deploymentProfiles: meta.deploymentProfiles,
		warnings,
	};

	if (meta.serverBinding) {
		workspace.serverBinding = meta.serverBinding;
	}

	return workspace;
}
