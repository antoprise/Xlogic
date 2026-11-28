import * as vscode from 'vscode';
import { JDeveloperTreeDataProvider } from './jdeveloperTreeDataProvider';
import { ApplicationsTreeDataProvider } from './providers/applicationsTreeDataProvider';
import { ApplicationDiscoveryService } from './services/applicationDiscoveryService';

const PLACEHOLDER_VIEW_IDS = [
	'jdeveloper.buildTasks',
	'jdeveloper.deploymentProfiles',
	'jdeveloper.servers',
] as const;

const COMPANION_EXTENSION_IDS = [
	'redhat.java',
	'vscjava.vscode-java-debug',
	'vscjava.vscode-java-dependency',
	'redhat.vscode-xml',
] as const;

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

export function activate(context: vscode.ExtensionContext): void {
	const outputChannel = vscode.window.createOutputChannel('JDeveloper Tools');
	context.subscriptions.push(outputChannel);

	log(outputChannel, 'Activating JDeveloper Tools (Phase 1: Application Discovery).');
	logCompanionExtensions(outputChannel);

	const discoveryService = new ApplicationDiscoveryService(outputChannel);
	const applicationsProvider = new ApplicationsTreeDataProvider(discoveryService);
	const applicationsRegistration = vscode.window.registerTreeDataProvider(
		'jdeveloper.applications',
		applicationsProvider
	);
	context.subscriptions.push(discoveryService, applicationsProvider, applicationsRegistration);

	const placeholderProviders: JDeveloperTreeDataProvider[] = [];
	for (const viewId of PLACEHOLDER_VIEW_IDS) {
		const provider = new JDeveloperTreeDataProvider(viewId);
		const registration = vscode.window.registerTreeDataProvider(viewId, provider);
		placeholderProviders.push(provider);
		context.subscriptions.push(provider, registration);
	}

	const openSettingsDisposable = vscode.commands.registerCommand('jdeveloper.openSettings', async () => {
		log(outputChannel, 'Command executed: jdeveloper.openSettings');
		await vscode.commands.executeCommand('workbench.action.openSettings', 'jdeveloper');
	});

	const refreshDisposable = vscode.commands.registerCommand('jdeveloper.refresh', async () => {
		log(outputChannel, 'Command executed: jdeveloper.refresh');
		await discoveryService.discoverAndRefresh();
		for (const provider of placeholderProviders) {
			provider.refresh();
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
			if (workspace) {
				vscode.window.showInformationMessage(
					`Imported "${workspace.name}" (${workspace.projects.length} project(s)).`
				);
			}
		}
	);

	context.subscriptions.push(
		openSettingsDisposable,
		refreshDisposable,
		importApplicationDisposable
	);

	void discoveryService.discoverAndRefresh().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		log(outputChannel, `[ERROR] Initial discovery failed: ${message}`);
	});

	log(outputChannel, 'JDeveloper Tools activation complete.');
}

export function deactivate(): void {}
