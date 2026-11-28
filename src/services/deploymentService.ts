import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	BuildDiagnostic,
	isIgnorableJvmWarning,
	OjmakeOutputParser,
} from '../core/build/ojmakeOutputParser';
import {
	buildOjdeployCommand,
	OjdeployCommandSpec,
	OjdeployMode,
	parseWrittenArchivePath,
	resolveExpectedArchivePath,
	resolveOjdeployExecutable,
} from '../core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import {
	ActiveOracleCliOperation,
	killProcessTree,
	OracleCliLock,
	validateJava8Home,
} from './oracleCliSupport';

export interface DeployProfileSelection {
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile?: JDeveloperDeploymentProfile;
	mode?: OjdeployMode;
	suppressSuccessNotification?: boolean;
}

interface ResolvedDeployTarget {
	workspace: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile: JDeveloperDeploymentProfile;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	const kb = bytes / 1024;
	if (kb < 1024) {
		return `${kb.toFixed(1)} KB`;
	}
	const mb = kb / 1024;
	return `${mb.toFixed(2)} MB`;
}

export class DeploymentService implements vscode.Disposable {
	private readonly diagnosticCollection =
		vscode.languages.createDiagnosticCollection('jdeveloper-ojdeploy');
	private activeProcess: ChildProcess | undefined;
	private activeDeployLabel: string | undefined;

	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly operationLock: OracleCliLock
	) {}

	isDeployRunning(): boolean {
		return this.activeProcess !== undefined;
	}

	cancelActiveDeploy(): boolean {
		if (!this.activeProcess) {
			return false;
		}
		logLine(
			this.outputChannel,
			`Cancelling active deployment: ${this.activeDeployLabel ?? 'ojdeploy'}...`
		);
		killProcessTree(this.activeProcess);
		return true;
	}

	async deployProfile(selection?: DeployProfileSelection): Promise<boolean> {
		const activeOp = this.operationLock.getActive();
		if (activeOp) {
			const buttons = activeOp.cancel
				? ['Cancel Current Operation', 'Show Output']
				: ['Show Output'];
			const choice = await vscode.window.showWarningMessage(
				`A JDeveloper operation is already running (${activeOp.label}).`,
				...buttons
			);
			if (choice === 'Cancel Current Operation') {
				this.operationLock.cancelActive();
			} else if (choice === 'Show Output') {
				this.outputChannel.show(true);
			}
			return false;
		}

		const target = await this.resolveTarget(selection);
		if (!target) {
			return false;
		}

		const config = vscode.workspace.getConfiguration('jdeveloper');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const javaHome = config.get<string>('javaHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');

		const exeCheck = resolveOjdeployExecutable(jdeveloperHome, weblogicHome);
		if (!exeCheck.valid || !exeCheck.executablePath) {
			logLine(this.outputChannel, `[WARN] Deploy aborted: ${exeCheck.error}`);
			const action = await vscode.window.showWarningMessage(
				exeCheck.error ?? 'Invalid JDeveloper Home configuration.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return false;
		}

		const javaCheck = validateJava8Home(javaHome);
		if (!javaCheck.valid || !javaCheck.path) {
			logLine(this.outputChannel, `[WARN] Deploy aborted: ${javaCheck.error}`);
			const action = await vscode.window.showWarningMessage(
				javaCheck.error ?? 'Invalid JDK 8 configuration.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return false;
		}

		let spec: OjdeployCommandSpec;
		try {
			spec = buildOjdeployCommand({
				executablePath: exeCheck.executablePath,
				workspace: target.workspace,
				project: target.project,
				profile: target.profile,
				mode: selection?.mode ?? 'deploy',
				javaHome: javaCheck.path,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(this.outputChannel, `[ERROR] Could not build ojdeploy command: ${message}`);
			vscode.window.showErrorMessage(message);
			return false;
		}

		const lockEntry: ActiveOracleCliOperation = {
			kind: 'deploy',
			label: spec.label,
			cancel: () => {
				this.cancelActiveDeploy();
			},
		};
		if (!this.operationLock.tryAcquire(lockEntry)) {
			const busy = this.operationLock.getActive();
			vscode.window.showWarningMessage(
				`A JDeveloper operation is already running (${busy?.label ?? 'Oracle CLI'}).`
			);
			return false;
		}

		this.diagnosticCollection.clear();
		this.outputChannel.show(true);
		logLine(this.outputChannel, `Starting ${spec.label}`);
		logLine(this.outputChannel, `Executable: ${spec.executablePath}`);
		logLine(this.outputChannel, `Arguments: ${spec.args.join(' ')}`);
		if (spec.expectedArchivePath) {
			logLine(this.outputChannel, `Expected Output: ${spec.expectedArchivePath}`);
		}

		const startTime = Date.now();
		let wasCancelled = false;

		let outcome: {
			exitCode: number | null;
			diagnostics: BuildDiagnostic[];
			errorCount: number;
			warningCount: number;
			writtenArchivePaths: string[];
			spawnError?: string;
		};

		try {
			outcome = await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: `${spec.label}...`,
					cancellable: true,
				},
				(_progress, token) =>
					this.spawnOjdeploy(
						spec,
						() => {
							wasCancelled = true;
						},
						token
					)
			);
		} finally {
			this.operationLock.release(lockEntry);
		}

		const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
		this.publishDiagnostics(outcome.diagnostics);

		if (wasCancelled) {
			logLine(this.outputChannel, `${spec.label} cancelled after ${elapsedSec}s.`);
			vscode.window.showInformationMessage(`${spec.label} cancelled.`);
			return false;
		}

		if (outcome.spawnError) {
			logLine(this.outputChannel, `[ERROR] Failed to launch ojdeploy: ${outcome.spawnError}`);
			const action = await vscode.window.showErrorMessage(
				`Failed to run ${path.basename(spec.executablePath)}: ${outcome.spawnError}`,
				'Show Output'
			);
			if (action === 'Show Output') {
				this.outputChannel.show(true);
			}
			return false;
		}

		logLine(
			this.outputChannel,
			`${spec.label} finished in ${elapsedSec}s (exit code: ${outcome.exitCode ?? 'null'}, compile errors: ${outcome.errorCount}, warnings: ${outcome.warningCount}).`
		);

		if (outcome.exitCode === 0) {
			const artifactPath = this.resolveFinalArtifactPath(
				spec.expectedArchivePath,
				outcome.writtenArchivePaths
			);
			const existsOnDisk = artifactPath !== undefined && fs.existsSync(artifactPath);

			let sizeSuffix = '';
			if (existsOnDisk && artifactPath) {
				try {
					const stat = fs.statSync(artifactPath);
					if (stat.isFile()) {
						sizeSuffix = ` (${formatFileSize(stat.size)})`;
					}
				} catch {
					// Ignore stat failures
				}
				logLine(this.outputChannel, `Archive ready: ${artifactPath}${sizeSuffix}`);
			}

			const artifactDisplay = artifactPath ? path.basename(artifactPath) : target.profile.name;
			const msg = `${spec.label} succeeded in ${elapsedSec}s — ${artifactDisplay}${sizeSuffix}.`;

			if (!selection?.suppressSuccessNotification) {
				if (existsOnDisk && artifactPath) {
					void vscode.window
						.showInformationMessage(msg, 'Reveal in File Explorer', 'Show Output')
						.then((action) => {
							if (action === 'Reveal in File Explorer') {
								void vscode.commands.executeCommand(
									'revealFileInOS',
									vscode.Uri.file(artifactPath)
								);
							} else if (action === 'Show Output') {
								this.outputChannel.show(true);
							}
						});
				} else {
					void vscode.window
						.showInformationMessage(msg, 'Show Output')
						.then((action) => {
							if (action === 'Show Output') {
								this.outputChannel.show(true);
							}
						});
				}
			}
			return true;
		}

		if (outcome.exitCode === 10) {
			const action = await vscode.window.showErrorMessage(
				`${spec.label} exited with code 10 (Oracle CLI could not initialize JDK or JDeveloper user profile). Check jdeveloper.javaHome and jdeveloper.jdeveloperHome.`,
				'Open Settings',
				'Show Output'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			} else if (action === 'Show Output') {
				this.outputChannel.show(true);
			}
			return false;
		}

		const errMsg =
			outcome.errorCount > 0
				? `${spec.label} failed with exit code ${outcome.exitCode ?? 'unknown'} (${outcome.errorCount} error(s)).`
				: `${spec.label} failed with exit code ${outcome.exitCode ?? 'unknown'}.`;

		const action = await vscode.window.showErrorMessage(errMsg, 'Show Output');
		if (action === 'Show Output') {
			this.outputChannel.show(true);
		}
		return false;
	}

	async revealArchive(selection?: DeployProfileSelection): Promise<void> {
		const target = await this.resolveTarget(selection);
		if (!target) {
			return;
		}

		const archivePath = resolveExpectedArchivePath(
			target.workspace,
			target.profile,
			target.project
		);
		if (!archivePath) {
			vscode.window.showWarningMessage(
				`Deployment profile "${target.profile.name}" does not declare an archive output path.`
			);
			return;
		}

		if (!fs.existsSync(archivePath)) {
			const choice = await vscode.window.showWarningMessage(
				`Archive file not found yet: ${archivePath}`,
				'Deploy / Package'
			);
			if (choice === 'Deploy / Package') {
				await this.deployProfile({
					workspace: target.workspace,
					project: target.project,
					profile: target.profile,
					mode: 'deploy',
				});
			}
			return;
		}

		await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(archivePath));
	}

	private resolveFinalArtifactPath(
		expectedArchivePath: string | undefined,
		writtenArchivePaths: readonly string[]
	): string | undefined {
		if (expectedArchivePath && fs.existsSync(expectedArchivePath)) {
			return expectedArchivePath;
		}
		for (let i = writtenArchivePaths.length - 1; i >= 0; i--) {
			if (fs.existsSync(writtenArchivePaths[i])) {
				return writtenArchivePaths[i];
			}
		}
		return expectedArchivePath ?? writtenArchivePaths[writtenArchivePaths.length - 1];
	}

	private spawnOjdeploy(
		spec: OjdeployCommandSpec,
		onCancel: () => void,
		token: vscode.CancellationToken
	): Promise<{
		exitCode: number | null;
		diagnostics: BuildDiagnostic[];
		errorCount: number;
		warningCount: number;
		writtenArchivePaths: string[];
		spawnError?: string;
	}> {
		return new Promise((resolve) => {
			const parser = new OjmakeOutputParser();
			const writtenArchivePaths: string[] = [];
			let stdoutBuffer = '';
			let stderrBuffer = '';
			let settled = false;

			const flushLines = (chunkText: string, buffer: string, isStderr: boolean): string => {
				const combined = buffer + chunkText;
				const lines = combined.split(/\r?\n/);
				const remainder = lines.pop() ?? '';
				for (const line of lines) {
					this.handleOutputLine(line, isStderr, parser, writtenArchivePaths);
				}
				return remainder;
			};

			let child: ChildProcess;
			try {
				child = spawn(spec.executablePath, spec.args, {
					cwd: spec.cwd,
					env: spec.env,
					shell: false,
					windowsHide: true,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				resolve({
					exitCode: null,
					diagnostics: [],
					errorCount: 0,
					warningCount: 0,
					writtenArchivePaths: [],
					spawnError: message,
				});
				return;
			}

			this.activeProcess = child;
			this.activeDeployLabel = spec.label;

			const cancelDisposable = token.onCancellationRequested(() => {
				onCancel();
				this.cancelActiveDeploy();
			});

			child.stdout?.on('data', (chunk: Buffer) => {
				stdoutBuffer = flushLines(chunk.toString('utf8'), stdoutBuffer, false);
			});

			child.stderr?.on('data', (chunk: Buffer) => {
				stderrBuffer = flushLines(chunk.toString('utf8'), stderrBuffer, true);
			});

			child.on('error', (err) => {
				if (settled) {
					return;
				}
				settled = true;
				cancelDisposable.dispose();
				this.activeProcess = undefined;
				this.activeDeployLabel = undefined;
				resolve({
					exitCode: null,
					diagnostics: [],
					errorCount: 0,
					warningCount: 0,
					writtenArchivePaths,
					spawnError: err.message,
				});
			});

			child.on('close', (code) => {
				if (settled) {
					return;
				}
				settled = true;
				cancelDisposable.dispose();
				this.activeProcess = undefined;
				this.activeDeployLabel = undefined;

				if (stdoutBuffer.trim().length > 0) {
					this.handleOutputLine(stdoutBuffer, false, parser, writtenArchivePaths);
				}
				if (stderrBuffer.trim().length > 0) {
					this.handleOutputLine(stderrBuffer, true, parser, writtenArchivePaths);
				}

				const summary = parser.getSummary();
				resolve({
					exitCode: code,
					diagnostics: summary.diagnostics,
					errorCount: summary.errorCount,
					warningCount: summary.warningCount,
					writtenArchivePaths,
				});
			});
		});
	}

	private handleOutputLine(
		line: string,
		isStderr: boolean,
		parser: OjmakeOutputParser,
		writtenArchivePaths: string[]
	): void {
		const trimmed = line.trimEnd();
		if (trimmed.length === 0) {
			return;
		}
		if (isStderr && isIgnorableJvmWarning(trimmed)) {
			this.outputChannel.appendLine(`[jvm-warning] ${trimmed}`);
			return;
		}
		this.outputChannel.appendLine(trimmed);
		parser.feedLine(trimmed);

		const writtenPath = parseWrittenArchivePath(trimmed);
		if (writtenPath && !writtenArchivePaths.includes(writtenPath)) {
			writtenArchivePaths.push(writtenPath);
		}
	}

	private publishDiagnostics(diagnostics: readonly BuildDiagnostic[]): void {
		const byUri = new Map<string, { uri: vscode.Uri; list: vscode.Diagnostic[] }>();

		for (const item of diagnostics) {
			if (!item.filePath) {
				continue;
			}
			const uri = vscode.Uri.file(item.filePath);
			const key = uri.toString();
			let bucket = byUri.get(key);
			if (!bucket) {
				bucket = { uri, list: [] };
				byUri.set(key, bucket);
			}

			const lineIdx = Math.max(0, item.line - 1);
			const colIdx = Math.max(0, item.column - 1);
			const range = new vscode.Range(lineIdx, colIdx, lineIdx, colIdx + 1);
			const severity =
				item.severity === 'warning'
					? vscode.DiagnosticSeverity.Warning
					: vscode.DiagnosticSeverity.Error;

			const vsDiag = new vscode.Diagnostic(range, item.message, severity);
			vsDiag.source = 'ojdeploy';
			bucket.list.push(vsDiag);
		}

		for (const bucket of byUri.values()) {
			this.diagnosticCollection.set(bucket.uri, bucket.list);
		}
	}

	private async resolveTarget(
		selection?: DeployProfileSelection
	): Promise<ResolvedDeployTarget | undefined> {
		if (selection?.workspace && selection?.profile) {
			const project =
				selection.project ??
				(selection.profile.scope === 'project'
					? selection.workspace.projects.find(
							(p) => p.name === selection.profile?.ownerProject
						)
					: undefined);
			return {
				workspace: selection.workspace,
				project,
				profile: selection.profile,
			};
		}

		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			const action = await vscode.window.showInformationMessage(
				'No JDeveloper application is currently loaded.',
				'Import Application'
			);
			if (action === 'Import Application') {
				await vscode.commands.executeCommand('jdeveloper.importApplication');
			}
			return undefined;
		}

		const candidates: Array<vscode.QuickPickItem & ResolvedDeployTarget> = [];
		for (const workspace of workspaces) {
			for (const profile of workspace.deploymentProfiles) {
				const typeTag = profile.profileType.toUpperCase();
				const fileName = profile.archivePath ? path.basename(profile.archivePath) : '';
				candidates.push({
					label: profile.name,
					description: fileName
						? `${typeTag} • ${fileName} (Application: ${workspace.name})`
						: `${typeTag} (Application: ${workspace.name})`,
					detail: profile.archivePath
						? resolveExpectedArchivePath(workspace, profile)
						: workspace.filePath,
					workspace,
					profile,
				});
			}

			for (const project of workspace.projects) {
				for (const profile of project.deploymentProfiles) {
					const typeTag = profile.profileType.toUpperCase();
					const fileName = profile.archivePath ? path.basename(profile.archivePath) : '';
					candidates.push({
						label: profile.name,
						description: fileName
							? `${typeTag} • ${fileName} (Project: ${project.name})`
							: `${typeTag} (Project: ${project.name})`,
						detail: profile.archivePath
							? resolveExpectedArchivePath(workspace, profile, project)
							: project.filePath,
						workspace,
						project,
						profile,
					});
				}
			}
		}

		if (candidates.length === 0) {
			vscode.window.showInformationMessage(
				'No deployment profiles were found in the loaded JDeveloper application(s).'
			);
			return undefined;
		}

		const picked = await vscode.window.showQuickPick(candidates, {
			placeHolder: 'Select a JDeveloper deployment profile to package',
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
		this.cancelActiveDeploy();
		this.diagnosticCollection.dispose();
	}
}
