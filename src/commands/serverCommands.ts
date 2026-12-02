import * as vscode from 'vscode';
import { resolveExpectedArchivePath } from '../core/deploy/ojdeployCommandBuilder';
import { ServersTreeDataProvider } from '../providers/serversTreeDataProvider';
import { EnvironmentDoctorService } from '../services/environmentDoctorService';
import { FastDomainService } from '../services/fastDomainService';
import { WebLogicServerService } from '../services/weblogicServerService';
import { StatusBarHub } from '../ui/statusBarHub';
import { WebLogicLogTerminal } from '../ui/weblogicLogTerminal';
import { CommandTargetArg } from './projectCommands';

export interface ServerCommandDependencies {
	weblogicService: WebLogicServerService;
	serversProvider: ServersTreeDataProvider;
	statusBarHub: StatusBarHub;
	logTerminal: WebLogicLogTerminal;
	environmentDoctor: EnvironmentDoctorService;
	fastDomainService: FastDomainService;
}

/**
 * Registers WebLogic Server lifecycle, credential, and `weblogic.Deployer` commands.
 */
export function registerServerCommands(deps: ServerCommandDependencies): vscode.Disposable[] {
	const {
		weblogicService,
		serversProvider,
		statusBarHub,
		logTerminal,
		environmentDoctor,
		fastDomainService,
	} = deps;

	return [
		vscode.commands.registerCommand(
			'jdeveloper.startWebLogic',
			async (target?: CommandTargetArg) => {
				await weblogicService.startServer(target?.domain, { debugMode: false });
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.startWebLogicDebug',
			async (target?: CommandTargetArg) => {
				await weblogicService.startServer(target?.domain, { debugMode: true });
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.stopWebLogic',
			async (target?: CommandTargetArg) => {
				await weblogicService.stopServer(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.forceKillWebLogic',
			async (target?: CommandTargetArg) => {
				await weblogicService.forceKillServer(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.openWebLogicConsole',
			async (target?: CommandTargetArg) => {
				await weblogicService.openAdminConsole(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.setActiveWebLogicDomain',
			async (target?: CommandTargetArg) => {
				await weblogicService.setActiveDomain(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.renameServer',
			async (target?: CommandTargetArg) => {
				await weblogicService.renameDomain(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.setWebLogicCredentials',
			async (target?: CommandTargetArg) => {
				await weblogicService.setCredentials(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.clearWebLogicCredentials',
			async (target?: CommandTargetArg) => {
				await weblogicService.clearCredentials(target?.domain);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.refreshWebLogicApps',
			async (target?: CommandTargetArg) => {
				await weblogicService.listDeployedApps(target?.domain, false);
			}
		),

		vscode.commands.registerCommand(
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
		),

		vscode.commands.registerCommand(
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
		),

		vscode.commands.registerCommand(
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
		),

		vscode.commands.registerCommand(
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
		),

		vscode.commands.registerCommand(
			'jdeveloper.openStatusBarHub',
			async () => {
				await statusBarHub.openHubMenu();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.openWebLogicLogTerminal',
			() => {
				logTerminal.show(false);
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.runEnvironmentDoctor',
			async () => {
				await environmentDoctor.runDoctor();
			}
		),

		vscode.commands.registerCommand(
			'jdeveloper.createFastDomain',
			async () => {
				await fastDomainService.createFastDomain();
				serversProvider.refresh();
			}
		),
	];
}
