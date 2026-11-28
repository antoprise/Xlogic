import * as path from 'path';
import * as vscode from 'vscode';
import { JDeveloperProject, JDeveloperWorkspace } from './core/models/jdeveloperModel';
import { JDeveloperTreeDataProvider } from './jdeveloperTreeDataProvider';
import {
	ApplicationsTreeDataProvider,
	ApplicationTreeItem,
} from './providers/applicationsTreeDataProvider';
import { BuildTasksTreeDataProvider } from './providers/buildTasksTreeDataProvider';
import {
	JDEVELOPER_TASK_TYPE,
	JDeveloperTaskProvider,
} from './providers/jdeveloperTaskProvider';
import { ApplicationDiscoveryService } from './services/applicationDiscoveryService';
import { BuildService } from './services/buildService';
import { JavaProjectAdapterService } from './services/javaProjectAdapterService';

const PLACEHOLDER_VIEW_IDS = [
	'jdeveloper.deploymentProfiles',
	'jdeveloper.servers',
] as const;

const COMPANION_EXTENSION_IDS = [
	'redhat.java',
	'vscjava.vscode-java-debug',
	'vscjava.vscode-java-dependency',
	'redhat.vscode-xml',
] as const;

interface CommandTargetArg {
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
}

function log(channel: vscode.OutputChannel, message: string): void {
	const timestamp = new Date().toISOString();
	channel.appendLine(`[${timestamp}] ${message}`);
}

function logCompanionExtensions(channel: vscode.OutputChannel): void {
	for (const extensionId of COMPANION_EXTENSION_IDS) {
		const installed = vscode.extensions.getExtension(extensionId) !== undefined;
		log(channel, `Companion extension ${extensionId}: ${installed ? 'installed' : 'not installed'}`);
	}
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

export function activate(context: vscode.ExtensionContext): void {
	const outputChannel = vscode.window.createOutputChannel('JDeveloper Tools');
	context.subscriptions.push(outputChannel);

	log(outputChannel, 'Activating JDeveloper Tools (Phase 3: Build Engine).');
	logCompanionExtensions(outputChannel);

	const discoveryService = new ApplicationDiscoveryService(outputChannel);
	const adapterService = new JavaProjectAdapterService(outputChannel, discoveryService);
	const buildService = new BuildService(outputChannel, discoveryService);

	const applicationsProvider = new ApplicationsTreeDataProvider(discoveryService);
	const applicationsRegistration = vscode.window.registerTreeDataProvider(
		'jdeveloper.applications',
		applicationsProvider
	);

	const buildTasksProvider = new BuildTasksTreeDataProvider(discoveryService);
	const buildTasksRegistration = vscode.window.registerTreeDataProvider(
		'jdeveloper.buildTasks',
		buildTasksProvider
	);

	const taskProviderRegistration = vscode.tasks.registerTaskProvider(
		JDEVELOPER_TASK_TYPE,
		new JDeveloperTaskProvider(discoveryService)
	);

	context.subscriptions.push(
		discoveryService,
		buildService,
		applicationsProvider,
		applicationsRegistration,
		buildTasksProvider,
		buildTasksRegistration,
		taskProviderRegistration
	);

	const placeholderProviders: JDeveloperTreeDataProvider[] = [];
	for (const viewId of PLACEHOLDER_VIEW_IDS) {
		const provider = new JDeveloperTreeDataProvider(viewId);
		const registration = vscode.window.registerTreeDataProvider(viewId, provider);
		placeholderProviders.push(provider);
		context.subscriptions.push(provider, registration);
	}

	const workspaceFoldersListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
		log(outputChannel, 'Workspace folders changed; refreshing JDeveloper discovery.');
		void discoveryService.discoverAndRefresh();
	});

	const openSettingsDisposable = vscode.commands.registerCommand('jdeveloper.openSettings', async () => {
		log(outputChannel, 'Command executed: jdeveloper.openSettings');
		await vscode.commands.executeCommand('workbench.action.openSettings', 'jdeveloper');
	});

	const refreshDisposable = vscode.commands.registerCommand('jdeveloper.refresh', async () => {
		log(outputChannel, 'Command executed: jdeveloper.refresh');
		adapterService.clearCache();
		await discoveryService.discoverAndRefresh();
		for (const provider of placeholderProviders) {
			provider.refresh();
		}
	});

	const syncJavaProjectDisposable = vscode.commands.registerCommand(
		'jdeveloper.syncJavaProject',
		async (item?: ApplicationTreeItem) => {
			log(outputChannel, 'Command executed: jdeveloper.syncJavaProject');
			await adapterService.syncWorkspace(item?.workspace);
			applicationsProvider.refresh();
		}
	);

	const makeAppDisposable = vscode.commands.registerCommand(
		'jdeveloper.makeApplication',
		async (target?: CommandTargetArg) => {
			await buildService.runBuild({ workspace: target?.workspace, action: 'make' });
		}
	);

	const rebuildAppDisposable = vscode.commands.registerCommand(
		'jdeveloper.rebuildApplication',
		async (target?: CommandTargetArg) => {
			await buildService.runBuild({ workspace: target?.workspace, action: 'rebuild' });
		}
	);

	const cleanAppDisposable = vscode.commands.registerCommand(
		'jdeveloper.cleanApplication',
		async (target?: CommandTargetArg) => {
			await buildService.runClean({ workspace: target?.workspace });
		}
	);

	const makeProjDisposable = vscode.commands.registerCommand(
		'jdeveloper.makeProject',
		async (target?: CommandTargetArg) => {
			await buildService.runBuild({
				workspace: target?.workspace,
				project: target?.project,
				requireProject: true,
				action: 'make',
			});
		}
	);

	const rebuildProjDisposable = vscode.commands.registerCommand(
		'jdeveloper.rebuildProject',
		async (target?: CommandTargetArg) => {
			await buildService.runBuild({
				workspace: target?.workspace,
				project: target?.project,
				requireProject: true,
				action: 'rebuild',
			});
		}
	);

	const cleanProjDisposable = vscode.commands.registerCommand(
		'jdeveloper.cleanProject',
		async (target?: CommandTargetArg) => {
			await buildService.runClean({
				workspace: target?.workspace,
				project: target?.project,
				requireProject: true,
			});
		}
	);

	const cancelBuildDisposable = vscode.commands.registerCommand('jdeveloper.cancelBuild', () => {
		if (!buildService.cancelActiveBuild()) {
			vscode.window.showInformationMessage('No active JDeveloper build is running.');
		}
	});

	const importApplicationDisposable = vscode.commands.registerCommand(
		'jdeveloper.importApplication',
		async () => {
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
				log(outputChannel, `Opening JDeveloper application folder in current window: ${workspace.rootDir}`);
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
				log(outputChannel, `Opening JDeveloper application folder in current window: ${workspace.rootDir}`);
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
		}
	);

	context.subscriptions.push(
		workspaceFoldersListener,
		openSettingsDisposable,
		refreshDisposable,
		syncJavaProjectDisposable,
		makeAppDisposable,
		rebuildAppDisposable,
		cleanAppDisposable,
		makeProjDisposable,
		rebuildProjDisposable,
		cleanProjDisposable,
		cancelBuildDisposable,
		importApplicationDisposable
	);

	void discoveryService.discoverAndRefresh().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		log(outputChannel, `[ERROR] Initial discovery failed: ${message}`);
	});

	log(outputChannel, 'JDeveloper Tools activation complete.');
}

export function deactivate(): void {}
