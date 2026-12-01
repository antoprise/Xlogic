import * as path from 'path';
import * as vscode from 'vscode';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import { WebLogicDomainProfile } from '../core/weblogic/weblogicDomainInspector';
import {
	ApplicationsTreeDataProvider,
	ApplicationTreeItem,
} from '../providers/applicationsTreeDataProvider';
import { ServersTreeDataProvider } from '../providers/serversTreeDataProvider';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';
import { BuildService } from '../services/buildService';
import { DeploymentService } from '../services/deploymentService';
import { JavaProjectAdapterService } from '../services/javaProjectAdapterService';

export interface CommandTargetArg {
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile?: JDeveloperDeploymentProfile;
	domain?: WebLogicDomainProfile;
	appName?: string;
}

export interface ProjectCommandDependencies {
	outputChannel: vscode.OutputChannel;
	discoveryService: ApplicationDiscoveryService;
	adapterService: JavaProjectAdapterService;
	buildService: BuildService;
	deploymentService: DeploymentService;
	applicationsProvider: ApplicationsTreeDataProvider;
	serversProvider: ServersTreeDataProvider;
}

function log(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function isFolderAlreadyInWorkspace(targetDir: string): boolean {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) {
		return false;
	}

	const normalize = (p: string): string => {
		const resolved = path.resolve(p);
		return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
	};

	const targetKey = normalize(targetDir);
	return folders.some((folder) => {
		const folderKey = normalize(folder.uri.fsPath);
		if (folderKey === targetKey) {
			return true;
		}
		const rel = path.relative(folderKey, targetKey);
		return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
	});
}

/**
 * Registers workspace discovery, Java project adapter, `ojmake` build, and `ojdeploy` archive commands.
 */
export function registerProjectCommands(deps: ProjectCommandDependencies): vscode.Disposable[] {
	const {
		outputChannel,
		discoveryService,
		adapterService,
		buildService,
		deploymentService,
		applicationsProvider,
		serversProvider,
	} = deps;

	return [
		vscode.commands.registerCommand('jdeveloper.openSettings', async () => {
			log(outputChannel, 'Command executed: jdeveloper.openSettings');
			await vscode.commands.executeCommand('workbench.action.openSettings', 'jdeveloper');
		}),

		vscode.commands.registerCommand('jdeveloper.refresh', async () => {
			log(outputChannel, 'Command executed: jdeveloper.refresh');
			adapterService.clearCache();
			await discoveryService.discoverAndRefresh();
			serversProvider.refresh();
		}),

		vscode.commands.registerCommand(
			'jdeveloper.syncJavaProject',
			async (item?: ApplicationTreeItem) => {
				log(outputChannel, 'Command executed: jdeveloper.syncJavaProject');
				await adapterService.syncWorkspace(item?.workspace);
				applicationsProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.makeApplication',
			async (target?: CommandTargetArg) => {
				await buildService.runBuild({ workspace: target?.workspace, action: 'make' });
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.rebuildApplication',
			async (target?: CommandTargetArg) => {
				await buildService.runBuild({ workspace: target?.workspace, action: 'rebuild' });
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.cleanApplication',
			async (target?: CommandTargetArg) => {
				await buildService.runClean({ workspace: target?.workspace });
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.makeProject',
			async (target?: CommandTargetArg) => {
				await buildService.runBuild({
					workspace: target?.workspace,
					project: target?.project,
					requireProject: true,
					action: 'make',
				});
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.rebuildProject',
			async (target?: CommandTargetArg) => {
				await buildService.runBuild({
					workspace: target?.workspace,
					project: target?.project,
					requireProject: true,
					action: 'rebuild',
				});
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.cleanProject',
			async (target?: CommandTargetArg) => {
				await buildService.runClean({
					workspace: target?.workspace,
					project: target?.project,
					requireProject: true,
				});
			}
		),

		vscode.commands.registerCommand('jdeveloper.cancelBuild', () => {
			if (!buildService.cancelActiveBuild()) {
				vscode.window.showInformationMessage('No active JDeveloper build is running.');
			}
		}),

		vscode.commands.registerCommand(
			'jdeveloper.deployProfile',
			async (target?: CommandTargetArg) => {
				await deploymentService.deployProfile({
					workspace: target?.workspace,
					project: target?.project,
					profile: target?.profile,
					mode: 'deploy',
				});
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.deployProfileNoCompile',
			async (target?: CommandTargetArg) => {
				await deploymentService.deployProfile({
					workspace: target?.workspace,
					project: target?.project,
					profile: target?.profile,
					mode: 'deployNoCompile',
				});
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.cleanAndDeployProfile',
			async (target?: CommandTargetArg) => {
				await deploymentService.deployProfile({
					workspace: target?.workspace,
					project: target?.project,
					profile: target?.profile,
					mode: 'cleanAndDeploy',
				});
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.revealArchive',
			async (target?: CommandTargetArg) => {
				await deploymentService.revealArchive({
					workspace: target?.workspace,
					project: target?.project,
					profile: target?.profile,
				});
			}
		),

		vscode.commands.registerCommand('jdeveloper.cancelDeploy', () => {
			if (!deploymentService.cancelActiveDeploy()) {
				vscode.window.showInformationMessage('No active JDeveloper deployment is running.');
			}
		}),

		vscode.commands.registerCommand('jdeveloper.importApplication', async () => {
			log(outputChannel, 'Command executed: jdeveloper.importApplication');
			const selection = await vscode.window.showOpenDialog({
				canSelectFiles: true,
				canSelectFolders: false,
				canSelectMany: false,
				openLabel: 'Import JDeveloper Application (.jws)',
				filters: {
					'JDeveloper Workspace': ['jws'],
				},
			});

			if (!selection || selection.length === 0) {
				log(outputChannel, 'Import Application cancelled by user.');
				return;
			}

			const workspace = await discoveryService.importApplication(selection[0].fsPath);
			if (!workspace) {
				return;
			}

			if (isFolderAlreadyInWorkspace(workspace.rootDir)) {
				const action = await vscode.window.showInformationMessage(
					`Imported "${workspace.name}" (${workspace.projects.length} project(s)).`,
					'Sync Java Project'
				);
				if (action === 'Sync Java Project') {
					await adapterService.syncWorkspace(workspace);
					applicationsProvider.refresh();
				}
				return;
			}

			const existingFolders = vscode.workspace.workspaceFolders;
			if (!existingFolders || existingFolders.length === 0) {
				log(
					outputChannel,
					`Opening JDeveloper application folder in current window: ${workspace.rootDir}`
				);
				await vscode.commands.executeCommand(
					'vscode.openFolder',
					vscode.Uri.file(workspace.rootDir),
					{ forceNewWindow: false }
				);
				return;
			}

			const choice = await vscode.window.showInformationMessage(
				`Application "${workspace.name}" is outside the current VS Code workspace. Open its folder so Red Hat Java can index it?`,
				'Open in Current Window',
				'Add Folder to Workspace',
				'Open in New Window'
			);
			if (choice === 'Open in Current Window') {
				log(
					outputChannel,
					`Opening JDeveloper application folder in current window: ${workspace.rootDir}`
				);
				await vscode.commands.executeCommand(
					'vscode.openFolder',
					vscode.Uri.file(workspace.rootDir),
					{ forceNewWindow: false }
				);
			} else if (choice === 'Add Folder to Workspace') {
				vscode.workspace.updateWorkspaceFolders(existingFolders.length, 0, {
					uri: vscode.Uri.file(workspace.rootDir),
					name: workspace.name,
				});
			} else if (choice === 'Open in New Window') {
				await vscode.commands.executeCommand(
					'vscode.openFolder',
					vscode.Uri.file(workspace.rootDir),
					{ forceNewWindow: true }
				);
			}
		}),

		vscode.commands.registerCommand(
			'jdeveloper.closeApplication',
			async (target?: ApplicationTreeItem | CommandTargetArg | vscode.Uri) => {
				log(outputChannel, 'Command executed: jdeveloper.closeApplication');
				const workspaces = discoveryService.getWorkspaces();
				if (workspaces.length === 0) {
					vscode.window.showInformationMessage('No JDeveloper applications are currently open.');
					return;
				}

				let chosen: JDeveloperWorkspace | undefined;
				if (target instanceof vscode.Uri) {
					const targetPath = path.resolve(target.fsPath);
					const norm = (p: string): string =>
						process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
					chosen = workspaces.find((ws) => norm(ws.filePath) === norm(targetPath));
				} else if (target?.workspace) {
					chosen = target.workspace;
				} else if (workspaces.length === 1) {
					chosen = workspaces[0];
				} else {
					const picked = await vscode.window.showQuickPick(
						workspaces.map((ws) => ({
							label: ws.name,
							description: `${ws.projects.length} project(s)`,
							detail: ws.filePath,
							workspace: ws,
						})),
						{ placeHolder: 'Select a JDeveloper application to close (files on disk will not be modified)' }
					);
					chosen = picked?.workspace;
				}

				if (!chosen) {
					return;
				}

				const closed = await discoveryService.closeApplication(chosen.filePath);
				if (closed) {
					applicationsProvider.refresh();
					vscode.window.showInformationMessage(
						`Closed application "${closed.name}" (no files deleted).`
					);
				}
			}
		),
	];
}
