import * as path from 'path';
import * as vscode from 'vscode';
import { JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import { parseJwsFile } from '../core/parsers/jwsParser';
import {
	resolveNextActiveWorkspacePath,
	WorkspaceTrackingState,
} from '../core/workspace/workspaceStateHelper';

const DISCOVERY_EXCLUDE_GLOB = '**/{node_modules,.git,classes,deploy}/**';
const IMPORTED_JWS_PATHS_KEY = 'jdeveloper.importedJwsPaths';
const DISMISSED_JWS_PATHS_KEY = 'jdeveloper.dismissedJwsPaths';

function normalizePathKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

export class ApplicationDiscoveryService implements vscode.Disposable {
	private readonly tracking: WorkspaceTrackingState;
	private workspaces: JDeveloperWorkspace[] = [];
	private activeWorkspacePath: string | undefined;
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;
	private readonly _onDidCloseWorkspace = new vscode.EventEmitter<JDeveloperWorkspace>();
	readonly onDidCloseWorkspace = this._onDidCloseWorkspace.event;

	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly workspaceState?: vscode.Memento
	) {
		this.tracking = new WorkspaceTrackingState({
			importedPaths: workspaceState?.get<string[]>(IMPORTED_JWS_PATHS_KEY, []),
			dismissedPaths: workspaceState?.get<string[]>(DISMISSED_JWS_PATHS_KEY, []),
		});
	}

	private async persistTracking(): Promise<void> {
		if (!this.workspaceState) {
			return;
		}
		const snapshot = this.tracking.toSnapshot();
		await this.workspaceState.update(IMPORTED_JWS_PATHS_KEY, snapshot.importedPaths);
		await this.workspaceState.update(DISMISSED_JWS_PATHS_KEY, snapshot.dismissedPaths);
	}

	getWorkspaces(): readonly JDeveloperWorkspace[] {
		return this.workspaces;
	}

	async discoverAndRefresh(): Promise<void> {
		const foundUris = await vscode.workspace.findFiles('**/*.jws', DISCOVERY_EXCLUDE_GLOB);
		const candidatePaths = this.tracking.computeCandidatePaths(foundUris.map((uri) => uri.fsPath));

		const loaded: JDeveloperWorkspace[] = [];
		for (const jwsPath of candidatePaths) {
			const workspace = await this.tryParseWorkspace(jwsPath);
			if (workspace) {
				loaded.push(workspace);
			}
		}

		loaded.sort((a, b) => a.name.localeCompare(b.name));
		this.workspaces = loaded;
		if (!this.activeWorkspacePath || !loaded.some((w) => normalizePathKey(w.filePath) === normalizePathKey(this.activeWorkspacePath!))) {
			this.activeWorkspacePath = loaded[0]?.filePath;
		}
		void vscode.commands.executeCommand(
			'setContext',
			'jdeveloper.hasWorkspace',
			loaded.length > 0
		);
		logLine(
			this.outputChannel,
			`Discovery complete: ${loaded.length} JDeveloper application(s) loaded.`
		);
		this._onDidChange.fire();
	}

	async importApplication(jwsPath: string): Promise<JDeveloperWorkspace | undefined> {
		const resolved = path.resolve(jwsPath);
		const key = normalizePathKey(resolved);

		let workspace: JDeveloperWorkspace;
		try {
			workspace = await parseJwsFile(resolved);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(this.outputChannel, `[ERROR] Failed to import ${resolved}: ${message}`);
			vscode.window.showErrorMessage(`Failed to import JDeveloper application: ${message}`);
			return undefined;
		}

		this.tracking.addImported(resolved);
		await this.persistTracking();

		const remaining = this.workspaces.filter((ws) => normalizePathKey(ws.filePath) !== key);
		remaining.push(workspace);
		remaining.sort((a, b) => a.name.localeCompare(b.name));
		this.workspaces = remaining;
		this.activeWorkspacePath = workspace.filePath;
		void vscode.commands.executeCommand(
			'setContext',
			'jdeveloper.hasWorkspace',
			remaining.length > 0
		);

		this.logWorkspaceSummary('Imported', workspace);
		this._onDidChange.fire();
		return workspace;
	}

	async closeApplication(jwsPath: string): Promise<JDeveloperWorkspace | undefined> {
		const resolved = path.resolve(jwsPath);
		const key = normalizePathKey(resolved);
		const target = this.workspaces.find((ws) => normalizePathKey(ws.filePath) === key);
		if (!target) {
			return undefined;
		}

		this.tracking.closeApplication(resolved);
		await this.persistTracking();

		const remaining = this.workspaces.filter((ws) => normalizePathKey(ws.filePath) !== key);
		this.workspaces = remaining;
		this.activeWorkspacePath = resolveNextActiveWorkspacePath(
			remaining,
			resolved,
			this.activeWorkspacePath
		);
		void vscode.commands.executeCommand(
			'setContext',
			'jdeveloper.hasWorkspace',
			remaining.length > 0
		);

		logLine(
			this.outputChannel,
			`Closed application "${target.name}" (no files deleted) — ${target.filePath}`
		);
		this._onDidCloseWorkspace.fire(target);
		this._onDidChange.fire();
		return target;
	}

	private async tryParseWorkspace(jwsPath: string): Promise<JDeveloperWorkspace | undefined> {
		try {
			const workspace = await parseJwsFile(jwsPath);
			this.logWorkspaceSummary('Discovered', workspace);
			return workspace;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(this.outputChannel, `[ERROR] Failed to parse ${jwsPath}: ${message}`);
			return undefined;
		}
	}

	private logWorkspaceSummary(action: string, workspace: JDeveloperWorkspace): void {
		const totalWarnings =
			workspace.warnings.length +
			workspace.projects.reduce((sum, proj) => sum + proj.warnings.length, 0);

		logLine(
			this.outputChannel,
			`${action} "${workspace.name}" (${workspace.projects.length} project(s), ${totalWarnings} warning(s)) — ${workspace.filePath}`
		);

		for (const warning of workspace.warnings) {
			logLine(this.outputChannel, `  [WARN] [${workspace.name}] ${warning}`);
		}
		for (const project of workspace.projects) {
			for (const warning of project.warnings) {
				logLine(this.outputChannel, `  [WARN] [${workspace.name}/${project.name}] ${warning}`);
			}
		}
	}

	dispose(): void {
		this._onDidCloseWorkspace.dispose();
		this._onDidChange.dispose();
	}
}
