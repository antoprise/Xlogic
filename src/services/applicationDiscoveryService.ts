import * as path from 'path';
import * as vscode from 'vscode';
import { JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import { parseJwsFile } from '../core/parsers/jwsParser';

const DISCOVERY_EXCLUDE_GLOB = '**/{node_modules,.git,classes,deploy}/**';

function normalizePathKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

export class ApplicationDiscoveryService implements vscode.Disposable {
	private readonly importedPaths = new Map<string, string>();
	private workspaces: JDeveloperWorkspace[] = [];
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	constructor(private readonly outputChannel: vscode.OutputChannel) {}

	getWorkspaces(): readonly JDeveloperWorkspace[] {
		return this.workspaces;
	}

	async discoverAndRefresh(): Promise<void> {
		const candidatePaths = new Map<string, string>();

		const foundUris = await vscode.workspace.findFiles('**/*.jws', DISCOVERY_EXCLUDE_GLOB);
		for (const uri of foundUris) {
			const resolved = path.resolve(uri.fsPath);
			candidatePaths.set(normalizePathKey(resolved), resolved);
		}

		for (const [key, importedPath] of this.importedPaths.entries()) {
			if (!candidatePaths.has(key)) {
				candidatePaths.set(key, importedPath);
			}
		}

		const loaded: JDeveloperWorkspace[] = [];
		for (const jwsPath of candidatePaths.values()) {
			const workspace = await this.tryParseWorkspace(jwsPath);
			if (workspace) {
				loaded.push(workspace);
			}
		}

		loaded.sort((a, b) => a.name.localeCompare(b.name));
		this.workspaces = loaded;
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

		this.importedPaths.set(key, resolved);
		const remaining = this.workspaces.filter((ws) => normalizePathKey(ws.filePath) !== key);
		remaining.push(workspace);
		remaining.sort((a, b) => a.name.localeCompare(b.name));
		this.workspaces = remaining;
		void vscode.commands.executeCommand(
			'setContext',
			'jdeveloper.hasWorkspace',
			remaining.length > 0
		);

		this.logWorkspaceSummary('Imported', workspace);
		this._onDidChange.fire();
		return workspace;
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
		this._onDidChange.dispose();
	}
}
