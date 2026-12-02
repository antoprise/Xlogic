import * as vscode from 'vscode';
import { registerProjectCommands } from './commands/projectCommands';
import { registerRunDebugCommands } from './commands/runDebugCommands';
import { registerServerCommands } from './commands/serverCommands';
import { ApplicationsTreeDataProvider } from './providers/applicationsTreeDataProvider';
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
import { EnvironmentDoctorService } from './services/environmentDoctorService';
import { FastDomainService } from './services/fastDomainService';
import { JavaProjectAdapterService } from './services/javaProjectAdapterService';
import { LiveClassSyncService } from './services/liveClassSyncService';
import { LiveWebSyncService } from './services/liveWebSyncService';
import { OracleCliLock } from './services/oracleCliSupport';
import { PreFlightGuardService } from './services/preFlightGuardService';
import { RunDebugService } from './services/runDebugService';
import { WebLogicServerService } from './services/weblogicServerService';
import { StatusBarHub } from './ui/statusBarHub';
import { WebLogicLogTerminal } from './ui/weblogicLogTerminal';

const COMPANION_EXTENSION_IDS = [
	'redhat.java',
	'vscjava.vscode-java-debug',
	'vscjava.vscode-java-dependency',
	'redhat.vscode-xml',
] as const;

function log(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function logCompanionExtensions(channel: vscode.OutputChannel): void {
	for (const extensionId of COMPANION_EXTENSION_IDS) {
		const installed = vscode.extensions.getExtension(extensionId) !== undefined;
		log(
			channel,
			`Companion extension ${extensionId}: ${installed ? 'installed' : 'not installed'}`
		);
	}
}

export function activate(context: vscode.ExtensionContext): void {
	const outputChannel = vscode.window.createOutputChannel('JDeveloper Tools');
	context.subscriptions.push(outputChannel);

	log(outputChannel, 'Activating JDeveloper Tools.');
	logCompanionExtensions(outputChannel);

	const discoveryService = new ApplicationDiscoveryService(outputChannel, context.workspaceState);
	const adapterService = new JavaProjectAdapterService(outputChannel, discoveryService);
	const operationLock = new OracleCliLock();
	const buildService = new BuildService(outputChannel, discoveryService, operationLock);
	const deploymentService = new DeploymentService(outputChannel, discoveryService, operationLock);
	const weblogicService = new WebLogicServerService(
		outputChannel,
		context.secrets,
		discoveryService,
		deploymentService,
		context.globalState
	);
	const fastDomainService = new FastDomainService(
		outputChannel,
		context.secrets,
		weblogicService
	);
	const liveWebSyncService = new LiveWebSyncService(outputChannel);
	const liveClassSyncService = new LiveClassSyncService(outputChannel);
	const logTerminal = new WebLogicLogTerminal(discoveryService);
	const preFlightGuardService = new PreFlightGuardService(
		outputChannel,
		discoveryService,
		weblogicService
	);
	weblogicService.setPreFlightChecker((domain, targetAppName, workspace) =>
		preFlightGuardService.checkBeforeDeploy(domain, targetAppName, workspace)
	);
	const environmentDoctor = new EnvironmentDoctorService(
		outputChannel,
		discoveryService,
		weblogicService
	);
	const statusBarHub = new StatusBarHub(
		weblogicService,
		liveWebSyncService,
		liveClassSyncService
	);
	const runDebugService = new RunDebugService(
		outputChannel,
		context.workspaceState,
		discoveryService,
		buildService,
		deploymentService,
		weblogicService,
		liveWebSyncService,
		liveClassSyncService,
		preFlightGuardService
	);

	const applicationsProvider = new ApplicationsTreeDataProvider(discoveryService);
	const buildTasksProvider = new BuildTasksTreeDataProvider(discoveryService);
	const deploymentProfilesProvider = new DeploymentProfilesTreeDataProvider(discoveryService);
	const serversProvider = new ServersTreeDataProvider(weblogicService, discoveryService);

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

	context.subscriptions.push(
		discoveryService,
		buildService,
		deploymentService,
		weblogicService,
		liveWebSyncService,
		liveClassSyncService,
		logTerminal,
		statusBarHub,
		weblogicService.onDidLogLine((line) => logTerminal.appendLine(line)),
		weblogicService.onDidStartServerLog(() => logTerminal.show(true)),
		discoveryService.onDidCloseWorkspace((closedWs) => {
			liveWebSyncService.stopSessionIfMatchesWorkspace(closedWs.rootDir);
			liveClassSyncService.stopSessionIfMatchesWorkspace(closedWs.filePath);
			statusBarHub.refresh();
			serversProvider.refresh();
		}),
		applicationsProvider,
		vscode.window.registerTreeDataProvider('jdeveloper.applications', applicationsProvider),
		buildTasksProvider,
		vscode.window.registerTreeDataProvider('jdeveloper.buildTasks', buildTasksProvider),
		deploymentProfilesProvider,
		vscode.window.registerTreeDataProvider(
			'jdeveloper.deploymentProfiles',
			deploymentProfilesProvider
		),
		serversProvider,
		vscode.window.registerTreeDataProvider('jdeveloper.servers', serversProvider),
		vscode.tasks.registerTaskProvider(
			JDEVELOPER_TASK_TYPE,
			new JDeveloperTaskProvider(discoveryService)
		),
		workspaceFoldersListener,
		configListener,
		...registerProjectCommands({
			outputChannel,
			discoveryService,
			adapterService,
			buildService,
			deploymentService,
			applicationsProvider,
			serversProvider,
		}),
		...registerServerCommands({
			weblogicService,
			serversProvider,
			statusBarHub,
			logTerminal,
			environmentDoctor,
			fastDomainService,
		}),
		...registerRunDebugCommands({
			runDebugService,
			liveWebSyncService,
			liveClassSyncService,
			serversProvider,
		})
	);

	void discoveryService.discoverAndRefresh().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		log(outputChannel, `[ERROR] Initial discovery failed: ${message}`);
	});

	log(outputChannel, 'JDeveloper Tools activation complete.');
}

export function deactivate(): void {}
