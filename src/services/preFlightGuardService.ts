import * as vscode from 'vscode';
import { JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import {
	DeployedAppEntry,
	detectSharedPortConflict,
	detectSiblingAppConflicts
} from '../core/weblogic/preFlightConflictDetector';
import {
	readCurrentDomainApps,
	WebLogicDomainProfile
} from '../core/weblogic/weblogicDomainInspector';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import { WebLogicServerService } from './weblogicServerService';

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

/**
 * Guards WebLogic deployments by detecting shared-port mismatches and sibling
 * EJB/JNDI/context-root application conflicts before deploy executes.
 */
export class PreFlightGuardService {
	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly weblogicService: WebLogicServerService
	) {}

	/**
	 * Runs pre-flight conflict checks. Returns true to proceed with deploy, false to abort.
	 */
	async checkBeforeDeploy(
		domain: WebLogicDomainProfile,
		targetAppName: string,
		workspace?: JDeveloperWorkspace
	): Promise<boolean> {
		const enabled = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<boolean>('enablePreFlightGuard', true);
		if (!enabled) {
			return true;
		}

		const portOk = await this.checkSharedPortConflict(domain);
		if (!portOk) {
			return false;
		}

		return this.checkSiblingAppConflicts(domain, targetAppName, workspace);
	}

	private async checkSharedPortConflict(domain: WebLogicDomainProfile): Promise<boolean> {
		const domains = this.weblogicService.getDomains();
		const targetOpen = await this.weblogicService.isTcpPortOpen(
			domain.connectHost,
			domain.listenPort
		);

		const listeningPorts: number[] = targetOpen ? [domain.listenPort] : [];
		if (!targetOpen) {
			for (const other of domains) {
				if (other.id === domain.id) {
					continue;
				}
				const open = await this.weblogicService.isTcpPortOpen(
					other.connectHost,
					other.listenPort
				);
				if (open) {
					listeningPorts.push(other.listenPort);
				}
			}
		}

		const mismatch = detectSharedPortConflict(
			domain.displayName,
			domain.listenPort,
			listeningPorts
		);
		if (!mismatch) {
			return true;
		}

		logLine(
			this.outputChannel,
			`[PreFlight] [WARN] Port mismatch on "${mismatch.domainDisplayName}": expected ${mismatch.expectedPort}, but port ${mismatch.respondingPort} is currently listening.`
		);
		const choice = await vscode.window.showWarningMessage(
			`Pre-Flight Guard: "${mismatch.domainDisplayName}" expects port ${mismatch.expectedPort}, but a WebLogic server is currently listening on port ${mismatch.respondingPort}.`,
			{ modal: true },
			'Continue Anyway',
			'Cancel'
		);
		if (choice !== 'Continue Anyway') {
			logLine(this.outputChannel, '[PreFlight] Deployment cancelled due to port mismatch.');
			return false;
		}
		return true;
	}

	private async checkSiblingAppConflicts(
		domain: WebLogicDomainProfile,
		targetAppName: string,
		workspace?: JDeveloperWorkspace
	): Promise<boolean> {
		const deployedApps = await this.collectDeployedApps(domain);
		const knownApps = this.collectKnownWorkspaceAppNames(workspace);
		const conflicts = detectSiblingAppConflicts(targetAppName, deployedApps, knownApps);
		if (conflicts.length === 0) {
			return true;
		}

		const primary = conflicts[0];
		const siblingNames = conflicts.map((c) => c.deployedName).join(', ');
		logLine(
			this.outputChannel,
			`[PreFlight] [WARN] Detected potential JNDI/sibling conflict for "${targetAppName}": ${siblingNames} (${primary.reason})`
		);

		const undeployBtn = `Undeploy ${primary.deployedName} & Continue`;
		const choice = await vscode.window.showWarningMessage(
			`Pre-Flight Conflict Guard: Existing app "${siblingNames}" on "${domain.displayName}" may conflict (JNDI/context root) with "${targetAppName}".`,
			{ modal: true },
			undeployBtn,
			'Continue',
			'Cancel'
		);

		if (choice === undeployBtn) {
			for (const conflict of conflicts) {
				logLine(
					this.outputChannel,
					`[PreFlight] Undeploying conflicting sibling app "${conflict.deployedName}" before deploying "${targetAppName}"...`
				);
				const removed = await this.weblogicService.undeployMatchingAppBeforeCleanup(
					domain,
					conflict.deployedName
				);
				if (!removed) {
					logLine(
						this.outputChannel,
						`[PreFlight] [ERROR] Failed to undeploy "${conflict.deployedName}". Aborting deploy.`
					);
					vscode.window.showErrorMessage(
						`Failed to undeploy conflicting application "${conflict.deployedName}".`
					);
					return false;
				}
			}
			return true;
		}

		if (choice === 'Continue') {
			logLine(
				this.outputChannel,
				`[PreFlight] Continuing deployment of "${targetAppName}" without undeploying "${siblingNames}".`
			);
			return true;
		}

		logLine(this.outputChannel, '[PreFlight] Deployment cancelled by user.');
		return false;
	}

	private async collectDeployedApps(domain: WebLogicDomainProfile): Promise<DeployedAppEntry[]> {
		const liveDetails = this.weblogicService.getLiveDeployedAppDetails(domain.id);
		if (liveDetails && liveDetails.length > 0) {
			return liveDetails.map((app) => ({
				name: app.name,
				appVersion: app.appVersion,
				state: app.state,
				sourcePath: app.sourcePath,
				stagingMode: app.stagingMode
			}));
		}

		const portOpen = await this.weblogicService.isTcpPortOpen(
			domain.connectHost,
			domain.listenPort
		);
		if (portOpen) {
			const liveNames = await this.weblogicService.listDeployedApps(domain, true);
			if (liveNames.length > 0) {
				return liveNames.map((name) => ({ name }));
			}
		}

		return readCurrentDomainApps(domain.configXmlPath).map((app) => ({
			name: app.name,
			sourcePath: app.sourcePath,
			stagingMode: app.stagingMode
		}));
	}

	private collectKnownWorkspaceAppNames(workspace?: JDeveloperWorkspace): string[] {
		const workspaces = workspace ? [workspace] : this.discoveryService.getWorkspaces();
		const names: string[] = [];
		for (const ws of workspaces) {
			for (const profile of ws.deploymentProfiles) {
				names.push(profile.enterpriseAppName || profile.name);
			}
			for (const project of ws.projects) {
				for (const profile of project.deploymentProfiles) {
					names.push(profile.enterpriseAppName || profile.name);
				}
			}
		}
		return names;
	}
}
