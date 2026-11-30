import * as vscode from 'vscode';
import { ServersTreeDataProvider } from '../providers/serversTreeDataProvider';
import { LiveClassSyncService } from '../services/liveClassSyncService';
import { LiveWebSyncService } from '../services/liveWebSyncService';
import { RunDebugService } from '../services/runDebugService';
import { CommandTargetArg } from './projectCommands';

export interface RunDebugCommandDependencies {
	runDebugService: RunDebugService;
	liveWebSyncService: LiveWebSyncService;
	liveClassSyncService: LiveClassSyncService;
	serversProvider: ServersTreeDataProvider;
}

/**
 * Registers one-click JSP/HTML Run & Debug, JDWP attach, and Fast Dev Mode commands.
 */
export function registerRunDebugCommands(
	deps: RunDebugCommandDependencies
): vscode.Disposable[] {
	const { runDebugService, liveWebSyncService, liveClassSyncService, serversProvider } = deps;

	return [
		vscode.commands.registerCommand(
			'jdeveloper.runFileOnWebLogic',
			async (fileUri?: vscode.Uri) => {
				await runDebugService.runOnWebLogic(fileUri, {
					debugMode: false,
					noCompile: false,
				});
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.runFileOnWebLogicNoCompile',
			async (fileUri?: vscode.Uri) => {
				await runDebugService.runOnWebLogic(fileUri, {
					debugMode: false,
					noCompile: true,
				});
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.debugFileOnWebLogic',
			async (fileUri?: vscode.Uri) => {
				await runDebugService.runOnWebLogic(fileUri, {
					debugMode: true,
					noCompile: false,
				});
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.attachWebLogicDebugger',
			async (target?: CommandTargetArg) => {
				await runDebugService.attachDebugger(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.selectDefaultRunProfile',
			async (fileUri?: vscode.Uri) => {
				await runDebugService.selectDefaultRunProfile(fileUri);
			}
		),

		vscode.commands.registerCommand('jdeveloper.toggleLiveWebSync', async () => {
			await liveWebSyncService.toggleLiveWebSync();
		}),

		vscode.commands.registerCommand(
			'jdeveloper.rebuildExplodedApp',
			async (fileUri?: vscode.Uri) => {
				await runDebugService.rebuildExplodedApp(fileUri);
				serversProvider.refresh();
			}
		),

		vscode.commands.registerCommand('jdeveloper.redeploySyncedClasses', async () => {
			await liveClassSyncService.redeploySyncedClasses();
			serversProvider.refresh();
		}),
	];
}
