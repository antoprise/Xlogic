import * as vscode from 'vscode';
import { WebLogicDomainProfile } from '../core/weblogic/weblogicDomainInspector';
import { LiveClassSyncService } from '../services/liveClassSyncService';
import { LiveWebSyncService } from '../services/liveWebSyncService';
import { WebLogicServerService } from '../services/weblogicServerService';

interface HubMenuItem extends vscode.QuickPickItem {
	commandId: string;
}

/**
 * Consolidates Live Web Sync, Live .class Sync, WebLogic Server state, and
 * debugger state into a single status bar hub with a 9-action QuickPick menu.
 */
export class StatusBarHub implements vscode.Disposable {
	private readonly statusBarItem: vscode.StatusBarItem;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly weblogicService: WebLogicServerService,
		private readonly liveWebSyncService: LiveWebSyncService,
		private readonly liveClassSyncService: LiveClassSyncService
	) {
		this.statusBarItem = vscode.window.createStatusBarItem(
			vscode.StatusBarAlignment.Left,
			100
		);
		this.statusBarItem.command = 'jdeveloper.openStatusBarHub';

		this.liveWebSyncService.setExternalStatusBarManaged(true);
		this.liveClassSyncService.setExternalStatusBarManaged(true);

		this.disposables.push(
			this.weblogicService.onDidChange(() => this.refresh()),
			this.liveWebSyncService.onDidChangeStatus(() => this.refresh()),
			this.liveClassSyncService.onDidChangeStatus(() => this.refresh()),
			vscode.debug.onDidChangeActiveDebugSession(() => this.refresh())
		);

		this.refresh();
		this.statusBarItem.show();
	}

	/**
	 * Recomputes status bar text and tooltip from domain, sync, and debugger state.
	 */
	refresh(): void {
		const domain = this.resolveDisplayDomain();
		const webSnap = this.liveWebSyncService.getStatusSnapshot();
		const classSnap = this.liveClassSyncService.getStatusSnapshot();
		const javaDebugActive = vscode.debug.activeDebugSession?.type === 'java';

		const serverState = domain
			? this.weblogicService.getServerStatus(domain).state
			: 'stopped';
		const serverIcon =
			serverState === 'running'
				? '$(vm-running)'
				: serverState === 'starting' || serverState === 'stopping'
					? '$(sync~spin)'
					: '$(server)';

		const displayName = domain ? this.weblogicService.getDomainDisplayName(domain) : undefined;
		const parts: string[] = [
			domain && displayName ? `${serverIcon} ${displayName}:${domain.listenPort}` : `${serverIcon} Xlogic`
		];

		if (classSnap.pausedOnError) {
			parts.push('$(error) Java Errors');
		} else if (classSnap.pendingRedeploy) {
			parts.push('$(sync) Redeploy Classes');
		} else if (classSnap.text) {
			parts.push(classSnap.text);
		} else if (webSnap.active) {
			const syncLabel = webSnap.enabled ? '$(zap) Sync' : '$(debug-pause) Paused';
			parts.push(`${syncLabel} ${webSnap.appName ?? ''}`.trim());
		}

		if (javaDebugActive) {
			parts.push('$(bug) Debug');
		}

		this.statusBarItem.text = parts.join(' | ');
		this.statusBarItem.tooltip = this.buildTooltip(domain, serverState, webSnap, classSnap, javaDebugActive);
	}

	/**
	 * Opens the unified 9-action WebLogic & FastDev command hub QuickPick.
	 */
	async openHubMenu(): Promise<void> {
		const domain = this.resolveDisplayDomain();
		const displayName = domain ? this.weblogicService.getDomainDisplayName(domain) : undefined;
		const webSnap = this.liveWebSyncService.getStatusSnapshot();
		const classSnap = this.liveClassSyncService.getStatusSnapshot();
		const serverState = domain ? this.weblogicService.getServerStatus(domain).state : 'stopped';

		const items: HubMenuItem[] = [
			{
				label: '$(play) Run on WebLogic',
				description: domain && displayName ? `${displayName} (:${domain.listenPort})` : 'Select domain & run',
				commandId: 'jdeveloper.runOnWebLogic'
			},
			{
				label: '$(bug) Attach Debugger (JDWP)',
				description: 'Attach Java debugger to running WebLogic server',
				commandId: 'jdeveloper.attachDebugger'
			},
			{
				label: '$(refresh) Rebuild & Redeploy Exploded App',
				description: 'Recompile workspace and sync exploded directory',
				commandId: 'jdeveloper.rebuildExplodedApp'
			},
			{
				label: '$(sync) Redeploy Synced Classes',
				description: classSnap.pendingRedeploy
					? 'Pending .class changes ready to redeploy'
					: 'Trigger -redeploy -nostage for synced classes',
				commandId: 'jdeveloper.redeploySyncedClasses'
			},
			{
				label: webSnap.enabled
					? '$(debug-pause) Pause Live Web Sync'
					: '$(zap) Resume Live Web Sync',
				description: webSnap.active
					? `Session: ${webSnap.appName ?? 'active'}`
					: 'Toggle public_html sync on save',
				commandId: 'jdeveloper.toggleLiveWebSync'
			},
			{
				label: '$(play-circle) Start WebLogic',
				description: domain && displayName ? `${displayName} (${serverState})` : 'Start WebLogic domain',
				commandId: 'jdeveloper.startWebLogic'
			},
			{
				label: '$(debug-stop) Stop WebLogic',
				description: displayName ? `Stop ${displayName}` : 'Stop WebLogic domain',
				commandId: 'jdeveloper.stopWebLogic'
			},
			{
				label: '$(terminal) Open WebLogic Log Terminal',
				description: 'Show colorized WebLogic output with clickable stack traces',
				commandId: 'jdeveloper.openWebLogicLogTerminal'
			},
			{
				label: '$(pulse) Run Environment Doctor',
				description: 'Verify Oracle_Home, ojmake, ojdeploy, JDK 8, domains & sync state',
				commandId: 'jdeveloper.runEnvironmentDoctor'
			}
		];

		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: displayName
				? `Xlogic Hub — ${displayName} (${serverState})`
				: 'Xlogic Hub — Select an action'
		});
		if (picked) {
			await vscode.commands.executeCommand(picked.commandId);
		}
	}

	private resolveDisplayDomain(): WebLogicDomainProfile | undefined {
		const domains = this.weblogicService.getDomains();
		return domains.find((d) => this.weblogicService.isActiveDomain(d)) ?? domains[0];
	}

	private buildTooltip(
		domain: WebLogicDomainProfile | undefined,
		serverState: string,
		webSnap: ReturnType<LiveWebSyncService['getStatusSnapshot']>,
		classSnap: ReturnType<LiveClassSyncService['getStatusSnapshot']>,
		javaDebugActive: boolean
	): string {
		const displayName = domain ? this.weblogicService.getDomainDisplayName(domain) : undefined;
		const lines: string[] = [
			domain && displayName
				? `WebLogic: ${displayName} (${domain.adminServerName}, ${serverState}, ${domain.adminUrl})`
				: 'WebLogic: No domain discovered'
		];
		if (webSnap.active) {
			lines.push(
				`Live Web Sync: ${webSnap.enabled ? 'Watching' : 'Paused'} (${webSnap.appName ?? ''})`
			);
		}
		if (classSnap.active) {
			const detail = classSnap.pausedOnError
				? 'Paused on Java compile errors'
				: classSnap.pendingRedeploy
					? 'Classes synced (click hub to redeploy)'
					: 'Active';
			lines.push(`Live .class Sync: ${detail}`);
		}
		lines.push(`Debugger: ${javaDebugActive ? 'Java JDWP attached' : 'Not attached'}`);
		lines.push('Click to open JDeveloper Command Hub');
		return lines.join('\n');
	}

	dispose(): void {
		this.liveWebSyncService.setExternalStatusBarManaged(false);
		this.liveClassSyncService.setExternalStatusBarManaged(false);
		this.statusBarItem.dispose();
		for (const item of this.disposables) {
			item.dispose();
		}
		this.disposables.length = 0;
	}
}
