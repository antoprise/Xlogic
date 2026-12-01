import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	classifyWebAssetChange,
	ExplodedDeploymentMetadata,
	ExplodedWebModuleMapping,
	syncSingleWebAssetFile,
	writeExplodedMetadata,
} from '../core/weblogic/explodedDeployBuilder';
import { WebLogicDomainProfile } from '../core/weblogic/weblogicDomainInspector';

export interface ActiveExplodedSession {
	metadata: ExplodedDeploymentMetadata;
	domain: WebLogicDomainProfile;
	onRedeployRequested: () => Promise<boolean>;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface LiveWebSyncStatusSnapshot {
	active: boolean;
	appName?: string;
	enabled: boolean;
	text: string;
	tooltip: string;
	transient: boolean;
}

export class LiveWebSyncService implements vscode.Disposable {
	private readonly _onDidChangeStatus = new vscode.EventEmitter<void>();
	readonly onDidChangeStatus = this._onDidChangeStatus.event;

	private readonly statusBarItem: vscode.StatusBarItem;
	private readonly saveListener: vscode.Disposable;
	private watchers: vscode.FileSystemWatcher[] = [];
	private activeSession: ActiveExplodedSession | undefined;
	private statusResetTimer: NodeJS.Timeout | undefined;
	private descriptorWarned = false;
	private externalStatusBarManaged = false;
	private lastStatusText = '';
	private lastStatusTooltip = '';
	private transientStatus = false;

	constructor(private readonly outputChannel: vscode.OutputChannel) {
		this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
		this.statusBarItem.command = 'jdeveloper.toggleLiveWebSync';

		this.saveListener = vscode.workspace.onDidSaveTextDocument((document) => {
			if (document.uri.scheme === 'file') {
				this.handleFileChanged(document.uri.fsPath, 'saved');
			}
		});
	}

	isEnabled(): boolean {
		return vscode.workspace
			.getConfiguration('jdeveloper')
			.get<boolean>('liveWebSync', true);
	}

	getActiveSession(): ActiveExplodedSession | undefined {
		return this.activeSession;
	}

	stopSessionIfMatchesWorkspace(workspaceRootDir: string): boolean {
		if (!this.activeSession) {
			return false;
		}
		const rootKey = normalizePathKey(workspaceRootDir);
		const isUnderRoot = (candidatePath: string): boolean => {
			const candKey = normalizePathKey(candidatePath);
			if (candKey === rootKey) {
				return true;
			}
			const rel = path.relative(rootKey, candKey);
			return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
		};
		const matches =
			isUnderRoot(this.activeSession.metadata.explodedDir) ||
			this.activeSession.metadata.webModules.some((m) => isUnderRoot(m.sourceWebRootDir));
		if (!matches) {
			return false;
		}
		this.stopSession();
		return true;
	}

	isSessionActive(explodedDir: string, domainId: string): boolean {
		if (!this.activeSession) {
			return false;
		}
		return (
			normalizePathKey(this.activeSession.metadata.explodedDir) ===
				normalizePathKey(explodedDir) &&
			this.activeSession.domain.id === domainId
		);
	}

	activateSession(
		metadata: ExplodedDeploymentMetadata,
		domain: WebLogicDomainProfile,
		onRedeployRequested: () => Promise<boolean>
	): void {
		this.clearWatchers();
		this.descriptorWarned = false;
		this.activeSession = { metadata, domain, onRedeployRequested };

		for (const mod of metadata.webModules) {
			if (!fs.existsSync(mod.sourceWebRootDir)) {
				continue;
			}
			const pattern = new vscode.RelativePattern(mod.sourceWebRootDir, '**/*');
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			watcher.onDidCreate((uri) => {
				if (uri.scheme === 'file') {
					this.handleFileChanged(uri.fsPath, 'created');
				}
			});
			watcher.onDidDelete((uri) => {
				if (uri.scheme === 'file') {
					this.handleFileDeleted(uri.fsPath);
				}
			});
			this.watchers.push(watcher);
		}

		this.renderIdleStatus();
		logLine(
			this.outputChannel,
			`[LiveSync] Watching ${metadata.webModules.length} web root(s) for "${metadata.appName}" → ${metadata.explodedDir}`
		);
	}

	stopSession(): void {
		this.clearWatchers();
		this.clearStatusTimer();
		this.activeSession = undefined;
		this.statusBarItem.hide();
	}

	async toggleLiveWebSync(): Promise<void> {
		const config = vscode.workspace.getConfiguration('jdeveloper');
		const nextState = !this.isEnabled();
		await config.update('liveWebSync', nextState, vscode.ConfigurationTarget.Global);
		this.renderIdleStatus();
		vscode.window.showInformationMessage(
			`JDeveloper Live Web Sync on Save is now ${nextState ? 'ENABLED' : 'PAUSED'}.`
		);
	}

	private findMatchingModule(
		filePath: string
	): { module: ExplodedWebModuleMapping; relPath: string } | undefined {
		if (!this.activeSession) {
			return undefined;
		}
		const targetKey = normalizePathKey(filePath);
		for (const mod of this.activeSession.metadata.webModules) {
			const rootKey = normalizePathKey(mod.sourceWebRootDir);
			const relCheck = path.relative(rootKey, targetKey);
			if (relCheck && !relCheck.startsWith('..') && !path.isAbsolute(relCheck)) {
				const rawRel = path
					.relative(path.resolve(mod.sourceWebRootDir), path.resolve(filePath))
					.replace(/\\/g, '/')
					.replace(/^\/+/, '');
				return { module: mod, relPath: rawRel };
			}
		}
		return undefined;
	}

	private handleFileChanged(filePath: string, reason: 'saved' | 'created'): void {
		if (!this.activeSession || !this.isEnabled()) {
			return;
		}

		const matched = this.findMatchingModule(filePath);
		if (!matched) {
			return;
		}

		const kind = classifyWebAssetChange(matched.relPath);
		if (kind === 'ignored') {
			return;
		}

		const startedAt = Date.now();
		const destFilePath = path.join(
			matched.module.explodedWarDir,
			...matched.relPath.split('/')
		);

		try {
			const applied = syncSingleWebAssetFile(
				filePath,
				destFilePath,
				matched.relPath,
				matched.module.contextRoot
			);
			if (applied === 'ignored') {
				return;
			}

			const elapsedMs = Date.now() - startedAt;
			this.activeSession.metadata.lastWebSyncAt = Date.now();
			writeExplodedMetadata(this.activeSession.metadata);

			const fileName = path.basename(filePath);
			if (applied === 'descriptorRequiresRedeploy') {
				logLine(
					this.outputChannel,
					`[LiveSync] Synced descriptor ${matched.module.projectName}/${matched.relPath} (${elapsedMs}ms) — WebLogic redeploy recommended.`
				);
				this.showTransientStatus(
					`$(warning) Descriptor ${fileName} changed (Redeploy recommended)`
				);
				if (!this.descriptorWarned) {
					this.descriptorWarned = true;
					const session = this.activeSession;
					void vscode.window
						.showWarningMessage(
							`Updated deployment descriptor "${matched.relPath}". WebLogic usually requires a redeploy for descriptor changes to take effect.`,
							'Redeploy Now'
						)
						.then((clicked) => {
							this.descriptorWarned = false;
							if (clicked === 'Redeploy Now' && this.activeSession === session) {
								void session.onRedeployRequested();
							}
						});
				}
			} else {
				logLine(
					this.outputChannel,
					`[LiveSync] ${reason === 'created' ? 'Added' : 'Synced'} ${matched.module.projectName}/${matched.relPath} (${elapsedMs}ms)`
				);
				this.showTransientStatus(`$(check) Synced ${fileName} (${elapsedMs}ms)`);
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			logLine(
				this.outputChannel,
				`[WARN] [LiveSync] Failed to sync ${matched.relPath}: ${msg}`
			);
		}
	}

	private handleFileDeleted(filePath: string): void {
		if (!this.activeSession || !this.isEnabled()) {
			return;
		}

		const matched = this.findMatchingModule(filePath);
		if (!matched || classifyWebAssetChange(matched.relPath) === 'ignored') {
			return;
		}

		const destFilePath = path.join(
			matched.module.explodedWarDir,
			...matched.relPath.split('/')
		);
		if (!fs.existsSync(destFilePath)) {
			return;
		}

		try {
			fs.rmSync(destFilePath, { recursive: true, force: true });
			this.activeSession.metadata.lastWebSyncAt = Date.now();
			writeExplodedMetadata(this.activeSession.metadata);
			logLine(
				this.outputChannel,
				`[LiveSync] Removed ${matched.module.projectName}/${matched.relPath} from exploded directory.`
			);
			this.showTransientStatus(`$(trash) Removed ${path.basename(filePath)}`);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			logLine(
				this.outputChannel,
				`[WARN] [LiveSync] Failed to remove ${matched.relPath}: ${msg}`
			);
		}
	}

	setExternalStatusBarManaged(managed: boolean): void {
		this.externalStatusBarManaged = managed;
		if (managed) {
			this.statusBarItem.hide();
		} else {
			this.renderIdleStatus();
		}
	}

	getStatusSnapshot(): LiveWebSyncStatusSnapshot {
		return {
			active: Boolean(this.activeSession),
			appName: this.activeSession?.metadata.appName,
			enabled: this.isEnabled(),
			text: this.lastStatusText,
			tooltip: this.lastStatusTooltip,
			transient: this.transientStatus
		};
	}

	private renderIdleStatus(): void {
		this.transientStatus = false;
		if (!this.activeSession) {
			this.lastStatusText = '';
			this.lastStatusTooltip = '';
			this.statusBarItem.hide();
			this._onDidChangeStatus.fire();
			return;
		}
		if (this.isEnabled()) {
			this.lastStatusText = `$(zap) Live Sync: ${this.activeSession.metadata.appName}`;
			this.lastStatusTooltip = `Watching public_html/ for "${this.activeSession.metadata.appName}". Click to pause.`;
		} else {
			this.lastStatusText = `$(debug-pause) Live Sync Paused: ${this.activeSession.metadata.appName}`;
			this.lastStatusTooltip = 'Live Web Sync on Save is paused. Click to resume.';
		}
		this.statusBarItem.text = this.lastStatusText;
		this.statusBarItem.tooltip = this.lastStatusTooltip;
		if (!this.externalStatusBarManaged) {
			this.statusBarItem.show();
		}
		this._onDidChangeStatus.fire();
	}

	private showTransientStatus(text: string): void {
		this.clearStatusTimer();
		this.transientStatus = true;
		this.lastStatusText = text;
		this.statusBarItem.text = text;
		if (!this.externalStatusBarManaged) {
			this.statusBarItem.show();
		}
		this._onDidChangeStatus.fire();
		this.statusResetTimer = setTimeout(() => {
			this.renderIdleStatus();
		}, 4000);
		if (typeof this.statusResetTimer.unref === 'function') {
			this.statusResetTimer.unref();
		}
	}

	private clearStatusTimer(): void {
		if (this.statusResetTimer) {
			clearTimeout(this.statusResetTimer);
			this.statusResetTimer = undefined;
		}
	}

	private clearWatchers(): void {
		for (const watcher of this.watchers) {
			watcher.dispose();
		}
		this.watchers = [];
	}

	dispose(): void {
		this.stopSession();
		this.saveListener.dispose();
		this.statusBarItem.dispose();
		this._onDidChangeStatus.dispose();
	}
}
