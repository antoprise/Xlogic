import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import {
	projectRequiresOjmakeClasses,
	syncClassOutputDirectory,
	syncSingleClassFamily,
} from '../core/weblogic/classSyncHelper';
import {
	ExplodedClassModuleMapping,
	ExplodedDeploymentMetadata,
} from '../core/weblogic/explodedDeployBuilder';

const DEBOUNCE_MS = 300;
const FULL_SYNC_THRESHOLD = 20;

interface PendingChange {
	mod: ExplodedClassModuleMapping;
	relPath: string;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getClassModuleSourceDir(mod: ExplodedClassModuleMapping): string {
	if (mod.jdtBinDir) {
		return mod.jdtBinDir;
	}
	return path.resolve(path.dirname(mod.sourceClassesDir), '.jdev-vscode', 'bin');
}

export function workspaceHasJavaCompileErrors(workspace: JDeveloperWorkspace): boolean {
	const rootKey = normalizePathKey(workspace.rootDir);
	const ojmakeProjectRoots = workspace.projects
		.filter((p) => projectRequiresOjmakeClasses(p))
		.map((p) => normalizePathKey(p.rootDir));
	for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
		if (uri.scheme !== 'file' || !uri.fsPath.toLowerCase().endsWith('.java')) {
			continue;
		}
		const fileKey = normalizePathKey(uri.fsPath);
		const rel = path.relative(rootKey, fileKey);
		if (rel.startsWith('..') || path.isAbsolute(rel)) {
			continue;
		}
		if (
			ojmakeProjectRoots.some((projRoot) => {
				const pRel = path.relative(projRoot, fileKey);
				return !pRel.startsWith('..') && !path.isAbsolute(pRel);
			})
		) {
			continue;
		}
		if (diagnostics.some((d) => d.severity === vscode.DiagnosticSeverity.Error)) {
			return true;
		}
	}
	return false;
}

export interface LiveClassSyncStatusSnapshot {
	active: boolean;
	enabled: boolean;
	appName?: string;
	pausedOnError: boolean;
	pendingRedeploy: boolean;
	text: string;
	tooltip: string;
}

/**
 * Silently watches `redhat.java` compiled `.class` output under `.jdev-vscode/bin/`
 * for the active exploded session, syncing changed class families to WebLogic's exploded
 * folder after verifying zero Java compile errors. Never shows toast notifications on save.
 */
export class LiveClassSyncService implements vscode.Disposable {
	private readonly _onDidChangeStatus = new vscode.EventEmitter<void>();
	readonly onDidChangeStatus = this._onDidChangeStatus.event;

	private readonly statusBarItem: vscode.StatusBarItem;
	private watchers: vscode.FileSystemWatcher[] = [];
	private activeMetadata: ExplodedDeploymentMetadata | undefined;
	private activeWorkspace: JDeveloperWorkspace | undefined;
	private onRedeployRequested: (() => Promise<boolean>) | undefined;
	private debounceTimer: NodeJS.Timeout | undefined;
	private resetTimer: NodeJS.Timeout | undefined;
	private pendingChanges = new Map<string, PendingChange>();
	private pendingRedeploy = false;
	private loggedCompileErrorPause = false;
	private pausedOnError = false;
	private externalStatusBarManaged = false;
	private lastStatusText = '';
	private lastStatusTooltip = '';

	constructor(private readonly outputChannel: vscode.OutputChannel) {
		this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
		this.statusBarItem.command = 'jdeveloper.redeploySyncedClasses';
	}

	isEnabled(): boolean {
		return vscode.workspace
			.getConfiguration('jdeveloper')
			.get<boolean>('liveClassSync', true);
	}

	hasPendingRedeploy(): boolean {
		return this.pendingRedeploy;
	}

	stopSessionIfMatchesWorkspace(workspaceFilePath: string): boolean {
		if (!this.activeWorkspace) {
			return false;
		}
		if (normalizePathKey(this.activeWorkspace.filePath) !== normalizePathKey(workspaceFilePath)) {
			return false;
		}
		this.stopSession();
		return true;
	}

	setExternalStatusBarManaged(managed: boolean): void {
		this.externalStatusBarManaged = managed;
		if (managed) {
			this.statusBarItem.hide();
		} else if (this.lastStatusText) {
			this.statusBarItem.text = this.lastStatusText;
			this.statusBarItem.tooltip = this.lastStatusTooltip;
			this.statusBarItem.show();
		}
	}

	getStatusSnapshot(): LiveClassSyncStatusSnapshot {
		return {
			active: Boolean(this.activeMetadata),
			enabled: this.isEnabled(),
			appName: this.activeMetadata?.appName,
			pausedOnError: this.pausedOnError,
			pendingRedeploy: this.pendingRedeploy,
			text: this.lastStatusText,
			tooltip: this.lastStatusTooltip
		};
	}

	clearPendingRedeploy(): void {
		this.pendingRedeploy = false;
		if (this.activeMetadata) {
			this.applyStatus('', '', false);
		}
	}

	private applyStatus(text: string, tooltip: string, visible: boolean): void {
		this.lastStatusText = visible ? text : '';
		this.lastStatusTooltip = visible ? tooltip : '';
		if (visible) {
			this.statusBarItem.text = text;
			this.statusBarItem.tooltip = tooltip;
			if (!this.externalStatusBarManaged) {
				this.statusBarItem.show();
			}
		} else {
			this.statusBarItem.hide();
		}
		this._onDidChangeStatus.fire();
	}

	activateSession(
		metadata: ExplodedDeploymentMetadata,
		workspace: JDeveloperWorkspace,
		onRedeployRequested: () => Promise<boolean>
	): void {
		this.stopSession();
		this.activeMetadata = metadata;
		this.activeWorkspace = workspace;
		this.onRedeployRequested = onRedeployRequested;
		this.pendingRedeploy = false;
		this.loggedCompileErrorPause = false;

		for (const mod of metadata.classModules) {
			const project = workspace.projects.find((p) => p.name === mod.projectName);
			if (project && projectRequiresOjmakeClasses(project)) {
				logLine(
					this.outputChannel,
					`[LiveClassSync] Skipping JDT watch for "${mod.projectName}" (dot-named package folders require ojmake classes output).`
				);
				continue;
			}
			const jdtDir = getClassModuleSourceDir(mod);
			if (!fs.existsSync(jdtDir)) {
				continue;
			}
			const pattern = new vscode.RelativePattern(jdtDir, '**/*');
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			const enqueue = (uri: vscode.Uri): void => {
				if (uri.scheme === 'file') {
					this.enqueueChange(mod, jdtDir, uri.fsPath);
				}
			};
			watcher.onDidChange(enqueue);
			watcher.onDidCreate(enqueue);
			watcher.onDidDelete(enqueue);
			this.watchers.push(watcher);
		}
	}

	stopSession(): void {
		for (const watcher of this.watchers) {
			watcher.dispose();
		}
		this.watchers = [];
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		if (this.resetTimer) {
			clearTimeout(this.resetTimer);
			this.resetTimer = undefined;
		}
		this.pendingChanges.clear();
		this.activeMetadata = undefined;
		this.activeWorkspace = undefined;
		this.onRedeployRequested = undefined;
		this.pendingRedeploy = false;
		this.loggedCompileErrorPause = false;
		this.pausedOnError = false;
		this.applyStatus('', '', false);
	}

	async redeploySyncedClasses(): Promise<boolean> {
		if (!this.onRedeployRequested) {
			vscode.window.showInformationMessage(
				'No active JDeveloper exploded deployment session to redeploy.'
			);
			return false;
		}
		this.applyStatus('$(sync~spin) Redeploying classes...', 'Redeploying synced classes to WebLogic...', true);
		const ok = await this.onRedeployRequested();
		if (ok) {
			this.clearPendingRedeploy();
		} else {
			this.applyStatus(
				'$(sync) Classes synced (Click to Redeploy)',
				'Compiled classes copied to exploded folder. Click to fast -redeploy -nostage on WebLogic.',
				true
			);
		}
		return ok;
	}

	private enqueueChange(
		mod: ExplodedClassModuleMapping,
		jdtDir: string,
		filePath: string
	): void {
		if (!this.activeMetadata || !this.isEnabled()) {
			return;
		}
		const relPath = path
			.relative(path.resolve(jdtDir), path.resolve(filePath))
			.replace(/\\/g, '/')
			.replace(/^\/+/, '');
		if (!relPath || relPath.startsWith('..')) {
			return;
		}

		const key = `${normalizePathKey(mod.explodedClassesDir)}::${relPath.toLowerCase()}`;
		this.pendingChanges.set(key, { mod, relPath });

		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = undefined;
			this.flushPendingChanges();
		}, DEBOUNCE_MS);
		if (typeof this.debounceTimer.unref === 'function') {
			this.debounceTimer.unref();
		}
	}

	private flushPendingChanges(): void {
		if (!this.activeMetadata || !this.activeWorkspace || !this.isEnabled()) {
			this.pendingChanges.clear();
			return;
		}

		if (workspaceHasJavaCompileErrors(this.activeWorkspace)) {
			if (!this.loggedCompileErrorPause) {
				this.loggedCompileErrorPause = true;
				logLine(
					this.outputChannel,
					'[LiveClassSync] Paused .class sync because workspace contains Java compile errors.'
				);
			}
			this.pausedOnError = true;
			this.applyStatus(
				'$(error) Class sync paused (Java errors)',
				'Fix Java compile errors to resume automatic .class sync.',
				true
			);
			return;
		}
		this.loggedCompileErrorPause = false;
		this.pausedOnError = false;

		const changes = Array.from(this.pendingChanges.values());
		this.pendingChanges.clear();
		if (changes.length === 0) {
			return;
		}

		let copied = 0;
		let removed = 0;
		const errors: string[] = [];

		if (changes.length > FULL_SYNC_THRESHOLD) {
			const seenMods = new Set<string>();
			for (const { mod } of changes) {
				const modKey = normalizePathKey(mod.explodedClassesDir);
				if (seenMods.has(modKey)) {
					continue;
				}
				seenMods.add(modKey);
				const res = syncClassOutputDirectory(
					getClassModuleSourceDir(mod),
					mod.explodedClassesDir,
					{ isEjbModule: mod.isEjbModule === true, pruneStale: true }
				);
				copied += res.copiedFiles.length;
				removed += res.removedFiles.length;
				errors.push(...res.errors);
			}
		} else {
			for (const { mod, relPath } of changes) {
				const res = syncSingleClassFamily(
					getClassModuleSourceDir(mod),
					mod.explodedClassesDir,
					relPath,
					mod.isEjbModule === true
				);
				copied += res.copiedFiles.length;
				removed += res.removedFiles.length;
				errors.push(...res.errors);
			}
		}

		if (errors.length > 0) {
			logLine(
				this.outputChannel,
				`[WARN] [LiveClassSync] Skipped ${errors.length} locked/unreadable file(s): ${errors[0]}`
			);
		}

		if (copied === 0 && removed === 0) {
			return;
		}

		logLine(
			this.outputChannel,
			`[LiveClassSync] Synced ${copied} file(s), removed ${removed} stale class(es) from .jdev-vscode/bin.`
		);

		const isJavaDebugActive = vscode.debug.activeDebugSession?.type === 'java';
		const autoReloadActive = isJavaDebugActive || this.activeMetadata.fastSwapEnabled === true;

		if (this.resetTimer) {
			clearTimeout(this.resetTimer);
			this.resetTimer = undefined;
		}

		if (autoReloadActive) {
			this.applyStatus(
				`$(check) Classes synced (${copied})`,
				isJavaDebugActive
					? 'Classes synced alongside active Java Debug session (HCR).'
					: 'Classes synced for WebLogic FastSwap.',
				true
			);
			this.resetTimer = setTimeout(() => {
				if (!this.pendingRedeploy) {
					this.applyStatus('', '', false);
				}
			}, 5000);
			if (typeof this.resetTimer.unref === 'function') {
				this.resetTimer.unref();
			}
		} else {
			this.pendingRedeploy = true;
			this.applyStatus(
				'$(sync) Classes synced (Click to Redeploy)',
				'Compiled classes copied to exploded folder. Click to fast -redeploy -nostage on WebLogic.',
				true
			);
		}
	}

	dispose(): void {
		this.stopSession();
		this.statusBarItem.dispose();
		this._onDidChangeStatus.dispose();
	}
}
