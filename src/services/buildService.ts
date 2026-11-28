import { ChildProcess, spawn } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	buildOjmakeCommand,
	executeSafeClean,
	OjmakeAction,
	OjmakeCommandSpec,
	planSafeCleanTargets,
	resolveOjmakeExecutable,
} from '../core/build/ojmakeCommandBuilder';
import {
	BuildDiagnostic,
	isIgnorableJvmWarning,
	OjmakeOutputParser,
} from '../core/build/ojmakeOutputParser';
import { JDeveloperProject, JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import {
	ActiveOracleCliOperation,
	killProcessTree,
	OracleCliLock,
	validateJava8Home,
} from './oracleCliSupport';

export interface BuildTargetSelection {
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	requireProject?: boolean;
	action: OjmakeAction;
}

export interface CleanTargetSelection {
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	requireProject?: boolean;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

export class BuildService implements vscode.Disposable {
	private readonly diagnosticCollection =
		vscode.languages.createDiagnosticCollection('jdeveloper-ojmake');
	private activeProcess: ChildProcess | undefined;
	private activeBuildLabel: string | undefined;

	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly operationLock: OracleCliLock = new OracleCliLock()
	) {}

	isBuildRunning(): boolean {
		return this.activeProcess !== undefined;
	}

	cancelActiveBuild(): boolean {
		if (!this.activeProcess) {
			return false;
		}
		logLine(
			this.outputChannel,
			`Cancelling active build: ${this.activeBuildLabel ?? 'ojmake'}...`
		);
		killProcessTree(this.activeProcess);
		return true;
	}

	async runBuild(selection: BuildTargetSelection): Promise<boolean> {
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

		const resolvedTarget = await this.resolveTarget(
			selection.workspace,
			selection.project,
			selection.requireProject === true
		);
		if (!resolvedTarget) {
			return false;
		}

		const config = vscode.workspace.getConfiguration('jdeveloper');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const javaHome = config.get<string>('javaHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');

		const exeCheck = resolveOjmakeExecutable(jdeveloperHome, weblogicHome);
		if (!exeCheck.valid || !exeCheck.executablePath) {
			logLine(this.outputChannel, `[WARN] Build aborted: ${exeCheck.error}`);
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
			logLine(this.outputChannel, `[WARN] Build aborted: ${javaCheck.error}`);
			const action = await vscode.window.showWarningMessage(
				javaCheck.error ?? 'Invalid JDK 8 configuration.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return false;
		}

		const spec = buildOjmakeCommand({
			executablePath: exeCheck.executablePath,
			workspace: resolvedTarget.workspace,
			project: resolvedTarget.project,
			action: selection.action,
			javaHome: javaCheck.path,
		});

		const lockEntry: ActiveOracleCliOperation = {
			kind: 'build',
			label: spec.label,
			cancel: () => {
				this.cancelActiveBuild();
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

		const startTime = Date.now();
		let wasCancelled = false;

		let outcome: {
			exitCode: number | null;
			diagnostics: BuildDiagnostic[];
			errorCount: number;
			warningCount: number;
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
					this.spawnOjmake(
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
			logLine(this.outputChannel, `[ERROR] Failed to launch ojmake: ${outcome.spawnError}`);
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
			`${spec.label} finished in ${elapsedSec}s (exit code: ${outcome.exitCode ?? 'null'}, errors: ${outcome.errorCount}, warnings: ${outcome.warningCount}).`
		);

		if (outcome.exitCode === 0) {
			const msg =
				outcome.warningCount > 0
					? `${spec.label} succeeded (${outcome.warningCount} warning(s)) in ${elapsedSec}s.`
					: `${spec.label} succeeded in ${elapsedSec}s.`;
			vscode.window.showInformationMessage(msg);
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

	async runClean(selection: CleanTargetSelection): Promise<void> {
		const activeOp = this.operationLock.getActive();
		if (activeOp) {
			vscode.window.showWarningMessage(
				`Cannot clean while "${activeOp.label}" is running.`
			);
			return;
		}

		const resolvedTarget = await this.resolveTarget(
			selection.workspace,
			selection.project,
			selection.requireProject === true
		);
		if (!resolvedTarget) {
			return;
		}

		const targetLabel = resolvedTarget.project
			? `${resolvedTarget.project.name} (${resolvedTarget.workspace.name})`
			: resolvedTarget.workspace.name;

		const lockEntry: ActiveOracleCliOperation = {
			kind: 'clean',
			label: `Clean ${targetLabel}`,
		};
		if (!this.operationLock.tryAcquire(lockEntry)) {
			const busy = this.operationLock.getActive();
			vscode.window.showWarningMessage(
				`Cannot clean while "${busy?.label ?? 'Oracle CLI'}" is running.`
			);
			return;
		}

		try {
			const plan = planSafeCleanTargets(resolvedTarget.workspace, resolvedTarget.project);
			this.diagnosticCollection.clear();

			logLine(this.outputChannel, `Safe Clean started for ${targetLabel}`);
			for (const rejected of plan.rejectedTargets) {
				logLine(
					this.outputChannel,
					`  [SKIPPED-GUARD] ${rejected.projectName}: "${rejected.rawPath}" — ${rejected.reason}`
				);
			}

			const result = await executeSafeClean(plan);
			for (const cleaned of result.cleanedDirs) {
				logLine(this.outputChannel, `  [CLEANED] ${cleaned}`);
			}
			for (const missing of result.skippedMissing) {
				logLine(this.outputChannel, `  [ABSENT] ${missing}`);
			}

			const summary =
				result.cleanedDirs.length > 0
					? `Cleaned ${result.cleanedDirs.length} output directory(ies) for ${targetLabel}.`
					: `Output directories for ${targetLabel} are already clean.`;
			logLine(this.outputChannel, summary);
			vscode.window.showInformationMessage(summary);
		} finally {
			this.operationLock.release(lockEntry);
		}
	}

	private spawnOjmake(
		spec: OjmakeCommandSpec,
		onCancel: () => void,
		token: vscode.CancellationToken
	): Promise<{
		exitCode: number | null;
		diagnostics: BuildDiagnostic[];
		errorCount: number;
		warningCount: number;
		spawnError?: string;
	}> {
		return new Promise((resolve) => {
			const parser = new OjmakeOutputParser();
			let stdoutBuffer = '';
			let stderrBuffer = '';
			let settled = false;

			const flushLines = (chunkText: string, buffer: string, isStderr: boolean): string => {
				const combined = buffer + chunkText;
				const lines = combined.split(/\r?\n/);
				const remainder = lines.pop() ?? '';
				for (const line of lines) {
					this.handleOutputLine(line, isStderr, parser);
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
					spawnError: message,
				});
				return;
			}

			this.activeProcess = child;
			this.activeBuildLabel = spec.label;

			const cancelDisposable = token.onCancellationRequested(() => {
				onCancel();
				this.cancelActiveBuild();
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
				this.activeBuildLabel = undefined;
				resolve({
					exitCode: null,
					diagnostics: [],
					errorCount: 0,
					warningCount: 0,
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
				this.activeBuildLabel = undefined;

				if (stdoutBuffer.trim().length > 0) {
					this.handleOutputLine(stdoutBuffer, false, parser);
				}
				if (stderrBuffer.trim().length > 0) {
					this.handleOutputLine(stderrBuffer, true, parser);
				}

				const summary = parser.getSummary();
				resolve({
					exitCode: code,
					diagnostics: summary.diagnostics,
					errorCount: summary.errorCount,
					warningCount: summary.warningCount,
				});
			});
		});
	}

	private handleOutputLine(
		line: string,
		isStderr: boolean,
		parser: OjmakeOutputParser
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
			vsDiag.source = 'ojmake';
			bucket.list.push(vsDiag);
		}

		for (const bucket of byUri.values()) {
			this.diagnosticCollection.set(bucket.uri, bucket.list);
		}
	}

	private async resolveTarget(
		workspace?: JDeveloperWorkspace,
		project?: JDeveloperProject,
		requireProject = false
	): Promise<{ workspace: JDeveloperWorkspace; project?: JDeveloperProject } | undefined> {
		let selectedWorkspace = workspace;
		if (!selectedWorkspace && project) {
			selectedWorkspace = this.discoveryService
				.getWorkspaces()
				.find((ws) => ws.projects.some((p) => p.filePath === project.filePath));
		}
		if (!selectedWorkspace) {
			selectedWorkspace = await this.pickWorkspace();
		}
		if (!selectedWorkspace) {
			return undefined;
		}

		let selectedProject = project;
		if (requireProject && !selectedProject) {
			selectedProject = await this.pickProject(selectedWorkspace);
			if (!selectedProject) {
				return undefined;
			}
		}

		return { workspace: selectedWorkspace, project: selectedProject };
	}

	private async pickWorkspace(): Promise<JDeveloperWorkspace | undefined> {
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

		if (workspaces.length === 1) {
			return workspaces[0];
		}

		const picked = await vscode.window.showQuickPick(
			workspaces.map((ws) => ({
				label: ws.name,
				description: `${ws.projects.length} project(s)`,
				detail: ws.filePath,
				workspace: ws,
			})),
			{ placeHolder: 'Select a JDeveloper application' }
		);
		return picked?.workspace;
	}

	private async pickProject(
		workspace: JDeveloperWorkspace
	): Promise<JDeveloperProject | undefined> {
		if (workspace.projects.length === 0) {
			vscode.window.showWarningMessage(
				`Application "${workspace.name}" has no projects.`
			);
			return undefined;
		}

		if (workspace.projects.length === 1) {
			return workspace.projects[0];
		}

		const picked = await vscode.window.showQuickPick(
			workspace.projects.map((proj) => ({
				label: proj.name,
				description: proj.technologyScope.slice(0, 3).join(', '),
				detail: proj.filePath,
				project: proj,
			})),
			{ placeHolder: `Select a project in "${workspace.name}"` }
		);
		return picked?.project;
	}

	dispose(): void {
		this.cancelActiveBuild();
		this.diagnosticCollection.dispose();
	}
}
