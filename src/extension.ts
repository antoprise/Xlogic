import * as vscode from 'vscode';
import { JDeveloperTreeDataProvider } from './jdeveloperTreeDataProvider';

const VIEW_IDS = [
	'jdeveloper.applications',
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

	log(outputChannel, 'Activating JDeveloper Tools (Phase 0 foundation).');
	logCompanionExtensions(outputChannel);

	const providers: JDeveloperTreeDataProvider[] = [];
	for (const viewId of VIEW_IDS) {
		const provider = new JDeveloperTreeDataProvider(viewId);
		const registration = vscode.window.registerTreeDataProvider(viewId, provider);
		providers.push(provider);
		context.subscriptions.push(provider, registration);
	}

	const openSettingsDisposable = vscode.commands.registerCommand('jdeveloper.openSettings', async () => {
		log(outputChannel, 'Command executed: jdeveloper.openSettings');
		await vscode.commands.executeCommand('workbench.action.openSettings', 'jdeveloper');
	});

	const refreshDisposable = vscode.commands.registerCommand('jdeveloper.refresh', () => {
		for (const provider of providers) {
			provider.refresh();
		}
		log(outputChannel, `Command executed: jdeveloper.refresh (${providers.length} views refreshed).`);
	});

	const importApplicationDisposable = vscode.commands.registerCommand('jdeveloper.importApplication', () => {
		log(outputChannel, 'Command executed: jdeveloper.importApplication (Phase 1 placeholder).');
		vscode.window.showInformationMessage(
			'JDeveloper Tools: Import Application (.jws/.jpr) will be available in Phase 1.'
		);
	});

	context.subscriptions.push(
		openSettingsDisposable,
		refreshDisposable,
		importApplicationDisposable
	);

	log(outputChannel, 'JDeveloper Tools activation complete.');
}

export function deactivate(): void {}
