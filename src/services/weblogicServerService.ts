import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveExpectedArchivePath } from '../core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import { maskSensitiveLogLine } from '../core/weblogic/weblogicOutputParser';
import { WebLogicDomainProfile } from '../core/weblogic/weblogicDomainInspector';
import { WebLogicRestAppInfo } from '../core/weblogic/weblogicRestClient';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import { DeploymentService } from './deploymentService';
import { WebLogicCredentialsService } from './weblogicCredentialsService';
import { WebLogicDeployerService } from './weblogicDeployerService';
import {
	WebLogicLifecycleService,
	WebLogicServerState,
	WebLogicServerStatusInfo,
} from './weblogicLifecycleService';

export { WebLogicServerState, WebLogicServerStatusInfo };

export interface PackageAndDeploySelection {
	domain?: WebLogicDomainProfile;
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile?: JDeveloperDeploymentProfile;
	noCompile?: boolean;
	suppressSuccessNotification?: boolean;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${maskSensitiveLogLine(message)}`);
}

/**
 * Thin Facade coordinating WebLogic credentials, server lifecycle, `weblogic.Deployer`,
 * and `DeploymentService` packaging.
 */
export class WebLogicServerService implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	private readonly credentialsService: WebLogicCredentialsService;
	private readonly lifecycleService: WebLogicLifecycleService;
	private readonly deployerService: WebLogicDeployerService;
	private readonly changeSubscriptions: vscode.Disposable[];

	constructor(
		private readonly jdevOutputChannel: vscode.OutputChannel,
		secrets: vscode.SecretStorage,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly deploymentService: DeploymentService,
		globalState?: vscode.Memento
	) {
		this.credentialsService = new WebLogicCredentialsService(jdevOutputChannel, secrets);
		this.lifecycleService = new WebLogicLifecycleService(
			jdevOutputChannel,
			this.credentialsService,
			async (options) => {
				await this.deployerService.notifyWebLogicFailure(options);
			},
			(domainId) => {
				this.deployerService.clearLiveApps(domainId);
			},
			(domain) => {
				void this.deployerService.refreshLiveAppsSilentIfStored(domain);
			},
			globalState
		);
		this.deployerService = new WebLogicDeployerService(
			jdevOutputChannel,
			this.credentialsService,
			this.lifecycleService
		);

		this.changeSubscriptions = [
			this.lifecycleService.onDidChange(() => this._onDidChange.fire()),
			this.deployerService.onDidChange(() => this._onDidChange.fire()),
		];
	}

	private preFlightChecker?: (
		domain: WebLogicDomainProfile,
		targetAppName: string,
		workspace?: JDeveloperWorkspace
	) => Promise<boolean>;

	get onDidLogLine(): vscode.Event<string> {
		return this.lifecycleService.onDidLogLine;
	}

	get onDidStartServerLog(): vscode.Event<void> {
		return this.lifecycleService.onDidStartServerLog;
	}

	setPreFlightChecker(
		checker: (
			domain: WebLogicDomainProfile,
			targetAppName: string,
			workspace?: JDeveloperWorkspace
		) => Promise<boolean>
	): void {
		this.preFlightChecker = checker;
	}

	getDomains(): readonly WebLogicDomainProfile[] {
		return this.lifecycleService.getDomains();
	}

	getDefaultDomainDisplayName(domain: WebLogicDomainProfile): string {
		return this.lifecycleService.getDefaultDomainDisplayName(domain);
	}

	getDomainDisplayName(domain: WebLogicDomainProfile): string {
		return this.lifecycleService.getDomainDisplayName(domain);
	}

	async renameDomain(domain?: WebLogicDomainProfile): Promise<void> {
		return this.lifecycleService.renameDomain(domain);
	}

	getConfiguredDomainId(): string | undefined {
		return this.lifecycleService.getConfiguredDomainId();
	}

	isActiveDomain(domain: WebLogicDomainProfile): boolean {
		return this.lifecycleService.isActiveDomain(domain);
	}

	getLiveDeployedApps(domainId: string): readonly string[] | undefined {
		return this.deployerService.getLiveDeployedApps(domainId);
	}

	getLiveDeployedAppDetails(domainId: string): readonly WebLogicRestAppInfo[] | undefined {
		return this.deployerService.getLiveDeployedAppDetails(domainId);
	}

	async isTcpPortOpen(host: string, port: number): Promise<boolean> {
		return this.lifecycleService.isTcpPortOpen(host, port);
	}

	async resolveDomainForAction(
		explicitDomain?: WebLogicDomainProfile,
		promptIfAmbiguous = true
	): Promise<WebLogicDomainProfile | undefined> {
		return this.lifecycleService.resolveDomain(explicitDomain, promptIfAmbiguous);
	}

	async waitForTcpPort(
		host: string,
		port: number,
		timeoutMs: number,
		token?: vscode.CancellationToken
	): Promise<boolean> {
		return this.lifecycleService.waitForTcpPort(host, port, timeoutMs, token);
	}

	async waitForServerRunning(
		domain: WebLogicDomainProfile,
		timeoutMs: number,
		token?: vscode.CancellationToken
	): Promise<boolean> {
		return this.lifecycleService.waitForServerRunning(domain, timeoutMs, token);
	}

	getEffectiveAdminUrl(domain: WebLogicDomainProfile): string {
		return this.lifecycleService.getEffectiveAdminUrl(domain);
	}

	getServerStatus(domain: WebLogicDomainProfile): WebLogicServerStatusInfo {
		return this.lifecycleService.getServerStatus(domain);
	}

	refreshDomains(probePorts = true): void {
		this.lifecycleService.refreshDomains(probePorts);
	}

	async registerCustomDomain(domainHome: string): Promise<void> {
		return this.lifecycleService.registerCustomDomain(domainHome);
	}

	async probeAllDomainPorts(): Promise<void> {
		return this.lifecycleService.probeAllDomainPorts();
	}

	async setActiveDomain(domain?: WebLogicDomainProfile): Promise<void> {
		return this.lifecycleService.setActiveDomain(domain);
	}

	async setCredentials(domain?: WebLogicDomainProfile): Promise<void> {
		const target = await this.lifecycleService.resolveDomain(domain, true);
		if (!target) {
			return;
		}
		await this.credentialsService.setCredentials(
			target,
			this.lifecycleService.getEffectiveAdminUrl(target)
		);
	}

	async clearCredentials(domain?: WebLogicDomainProfile): Promise<void> {
		const target = await this.lifecycleService.resolveDomain(domain, true);
		if (!target) {
			return;
		}
		await this.credentialsService.clearCredentials(target, false);
	}

	async startServer(
		domain?: WebLogicDomainProfile,
		options?: { debugMode?: boolean }
	): Promise<boolean> {
		return this.lifecycleService.startServer(domain, options);
	}

	async stopServer(domain?: WebLogicDomainProfile): Promise<boolean> {
		return this.lifecycleService.stopServer(domain);
	}

	async forceKillServer(domain?: WebLogicDomainProfile): Promise<boolean> {
		return this.lifecycleService.forceKillServer(domain);
	}

	async openAdminConsole(domain?: WebLogicDomainProfile): Promise<void> {
		return this.lifecycleService.openAdminConsole(domain);
	}

	async listDeployedApps(
		domain?: WebLogicDomainProfile,
		silent = false,
		explicitCreds?: { username: string; password: string }
	): Promise<string[]> {
		return this.deployerService.listDeployedApps(domain, silent, explicitCreds);
	}

	async deployArchiveToWebLogic(options: {
		domain?: WebLogicDomainProfile;
		archivePath?: string;
		appName?: string;
		redeploy?: boolean;
		suppressSuccessNotification?: boolean;
	}): Promise<boolean> {
		return this.deployerService.deployArchiveToWebLogic(options);
	}

	async redeployApp(domain: WebLogicDomainProfile | undefined, appName: string): Promise<boolean> {
		return this.deployerService.redeployApp(domain, appName);
	}

	async undeployApp(domain: WebLogicDomainProfile | undefined, appName: string): Promise<boolean> {
		return this.deployerService.undeployApp(domain, appName);
	}

	async undeployAppSilent(
		domain: WebLogicDomainProfile,
		appName: string,
		appVersion?: string,
		explicitCreds?: { username: string; password: string },
		options?: { allVersions?: boolean }
	): Promise<boolean> {
		return this.deployerService.undeployAppSilent(
			domain,
			appName,
			appVersion,
			explicitCreds,
			options
		);
	}

	async undeployMatchingAppBeforeCleanup(
		domain: WebLogicDomainProfile,
		appName: string
	): Promise<boolean> {
		return this.deployerService.undeployMatchingAppBeforeCleanup(domain, appName);
	}

	async deployExplodedToWebLogic(options: {
		domain: WebLogicDomainProfile;
		explodedDir: string;
		appName: string;
		forceCleanDeploy?: boolean;
		suppressSuccessNotification?: boolean;
	}): Promise<boolean> {
		return this.deployerService.deployExplodedToWebLogic(options);
	}

	async packageAndDeployToWebLogic(selection?: PackageAndDeploySelection): Promise<boolean> {
		const targetDomain = await this.lifecycleService.resolveDomain(selection?.domain, true);
		if (!targetDomain) {
			logLine(
				this.jdevOutputChannel,
				'[WARN] [WebLogic] Package & Deploy aborted: no target WebLogic domain selected.'
			);
			return false;
		}

		let workspace = selection?.workspace;
		let project = selection?.project;
		let profile = selection?.profile;

		if (!workspace || !profile) {
			const picked = await this.pickDeployableProfile();
			if (!picked) {
				logLine(
					this.jdevOutputChannel,
					'[WARN] [WebLogic] Package & Deploy cancelled: no profile selected.'
				);
				return false;
			}
			workspace = picked.workspace;
			project = picked.project;
			profile = picked.profile;
		}

		const appName = profile.enterpriseAppName || profile.name;
		if (this.preFlightChecker) {
			const proceed = await this.preFlightChecker(targetDomain, appName, workspace);
			if (!proceed) {
				return false;
			}
		}

		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(targetDomain);
		logLine(
			this.jdevOutputChannel,
			`[WebLogic] Starting Package & Deploy for "${profile.name}" → ${targetDomain.adminServerName} (${adminUrl})`
		);

		const packaged = await this.deploymentService.deployProfile({
			workspace,
			project,
			profile,
			mode: selection?.noCompile ? 'deployNoCompile' : 'deploy',
			suppressSuccessNotification: true,
		});
		if (!packaged) {
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Packaging of "${profile.name}" did not succeed; skipping WebLogic deployment.`
			);
			return false;
		}

		const archivePath = resolveExpectedArchivePath(workspace, profile, project);
		if (!archivePath || !fs.existsSync(archivePath)) {
			const msg = `Packaging finished, but expected archive was not found: ${archivePath ?? '(unknown)'}`;
			logLine(this.jdevOutputChannel, `[ERROR] [WebLogic] ${msg}`);
			vscode.window.showErrorMessage(msg);
			return false;
		}

		logLine(
			this.jdevOutputChannel,
			`[WebLogic] Packaging finished. Proceeding to deploy ${archivePath} to ${targetDomain.adminServerName} (${adminUrl})...`
		);

		return this.deployerService.deployArchiveToWebLogic({
			domain: targetDomain,
			archivePath,
			appName: profile.enterpriseAppName || profile.name,
			suppressSuccessNotification: selection?.suppressSuccessNotification,
		});
	}

	private async pickDeployableProfile(): Promise<
		| {
				workspace: JDeveloperWorkspace;
				project?: JDeveloperProject;
				profile: JDeveloperDeploymentProfile;
		  }
		| undefined
	> {
		const workspaces = this.discoveryService.getWorkspaces();
		const candidates: Array<
			vscode.QuickPickItem & {
				workspace: JDeveloperWorkspace;
				project?: JDeveloperProject;
				profile: JDeveloperDeploymentProfile;
			}
		> = [];

		for (const workspace of workspaces) {
			for (const profile of workspace.deploymentProfiles) {
				if (profile.profileType !== 'ear' && profile.profileType !== 'war') {
					continue;
				}
				candidates.push({
					label: profile.name,
					description: `${profile.profileType.toUpperCase()} • ${profile.archivePath ? path.basename(profile.archivePath) : workspace.name}`,
					detail: `Application: ${workspace.name}`,
					workspace,
					profile,
				});
			}
			for (const project of workspace.projects) {
				for (const profile of project.deploymentProfiles) {
					if (profile.profileType !== 'ear' && profile.profileType !== 'war') {
						continue;
					}
					candidates.push({
						label: profile.name,
						description: `${profile.profileType.toUpperCase()} • ${profile.archivePath ? path.basename(profile.archivePath) : project.name}`,
						detail: `Project: ${project.name} (${workspace.name})`,
						workspace,
						project,
						profile,
					});
				}
			}
		}

		if (candidates.length === 0) {
			vscode.window.showInformationMessage(
				'No EAR or WAR deployment profiles are available in the loaded workspace.'
			);
			return undefined;
		}

		const picked = await vscode.window.showQuickPick(candidates, {
			placeHolder: 'Select an EAR or WAR profile to Package & Deploy to WebLogic',
		});
		if (!picked) {
			return undefined;
		}
		return {
			workspace: picked.workspace,
			project: picked.project,
			profile: picked.profile,
		};
	}

	dispose(): void {
		for (const sub of this.changeSubscriptions) {
			sub.dispose();
		}
		this.deployerService.dispose();
		this.lifecycleService.dispose();
		this._onDidChange.dispose();
	}
}
