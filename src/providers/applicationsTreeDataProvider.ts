import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isManagedGeneratedContent } from '../core/adapter/eclipseProjectGenerator';
import {
	JDeveloperLibraryRef,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';

export class ApplicationTreeItem extends vscode.TreeItem {
	constructor(
		label: string,
		collapsibleState: vscode.TreeItemCollapsibleState,
		readonly children: ApplicationTreeItem[] = [],
		readonly workspace?: JDeveloperWorkspace,
		readonly project?: JDeveloperProject
	) {
		super(label, collapsibleState);
	}
}

function createOpenFileCommand(filePath: string, title: string): vscode.Command {
	return {
		command: 'vscode.open',
		title,
		arguments: [vscode.Uri.file(filePath), { preview: true }],
	};
}

function createLeafItem(
	label: string,
	description?: string,
	tooltip?: string,
	iconId?: string
): ApplicationTreeItem {
	const item = new ApplicationTreeItem(label, vscode.TreeItemCollapsibleState.None);
	if (description !== undefined) {
		item.description = description;
	}
	if (tooltip !== undefined) {
		item.tooltip = tooltip;
	}
	if (iconId !== undefined) {
		item.iconPath = new vscode.ThemeIcon(iconId);
	}
	return item;
}

function buildLibraryItems(libraries: readonly JDeveloperLibraryRef[]): ApplicationTreeItem[] {
	return libraries.map((lib) => {
		const desc = lib.exported ? `${lib.kind}, exported` : lib.kind;
		const tooltipLines = [`Library: ${lib.id}`, `Kind: ${lib.kind}`, `Exported: ${lib.exported}`];
		if (lib.classPaths.length > 0) {
			tooltipLines.push(`ClassPaths:\n- ${lib.classPaths.join('\n- ')}`);
		}
		return createLeafItem(lib.id, desc, tooltipLines.join('\n'), 'library');
	});
}

function buildProjectChildren(project: JDeveloperProject): ApplicationTreeItem[] {
	const items: ApplicationTreeItem[] = [];

	const excludeCount = project.sourcePatternFilters.filter((f) => f.startsWith('-')).length;
	const sourceChildren = project.sourcePaths.map((srcPath) => {
		const desc = excludeCount > 0 ? `${excludeCount} exclude filter(s)` : undefined;
		return createLeafItem(srcPath, desc, path.resolve(project.rootDir, srcPath), 'folder');
	});
	const sourceGroup = new ApplicationTreeItem(
		`Source Paths (${project.sourcePaths.length})`,
		sourceChildren.length > 0
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None,
		sourceChildren
	);
	sourceGroup.iconPath = new vscode.ThemeIcon('file-directory');
	items.push(sourceGroup);

	if (project.webContentPaths.length > 0) {
		const webChildren = project.webContentPaths.map((webPath) =>
			createLeafItem(webPath, undefined, path.resolve(project.rootDir, webPath), 'globe')
		);
		const webGroup = new ApplicationTreeItem(
			`Web Content (${project.webContentPaths.length})`,
			vscode.TreeItemCollapsibleState.Collapsed,
			webChildren
		);
		if (project.webContextRoot) {
			webGroup.description = `/${project.webContextRoot}`;
		}
		webGroup.iconPath = new vscode.ThemeIcon('globe');
		items.push(webGroup);
	}

	if (project.outputPath) {
		items.push(
			createLeafItem(
				'Output Path',
				project.outputPath,
				path.resolve(project.rootDir, project.outputPath),
				'output'
			)
		);
	}

	const libraryChildren = buildLibraryItems(project.libraries);
	const librariesGroup = new ApplicationTreeItem(
		`Libraries (${project.libraries.length})`,
		libraryChildren.length > 0
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None,
		libraryChildren
	);
	librariesGroup.iconPath = new vscode.ThemeIcon('library');
	items.push(librariesGroup);

	if (project.projectDependencies.length > 0) {
		const depChildren = project.projectDependencies.map((dep) => {
			const depName = path.basename(dep.projectPath, path.extname(dep.projectPath));
			return createLeafItem(
				depName,
				dep.projectPath,
				path.resolve(project.rootDir, dep.projectPath),
				'references'
			);
		});
		const depsGroup = new ApplicationTreeItem(
			`Project Dependencies (${project.projectDependencies.length})`,
			vscode.TreeItemCollapsibleState.Collapsed,
			depChildren
		);
		depsGroup.iconPath = new vscode.ThemeIcon('references');
		items.push(depsGroup);
	}

	if (project.warnings.length > 0) {
		const warningChildren = project.warnings.map((warning) =>
			createLeafItem(warning, undefined, warning, 'warning')
		);
		const warningsGroup = new ApplicationTreeItem(
			`Warnings (${project.warnings.length})`,
			vscode.TreeItemCollapsibleState.Collapsed,
			warningChildren
		);
		warningsGroup.iconPath = new vscode.ThemeIcon('warning');
		items.push(warningsGroup);
	}

	return items;
}

function isProjectJavaSynced(projectRootDir: string): boolean {
	try {
		const dotProject = path.join(projectRootDir, '.project');
		const dotClasspath = path.join(projectRootDir, '.classpath');
		if (!fs.existsSync(dotProject) || !fs.existsSync(dotClasspath)) {
			return false;
		}
		return isManagedGeneratedContent(fs.readFileSync(dotProject, 'utf8'));
	} catch {
		return false;
	}
}

function buildProjectNode(
	workspace: JDeveloperWorkspace,
	project: JDeveloperProject
): ApplicationTreeItem {
	const children = buildProjectChildren(project);
	const synced = isProjectJavaSynced(project.rootDir);
	const node = new ApplicationTreeItem(
		project.name,
		vscode.TreeItemCollapsibleState.Collapsed,
		children,
		workspace,
		project
	);
	const techSummary = project.technologyScope.slice(0, 3).join(', ');
	node.description = techSummary
		? `${path.basename(project.filePath)} · ${techSummary}`
		: path.basename(project.filePath);
	node.tooltip = [
		`Project: ${project.name}`,
		`File: ${project.filePath}`,
		`Java Adapter: ${synced ? 'Synced (.project/.classpath)' : 'Not synced'}`,
		`Technologies: ${project.technologyScope.join(', ') || 'none'}`,
		`Encoding: ${project.encoding ?? 'default'}`,
		`Output: ${project.outputPath ?? 'none'}`,
		project.jdkReference?.version ? `Declared JDK (legacy): ${project.jdkReference.version}` : undefined,
	]
		.filter((line): line is string => line !== undefined)
		.join('\n');
	node.iconPath = new vscode.ThemeIcon('package');
	node.contextValue = 'jdeveloper.project';
	node.command = createOpenFileCommand(project.filePath, 'Open .jpr File');
	return node;
}

function buildApplicationNode(workspace: JDeveloperWorkspace): ApplicationTreeItem {
	const children: ApplicationTreeItem[] = workspace.projects.map((project) =>
		buildProjectNode(workspace, project)
	);

	if (workspace.warnings.length > 0) {
		const warningChildren = workspace.warnings.map((warning) =>
			createLeafItem(warning, undefined, warning, 'warning')
		);
		const warningsGroup = new ApplicationTreeItem(
			`Warnings (${workspace.warnings.length})`,
			vscode.TreeItemCollapsibleState.Collapsed,
			warningChildren
		);
		warningsGroup.iconPath = new vscode.ThemeIcon('warning');
		children.push(warningsGroup);
	}

	const node = new ApplicationTreeItem(
		workspace.name,
		vscode.TreeItemCollapsibleState.Expanded,
		children,
		workspace
	);
	node.description = path.basename(workspace.filePath);
	node.tooltip = [
		`Application: ${workspace.name}`,
		`File: ${workspace.filePath}`,
		`Projects: ${workspace.projects.length}`,
		workspace.serverBinding ? `Server Binding: ${workspace.serverBinding}` : undefined,
	]
		.filter((line): line is string => line !== undefined)
		.join('\n');
	node.iconPath = new vscode.ThemeIcon('folder-library');
	node.contextValue = 'jdeveloper.application';
	node.command = createOpenFileCommand(workspace.filePath, 'Open .jws File');
	return node;
}

export class ApplicationsTreeDataProvider
	implements vscode.TreeDataProvider<ApplicationTreeItem>, vscode.Disposable
{
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<
		ApplicationTreeItem | undefined | void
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

	getTreeItem(element: ApplicationTreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(element?: ApplicationTreeItem): vscode.ProviderResult<ApplicationTreeItem[]> {
		if (element) {
			return element.children;
		}
		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			return [];
		}
		return workspaces.map(buildApplicationNode);
	}

	dispose(): void {
		this.serviceListener.dispose();
		this._onDidChangeTreeData.dispose();
	}
}
