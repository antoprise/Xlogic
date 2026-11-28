import * as path from 'path';
import * as vscode from 'vscode';
import { resolveExpectedArchivePath } from '../core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';

export class DeploymentProfileTreeItem extends vscode.TreeItem {
	constructor(
		label: string,
		collapsibleState: vscode.TreeItemCollapsibleState,
		readonly children: DeploymentProfileTreeItem[] = [],
		readonly workspace?: JDeveloperWorkspace,
		readonly project?: JDeveloperProject,
		readonly profile?: JDeveloperDeploymentProfile
	) {
		super(label, collapsibleState);
	}
}

function formatProfileDescription(profile: JDeveloperDeploymentProfile): string {
	const typeLabel =
		profile.profileType === 'unknown' ? 'ARCHIVE' : profile.profileType.toUpperCase();
	const archiveFile = profile.archivePath ? path.basename(profile.archivePath) : undefined;
	const base = archiveFile ? `${typeLabel} • ${archiveFile}` : typeLabel;
	if (profile.contextRoot) {
		return `${base} (/${profile.contextRoot})`;
	}
	return base;
}

function buildProfileTooltip(
	workspace: JDeveloperWorkspace,
	profile: JDeveloperDeploymentProfile,
	project?: JDeveloperProject
): string {
	const resolvedArchive = resolveExpectedArchivePath(workspace, profile, project);
	const lines: Array<string | undefined> = [
		`Profile: ${profile.name}`,
		profile.scope === 'application'
			? `Scope: Application (${workspace.name})`
			: `Scope: Project (${project?.name ?? profile.ownerProject ?? 'unknown'})`,
		`Type: ${profile.profileType.toUpperCase()}${profile.profileClass ? ` (${profile.profileClass})` : ''}`,
		resolvedArchive ? `Output: ${resolvedArchive}` : undefined,
		profile.enterpriseAppName ? `Enterprise App: ${profile.enterpriseAppName}` : undefined,
		profile.contextRoot ? `Context Root: /${profile.contextRoot}` : undefined,
	];

	if (profile.dependencies && profile.dependencies.length > 0) {
		const depSummary = profile.dependencies
			.map((dep) => `${path.basename(dep.ownerProjectPath, '.jpr')}:${dep.profileName}`)
			.join(', ');
		lines.push(`Dependencies: ${depSummary}`);
	}

	return lines.filter((line): line is string => line !== undefined).join('\n');
}

function buildProfileLeaf(
	workspace: JDeveloperWorkspace,
	profile: JDeveloperDeploymentProfile,
	project?: JDeveloperProject
): DeploymentProfileTreeItem {
	const item = new DeploymentProfileTreeItem(
		profile.name,
		vscode.TreeItemCollapsibleState.None,
		[],
		workspace,
		project,
		profile
	);
	item.description = formatProfileDescription(profile);
	item.tooltip = buildProfileTooltip(workspace, profile, project);
	item.iconPath = new vscode.ThemeIcon('file-zip');
	item.contextValue = 'jdeveloper.deploymentProfile';
	return item;
}

function buildApplicationProfilesNode(
	workspace: JDeveloperWorkspace
): DeploymentProfileTreeItem {
	const children: DeploymentProfileTreeItem[] = [];

	if (workspace.deploymentProfiles.length > 0) {
		const appProfileItems = workspace.deploymentProfiles.map((profile) =>
			buildProfileLeaf(workspace, profile)
		);
		const appGroup = new DeploymentProfileTreeItem(
			'Application Profiles',
			vscode.TreeItemCollapsibleState.Expanded,
			appProfileItems,
			workspace
		);
		appGroup.description = `${appProfileItems.length}`;
		appGroup.iconPath = new vscode.ThemeIcon('layers');
		appGroup.contextValue = 'jdeveloper.deployAppProfilesGroup';
		children.push(appGroup);
	}

	for (const project of workspace.projects) {
		if (project.deploymentProfiles.length === 0) {
			continue;
		}
		const projectProfileItems = project.deploymentProfiles.map((profile) =>
			buildProfileLeaf(workspace, profile, project)
		);
		const projectGroup = new DeploymentProfileTreeItem(
			project.name,
			vscode.TreeItemCollapsibleState.Expanded,
			projectProfileItems,
			workspace,
			project
		);
		projectGroup.description = `${projectProfileItems.length} profile(s)`;
		projectGroup.tooltip = project.filePath;
		projectGroup.iconPath = new vscode.ThemeIcon('package');
		projectGroup.contextValue = 'jdeveloper.deployProjectGroup';
		children.push(projectGroup);
	}

	const totalProfiles =
		workspace.deploymentProfiles.length +
		workspace.projects.reduce((sum, proj) => sum + proj.deploymentProfiles.length, 0);

	if (children.length === 0) {
		const emptyLeaf = new DeploymentProfileTreeItem(
			'No deployment profiles defined',
			vscode.TreeItemCollapsibleState.None
		);
		emptyLeaf.iconPath = new vscode.ThemeIcon('info');
		children.push(emptyLeaf);
	}

	const appNode = new DeploymentProfileTreeItem(
		workspace.name,
		vscode.TreeItemCollapsibleState.Expanded,
		children,
		workspace
	);
	appNode.description = `${totalProfiles} profile(s)`;
	appNode.tooltip = workspace.filePath;
	appNode.iconPath = new vscode.ThemeIcon('folder-library');
	appNode.contextValue = 'jdeveloper.deployApplicationGroup';
	return appNode;
}

export class DeploymentProfilesTreeDataProvider
	implements vscode.TreeDataProvider<DeploymentProfileTreeItem>, vscode.Disposable
{
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<
		DeploymentProfileTreeItem | undefined | void
	>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
	private readonly serviceListener: vscode.Disposable;

	constructor(private readonly discoveryService: ApplicationDiscoveryService) {
		this.serviceListener = this.discoveryService.onDidChange(() => {
			this._onDidChangeTreeData.fire();
		});
	}

	refresh(): void {
		this._onDidChangeTreeData.fire();
	}

	getTreeItem(element: DeploymentProfileTreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(
		element?: DeploymentProfileTreeItem
	): vscode.ProviderResult<DeploymentProfileTreeItem[]> {
		if (element) {
			return element.children;
		}
		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			return [];
		}
		return workspaces.map(buildApplicationProfilesNode);
	}

	dispose(): void {
		this.serviceListener.dispose();
		this._onDidChangeTreeData.dispose();
	}
}
