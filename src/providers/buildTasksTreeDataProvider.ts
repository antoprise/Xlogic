import * as vscode from 'vscode';
import { JDeveloperProject, JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';

export class BuildTaskTreeItem extends vscode.TreeItem {
	constructor(
		label: string,
		collapsibleState: vscode.TreeItemCollapsibleState,
		readonly children: BuildTaskTreeItem[] = []
	) {
		super(label, collapsibleState);
	}
}

function createActionItem(
	label: string,
	description: string,
	tooltip: string,
	iconId: string,
	commandId: string,
	workspace: JDeveloperWorkspace,
	project?: JDeveloperProject
): BuildTaskTreeItem {
	const item = new BuildTaskTreeItem(label, vscode.TreeItemCollapsibleState.None);
	item.description = description;
	item.tooltip = tooltip;
	item.iconPath = new vscode.ThemeIcon(iconId);
	item.contextValue = 'jdeveloper.buildTaskItem';
	item.command = {
		command: commandId,
		title: label,
		arguments: [{ workspace, project }],
	};
	return item;
}

function buildProjectTaskNode(
	workspace: JDeveloperWorkspace,
	project: JDeveloperProject
): BuildTaskTreeItem {
	const children: BuildTaskTreeItem[] = [
		createActionItem(
			'Make Project',
			'ojmake',
			`Make ${project.name} (${workspace.name})`,
			'play',
			'jdeveloper.makeProject',
			workspace,
			project
		),
		createActionItem(
			'Rebuild Project',
			'ojmake -cleanall -rebuild',
			`Clean and rebuild ${project.name} (${workspace.name})`,
			'refresh',
			'jdeveloper.rebuildProject',
			workspace,
			project
		),
		createActionItem(
			'Clean Project',
			'Safe Clean',
			`Clean build output directories for ${project.name}`,
			'trash',
			'jdeveloper.cleanProject',
			workspace,
			project
		),
	];

	const node = new BuildTaskTreeItem(
		project.name,
		vscode.TreeItemCollapsibleState.Collapsed,
		children
	);
	node.description = project.outputPath ?? 'classes/';
	node.tooltip = project.filePath;
	node.iconPath = new vscode.ThemeIcon('package');
	node.contextValue = 'jdeveloper.buildProjectGroup';
	return node;
}

function buildApplicationTaskNode(workspace: JDeveloperWorkspace): BuildTaskTreeItem {
	const children: BuildTaskTreeItem[] = [
		createActionItem(
			'Make Application',
			'ojmake',
			`Make entire application ${workspace.name}`,
			'play',
			'jdeveloper.makeApplication',
			workspace
		),
		createActionItem(
			'Rebuild Application',
			'ojmake -cleanall -rebuild',
			`Clean and rebuild entire application ${workspace.name}`,
			'refresh',
			'jdeveloper.rebuildApplication',
			workspace
		),
		createActionItem(
			'Clean Application',
			'Safe Clean',
			`Clean output directories across all projects in ${workspace.name}`,
			'trash',
			'jdeveloper.cleanApplication',
			workspace
		),
		...workspace.projects.map((project) => buildProjectTaskNode(workspace, project)),
	];

	const node = new BuildTaskTreeItem(
		workspace.name,
		vscode.TreeItemCollapsibleState.Expanded,
		children
	);
	node.description = `${workspace.projects.length} project(s)`;
	node.tooltip = workspace.filePath;
	node.iconPath = new vscode.ThemeIcon('folder-library');
	node.contextValue = 'jdeveloper.buildApplicationGroup';
	return node;
}

export class BuildTasksTreeDataProvider
	implements vscode.TreeDataProvider<BuildTaskTreeItem>, vscode.Disposable
{
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<
		BuildTaskTreeItem | undefined | void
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

	getTreeItem(element: BuildTaskTreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(element?: BuildTaskTreeItem): vscode.ProviderResult<BuildTaskTreeItem[]> {
		if (element) {
			return element.children;
		}
		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			return [];
		}
		return workspaces.map(buildApplicationTaskNode);
	}

	dispose(): void {
		this.serviceListener.dispose();
		this._onDidChangeTreeData.dispose();
	}
}
