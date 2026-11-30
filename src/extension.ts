import * as path from 'path';
import * as vscode from 'vscode';
import { resolveExpectedArchivePath } from './core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from './core/models/jdeveloperModel';
import { WebLogicDomainProfile } from './core/weblogic/weblogicDomainInspector';
import {
	ApplicationsTreeDataProvider,
	ApplicationTreeItem,
} from './providers/applicationsTreeDataProvider';
import { BuildTasksTreeDataProvider } from './providers/buildTasksTreeDataProvider';
import { DeploymentProfilesTreeDataProvider } from './providers/deploymentProfilesTreeDataProvider';
import {
	JDEVELOPER_TASK_TYPE,
	JDeveloperTaskProvider,
} from './providers/jdeveloperTaskProvider';
import { ServersTreeDataProvider } from './providers/serversTreeDataProvider';
import { ApplicationDiscoveryService } from './services/applicationDiscoveryService';
import { BuildService } from './services/buildService';
import { DeploymentService } from './services/deploymentService';
import { JavaProjectAdapterService } from './services/javaProjectAdapterService';
import { LiveWebSyncService } from './services/liveWebSyncService';
import { OracleCliLock } from './services/oracleCliSupport';
import { RunDebugService } from './services/runDebugService';
import { WebLogicServerService } from './services/weblogicServerService';

const COMPANION_EXTENSION_IDS = [
	'redhat.java',
	'vscjava.vscode-java-debug',
	'vscjava.vscode-java-dependency',
	'redhat.vscode-xml',
] as const;

interface CommandTargetArg {
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile?: JDeveloperDeploymentProfile;
	domain?: WebLogicDomainProfile;
	appName?: string;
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

	log(outputChannel, 'Activating JDeveloper Tools (Phase 6.5: Fast Dev Mode & Live Web Sync).');
	logCompanionExtensions(outputChannel);

	const discoveryService = new ApplicationDiscoveryService(outputChannel);
	const adapterService = new JavaProjectAdapterService(outputChannel, discoveryService);
	const operationLock = new OracleCliLock();
	const buildService = new BuildService(outputChannel, discoveryService, operationLock);
	const deploymentService = new DeploymentService(outputChannel, discoveryService, operationLock);
	const weblogicService = new WebLogicServerService(
		outputChannel,
		context.secrets,
		discoveryService,
		deploymentService
	);
	const liveWebSyncService = new LiveWebSyncService(outputChannel);
	const runDebugService = new RunDebugService(
		outputChannel,
		context.workspaceState,
		discoveryService,
		buildService,
		deploymentService,
		weblogicService,
		liveWebSyncService
	);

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

	const deploymentProfilesProvider = new DeploymentProfilesTreeDataProvider(discoveryService);
	const deploymentProfilesRegistration = vscode.window.registerTreeDataProvider(
		'jdeveloper.deploymentProfiles',
		deploymentProfilesProvider
	);

	const serversProvider = new ServersTreeDataProvider(weblogicService, discoveryService);
	const serversRegistration = vscode.window.registerTreeDataProvider(
		'jdeveloper.servers',
		serversProvider
	);

	const taskProviderRegistration = vscode.tasks.registerTaskProvider(
		JDEVELOPER_TASK_TYPE,
		new JDeveloperTaskProvider(discoveryService)
	);

	context.subscriptions.push(
		discoveryService,
		buildService,
		deploymentService,
		weblogicService,
		applicationsProvider,
		applicationsRegistration,
		buildTasksProvider,
		buildTasksRegistration,
		deploymentProfilesProvider,
		deploymentProfilesRegistration,
		serversProvider,
		serversRegistration,
		taskProviderRegistration
	);

	const workspaceFoldersListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
		log(outputChannel, 'Workspace folders changed; refreshing JDeveloper discovery.');
		void discoveryService.discoverAndRefresh();
	});

	const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
		if (
			event.affectsConfiguration('jdeveloper.weblogicDomainHome') ||
			event.affectsConfiguration('jdeveloper.weblogicAdminUrl') ||
			event.affectsConfiguration('jdeveloper.weblogicHome') ||
			event.affectsConfiguration('jdeveloper.jdeveloperHome')
		) {
			weblogicService.refreshDomains(true);
		}
	});

	const openSettingsDisposable = vscode.commands.registerCommand('jdeveloper.openSettings', async () => {
		log(outputChannel, 'Command executed: jdeveloper.openSettings');
		await vscode.commands.executeCommand('workbench.action.openSettings', 'jdeveloper');
	});

	const refreshDisposable = vscode.commands.registerCommand('jdeveloper.refresh', async () => {
		log(outputChannel, 'Command executed: jdeveloper.refresh');
		adapterService.clearCache();
		await discoveryService.discoverAndRefresh();
		serversProvider.refresh();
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

	const deployProfileDisposable = vscode.commands.registerCommand(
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
	);

	const deployProfileNoCompileDisposable = vscode.commands.registerCommand(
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
	);

	const cleanAndDeployProfileDisposable = vscode.commands.registerCommand(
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
	);

	const revealArchiveDisposable = vscode.commands.registerCommand(
		'jdeveloper.revealArchive',
		async (target?: CommandTargetArg) => {
			await deploymentService.revealArchive({
				workspace: target?.workspace,
				project: target?.project,
				profile: target?.profile,
			});
		}
	);

	const cancelDeployDisposable = vscode.commands.registerCommand('jdeveloper.cancelDeploy', () => {
		if (!deploymentService.cancelActiveDeploy()) {
			vscode.window.showInformationMessage('No active JDeveloper deployment is running.');
		}
	});

	const startWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.startWebLogic',
		async (target?: CommandTargetArg) => {
			await weblogicService.startServer(target?.domain, { debugMode: false });
		}
	);

	const startWebLogicDebugDisposable = vscode.commands.registerCommand(
		'jdeveloper.startWebLogicDebug',
		async (target?: CommandTargetArg) => {
			await weblogicService.startServer(target?.domain, { debugMode: true });
		}
	);

	const stopWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.stopWebLogic',
		async (target?: CommandTargetArg) => {
			await weblogicService.stopServer(target?.domain);
		}
	);

	const forceKillWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.forceKillWebLogic',
		async (target?: CommandTargetArg) => {
			await weblogicService.forceKillServer(target?.domain);
		}
	);

	const openWebLogicConsoleDisposable = vscode.commands.registerCommand(
		'jdeveloper.openWebLogicConsole',
		async (target?: CommandTargetArg) => {
			await weblogicService.openAdminConsole(target?.domain);
		}
	);

	const setActiveWebLogicDomainDisposable = vscode.commands.registerCommand(
		'jdeveloper.setActiveWebLogicDomain',
		async (target?: CommandTargetArg) => {
			await weblogicService.setActiveDomain(target?.domain);
		}
	);

	const setWebLogicCredentialsDisposable = vscode.commands.registerCommand(
		'jdeveloper.setWebLogicCredentials',
		async (target?: CommandTargetArg) => {
			await weblogicService.setCredentials(target?.domain);
		}
	);

	const clearWebLogicCredentialsDisposable = vscode.commands.registerCommand(
		'jdeveloper.clearWebLogicCredentials',
		async (target?: CommandTargetArg) => {
			await weblogicService.clearCredentials(target?.domain);
		}
	);

	const refreshWebLogicAppsDisposable = vscode.commands.registerCommand(
		'jdeveloper.refreshWebLogicApps',
		async (target?: CommandTargetArg) => {
			await weblogicService.listDeployedApps(target?.domain, false);
		}
	);

	const deployArchiveToWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.deployArchiveToWebLogic',
		async (target?: CommandTargetArg) => {
			const archivePath =
				target?.workspace && target?.profile
					? resolveExpectedArchivePath(target.workspace, target.profile, target.project)
					: undefined;
			const appName = target?.profile
				? target.profile.enterpriseAppName || target.profile.name
				: target?.appName;
			await weblogicService.deployArchiveToWebLogic({
				domain: target?.domain,
				archivePath,
				appName,
			});
		}
	);

	const redeployWebLogicAppDisposable = vscode.commands.registerCommand(
		'jdeveloper.redeployWebLogicApp',
		async (target?: CommandTargetArg) => {
			const appName =
				target?.appName ??
				(await vscode.window.showInputBox({
					prompt: 'Enter the WebLogic application name to redeploy',
					ignoreFocusOut: true,
				}));
			if (appName && appName.trim().length > 0) {
				await weblogicService.redeployApp(target?.domain, appName.trim());
			}
		}
	);

	const undeployWebLogicAppDisposable = vscode.commands.registerCommand(
		'jdeveloper.undeployWebLogicApp',
		async (target?: CommandTargetArg) => {
			const appName =
				target?.appName ??
				(await vscode.window.showInputBox({
					prompt: 'Enter the WebLogic application name to undeploy',
					ignoreFocusOut: true,
				}));
			if (appName && appName.trim().length > 0) {
				await weblogicService.undeployApp(target?.domain, appName.trim());
			}
		}
	);

	const packageAndDeployToWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.packageAndDeployToWebLogic',
		async (target?: CommandTargetArg) => {
			await weblogicService.packageAndDeployToWebLogic({
				domain: target?.domain,
				workspace: target?.workspace,
				project: target?.project,
				profile: target?.profile,
			});
			serversProvider.refresh();
		}
	);

	const runFileOnWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.runFileOnWebLogic',
		async (fileUri?: vscode.Uri) => {
			await runDebugService.runOnWebLogic(fileUri, { debugMode: false, noCompile: false });
			serversProvider.refresh();
		}
	);

	const runFileOnWebLogicNoCompileDisposable = vscode.commands.registerCommand(
		'jdeveloper.runFileOnWebLogicNoCompile',
		async (fileUri?: vscode.Uri) => {
			await runDebugService.runOnWebLogic(fileUri, { debugMode: false, noCompile: true });
			serversProvider.refresh();
		}
	);

	const debugFileOnWebLogicDisposable = vscode.commands.registerCommand(
		'jdeveloper.debugFileOnWebLogic',
		async (fileUri?: vscode.Uri) => {
			await runDebugService.runOnWebLogic(fileUri, { debugMode: true, noCompile: false });
			serversProvider.refresh();
		}
	);

	const attachWebLogicDebuggerDisposable = vscode.commands.registerCommand(
		'jdeveloper.attachWebLogicDebugger',
		async (target?: CommandTargetArg) => {
			await runDebugService.attachDebugger(target?.domain);
		}
	);

	const selectDefaultRunProfileDisposable = vscode.commands.registerCommand(
		'jdeveloper.selectDefaultRunProfile',
		async (fileUri?: vscode.Uri) => {
			await runDebugService.selectDefaultRunProfile(fileUri);
		}
	);

	const toggleLiveWebSyncDisposable = vscode.commands.registerCommand(
		'jdeveloper.toggleLiveWebSync',
		async () => {
			await liveWebSyncService.toggleLiveWebSync();
		}
	);

	const rebuildExplodedAppDisposable = vscode.commands.registerCommand(
		'jdeveloper.rebuildExplodedApp',
		async (fileUri?: vscode.Uri) => {
			await runDebugService.rebuildExplodedApp(fileUri);
			serversProvider.refresh();
		}
	);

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
		configListener,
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
		deployProfileDisposable,
		deployProfileNoCompileDisposable,
		cleanAndDeployProfileDisposable,
		revealArchiveDisposable,
		cancelDeployDisposable,
		startWebLogicDisposable,
		startWebLogicDebugDisposable,
		stopWebLogicDisposable,
		forceKillWebLogicDisposable,
		openWebLogicConsoleDisposable,
		setActiveWebLogicDomainDisposable,
		setWebLogicCredentialsDisposable,
		clearWebLogicCredentialsDisposable,
		refreshWebLogicAppsDisposable,
		deployArchiveToWebLogicDisposable,
		redeployWebLogicAppDisposable,
		undeployWebLogicAppDisposable,
		packageAndDeployToWebLogicDisposable,
		runFileOnWebLogicDisposable,
		runFileOnWebLogicNoCompileDisposable,
		debugFileOnWebLogicDisposable,
		attachWebLogicDebuggerDisposable,
		selectDefaultRunProfileDisposable,
		toggleLiveWebSyncDisposable,
		rebuildExplodedAppDisposable,
		liveWebSyncService,
		importApplicationDisposable
	);

	void discoveryService.discoverAndRefresh().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		log(outputChannel, `[ERROR] Initial discovery failed: ${message}`);
	});

	log(outputChannel, 'JDeveloper Tools activation complete.');
}

export function deactivate(): void {}
