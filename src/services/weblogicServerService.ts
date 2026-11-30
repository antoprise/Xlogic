import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { isIgnorableJvmWarning } from '../core/build/ojmakeOutputParser';
import { resolveExpectedArchivePath } from '../core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import {
	buildStartWebLogicCommand,
	buildStopWebLogicCommand,
	buildWebLogicDeployerCommand,
	extractPreviouslyDeployedVersion,
	extractWebLogicErrorSummary,
	isAlreadyDeployedError,
	isWebLogicAuthError,
	maskSensitiveArgs,
	maskSensitiveLogLine,
	parseListAppsOutput,
	parseVersionedAppReference,
	resolveWebLogicJar,
	VersionedAppReference,
} from '../core/weblogic/weblogicCommandBuilder';
import {
	buildWebLogicSecretKey,
	discoverLocalWebLogicDomains,
	normalizeDomainId,
	WebLogicDomainProfile,
} from '../core/weblogic/weblogicDomainInspector';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import { DeploymentService } from './deploymentService';
import { killProcessTree, validateJava8Home } from './oracleCliSupport';

export type WebLogicServerState =
	| 'stopped'
	| 'starting'
	| 'running'
	| 'runningExternal'
	| 'stopping'
	| 'portInUse';

export interface WebLogicServerStatusInfo {
	state: WebLogicServerState;
	debugMode?: boolean;
	debugPort?: number;
	portOwnerLabel?: string;
}

export interface PackageAndDeploySelection {
	domain?: WebLogicDomainProfile;
	workspace?: JDeveloperWorkspace;
	project?: JDeveloperProject;
	profile?: JDeveloperDeploymentProfile;
	noCompile?: boolean;
	suppressSuccessNotification?: boolean;
}

interface ManagedServerEntry {
	child: ChildProcess;
	domain: WebLogicDomainProfile;
	state: 'starting' | 'running' | 'stopping';
	debugMode: boolean;
	debugPort?: number;
}

const PORT_POLL_INTERVAL_MS = 8000;
const PORT_PROBE_TIMEOUT_MS = 600;

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${maskSensitiveLogLine(message)}`);
}

function probeTcpPort(host: string, port: number, timeoutMs = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = new net.Socket();
		let settled = false;

		const finish = (open: boolean): void => {
			if (settled) {
				return;
			}
			settled = true;
			socket.destroy();
			resolve(open);
		};

		socket.setTimeout(timeoutMs);
		socket.once('connect', () => finish(true));
		socket.once('timeout', () => finish(false));
		socket.once('error', () => finish(false));
		try {
			socket.connect(port, host);
		} catch {
			finish(false);
		}
	});
}

export class WebLogicServerService implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	private readonly serverOutputChannel = vscode.window.createOutputChannel('WebLogic Server');
	private domains: WebLogicDomainProfile[] = [];
	private readonly managedServers = new Map<string, ManagedServerEntry>();
	private readonly portOpenCache = new Map<string, boolean>();
	private readonly liveAppsByDomain = new Map<string, string[]>();
	private pollTimer: NodeJS.Timeout | undefined;
	private isPolling = false;

	constructor(
		private readonly jdevOutputChannel: vscode.OutputChannel,
		private readonly secrets: vscode.SecretStorage,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly deploymentService: DeploymentService
	) {
		this.refreshDomains(false);
		this.startStatusPolling();
	}

	getDomains(): readonly WebLogicDomainProfile[] {
		return this.domains;
	}

	getConfiguredDomainId(): string | undefined {
		const configured = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<string>('weblogicDomainHome', '')
			.trim();
		if (configured.length === 0) {
			return undefined;
		}
		return normalizeDomainId(configured);
	}

	isActiveDomain(domain: WebLogicDomainProfile): boolean {
		const configuredId = this.getConfiguredDomainId();
		if (configuredId) {
			return domain.id === configuredId;
		}
		return this.domains.length > 0 && this.domains[0].id === domain.id;
	}

	getLiveDeployedApps(domainId: string): readonly string[] | undefined {
		return this.liveAppsByDomain.get(domainId);
	}

	async isTcpPortOpen(host: string, port: number): Promise<boolean> {
		return probeTcpPort(host, port);
	}

	async resolveDomainForAction(
		explicitDomain?: WebLogicDomainProfile,
		promptIfAmbiguous = true
	): Promise<WebLogicDomainProfile | undefined> {
		return this.resolveDomain(explicitDomain, promptIfAmbiguous);
	}

	async waitForTcpPort(
		host: string,
		port: number,
		timeoutMs: number,
		token?: vscode.CancellationToken
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (token?.isCancellationRequested) {
				return false;
			}
			if (await probeTcpPort(host, port)) {
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
		return false;
	}

	async waitForServerRunning(
		domain: WebLogicDomainProfile,
		timeoutMs: number,
		token?: vscode.CancellationToken
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (token?.isCancellationRequested) {
				return false;
			}
			const status = this.getServerStatus(domain);
			if (status.state === 'running' || status.state === 'runningExternal') {
				return true;
			}
			// If we launched it and the process already exited (back to stopped), stop waiting immediately
			if (status.state === 'stopped' && !this.managedServers.has(domain.id)) {
				const open = await probeTcpPort(domain.connectHost, domain.listenPort);
				if (open) {
					this.portOpenCache.set(`${domain.connectHost}:${domain.listenPort}`, true);
					this._onDidChange.fire();
					return true;
				}
				return false;
			}
			await new Promise((resolve) => setTimeout(resolve, 1500));
		}
		return false;
	}

	getEffectiveAdminUrl(domain: WebLogicDomainProfile): string {
		const override = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<string>('weblogicAdminUrl', '')
			.trim();
		if (override.length > 0 && this.isActiveDomain(domain)) {
			return override;
		}
		return domain.adminUrl;
	}

	getServerStatus(domain: WebLogicDomainProfile): WebLogicServerStatusInfo {
		const managed = this.managedServers.get(domain.id);
		if (managed) {
			return {
				state: managed.state,
				debugMode: managed.debugMode,
				debugPort: managed.debugPort,
			};
		}

		// Check if another managed domain currently owns the same listen port.
		for (const other of this.managedServers.values()) {
			if (other.domain.listenPort === domain.listenPort) {
				return {
					state: 'portInUse',
					portOwnerLabel: other.domain.displayName,
				};
			}
		}

		const portKey = `${domain.connectHost}:${domain.listenPort}`;
		const portOpen = this.portOpenCache.get(portKey) === true;
		if (portOpen) {
			// Only mark the primary/active domain for that port as Running (External);
			// other domains sharing the same port show Stopped (Port in use) to avoid confusion.
			const ownerForPort = this.getPrimaryDomainForPort(domain.listenPort);
			if (ownerForPort && ownerForPort.id === domain.id) {
				return { state: 'runningExternal' };
			}
			return {
				state: 'portInUse',
				portOwnerLabel: ownerForPort?.displayName,
			};
		}

		return { state: 'stopped' };
	}

	private getPrimaryDomainForPort(port: number): WebLogicDomainProfile | undefined {
		const configuredId = this.getConfiguredDomainId();
		if (configuredId) {
			const configured = this.domains.find(
				(d) => d.id === configuredId && d.listenPort === port
			);
			if (configured) {
				return configured;
			}
		}
		return this.domains.find((d) => d.listenPort === port);
	}

	refreshDomains(probePorts = true): void {
		const config = vscode.workspace.getConfiguration('jdeveloper');
		const configuredDomainHome = config.get<string>('weblogicDomainHome', '');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');

		this.domains = discoverLocalWebLogicDomains({
			configuredDomainHome,
			jdeveloperHome,
			weblogicHome,
		});

		this._onDidChange.fire();
		if (probePorts) {
			void this.probeAllDomainPorts();
		}
	}

	async probeAllDomainPorts(): Promise<void> {
		if (this.isPolling || this.domains.length === 0) {
			return;
		}
		this.isPolling = true;
		try {
			const uniqueEndpoints = new Map<string, { host: string; port: number }>();
			for (const domain of this.domains) {
				const key = `${domain.connectHost}:${domain.listenPort}`;
				if (!uniqueEndpoints.has(key)) {
					uniqueEndpoints.set(key, {
						host: domain.connectHost,
						port: domain.listenPort,
					});
				}
			}

			let changed = false;
			for (const [key, ep] of uniqueEndpoints) {
				const isOpen = await probeTcpPort(ep.host, ep.port);
				if (this.portOpenCache.get(key) !== isOpen) {
					this.portOpenCache.set(key, isOpen);
					changed = true;
				}
			}
			if (changed) {
				this._onDidChange.fire();
			}
		} finally {
			this.isPolling = false;
		}
	}

	private startStatusPolling(): void {
		void this.probeAllDomainPorts();
		this.pollTimer = setInterval(() => {
			void this.probeAllDomainPorts();
		}, PORT_POLL_INTERVAL_MS);
		if (typeof this.pollTimer.unref === 'function') {
			this.pollTimer.unref();
		}
	}

	async setActiveDomain(domain?: WebLogicDomainProfile): Promise<void> {
		const target = domain ?? (await this.pickDomain('Select WebLogic domain to set as Active'));
		if (!target) {
			return;
		}
		await vscode.workspace
			.getConfiguration('jdeveloper')
			.update('weblogicDomainHome', target.domainHome, this.resolveConfigTarget('weblogicDomainHome'));
		logLine(
			this.jdevOutputChannel,
			`Set active WebLogic domain: ${target.displayName} (${target.domainHome})`
		);
		this.refreshDomains(true);
		vscode.window.showInformationMessage(`Active WebLogic Domain set to "${target.displayName}".`);
	}

	async setCredentials(domain?: WebLogicDomainProfile): Promise<void> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return;
		}
		const creds = await this.getOrPromptCredentials(target, true);
		if (creds) {
			vscode.window.showInformationMessage(
				`Saved WebLogic credentials for "${target.displayName}" (${creds.username}) securely in SecretStorage.`
			);
		}
	}

	async clearCredentials(domain?: WebLogicDomainProfile): Promise<void> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return;
		}
		await this.secrets.delete(this.getSecretKey(target));
		logLine(
			this.jdevOutputChannel,
			`Cleared stored WebLogic password for "${target.displayName}".`
		);
		vscode.window.showInformationMessage(
			`Cleared stored WebLogic password for "${target.displayName}".`
		);
	}

	async startServer(
		domain?: WebLogicDomainProfile,
		options?: { debugMode?: boolean }
	): Promise<boolean> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return false;
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state === 'running' || status.state === 'starting') {
			vscode.window.showInformationMessage(
				`WebLogic Server "${target.adminServerName}" is already ${status.state}.`
			);
			this.serverOutputChannel.show(true);
			return false;
		}
		if (status.state === 'runningExternal' || status.state === 'portInUse') {
			const ownerMsg = status.portOwnerLabel
				? ` (in use by ${status.portOwnerLabel})`
				: '';
			vscode.window.showWarningMessage(
				`Port ${target.listenPort} on ${target.connectHost} is already in use${ownerMsg}. Stop the running server before starting "${target.displayName}".`
			);
			return false;
		}

		if (!fs.existsSync(target.startScriptPath)) {
			vscode.window.showErrorMessage(
				`Start script not found: ${target.startScriptPath}`
			);
			return false;
		}

		const config = vscode.workspace.getConfiguration('jdeveloper');
		const debugMode = options?.debugMode === true;
		const debugPort = config.get<number>('weblogicDebugPort', 8453);

		const spec = buildStartWebLogicCommand({
			domain: target,
			debugMode,
			debugPort,
		});

		this.serverOutputChannel.show(true);
		logLine(this.serverOutputChannel, `=== ${spec.label} ===`);
		logLine(this.serverOutputChannel, `Domain: ${target.domainHome}`);
		logLine(this.serverOutputChannel, `Admin URL: ${this.getEffectiveAdminUrl(target)}`);
		if (!target.hasBootProperties) {
			logLine(
				this.serverOutputChannel,
				`[WARN] boot.properties not found under servers\\${target.adminServerName}\\security. Startup may require interactive credentials.`
			);
		}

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
			logLine(this.serverOutputChannel, `[ERROR] Failed to start WebLogic: ${message}`);
			vscode.window.showErrorMessage(`Failed to start WebLogic Server: ${message}`);
			return false;
		}

		const entry: ManagedServerEntry = {
			child,
			domain: target,
			state: 'starting',
			debugMode,
			debugPort: debugMode ? debugPort : undefined,
		};
		this.managedServers.set(target.id, entry);
		this._onDidChange.fire();

		let stdoutBuffer = '';
		let stderrBuffer = '';

		const processLine = (rawLine: string): void => {
			const masked = maskSensitiveLogLine(rawLine.trimEnd());
			if (masked.length === 0) {
				return;
			}
			this.serverOutputChannel.appendLine(masked);

			if (
				entry.state !== 'running' &&
				/<Server state changed to RUNNING\.>/i.test(masked)
			) {
				entry.state = 'running';
				this.portOpenCache.set(`${target.connectHost}:${target.listenPort}`, true);
				this._onDidChange.fire();

				const debugTag = debugMode ? ` (Debug port ${debugPort})` : '';
				void vscode.window
					.showInformationMessage(
						`WebLogic Server "${target.adminServerName}" is RUNNING${debugTag}.`,
						'Open Admin Console'
					)
					.then((clicked) => {
						if (clicked === 'Open Admin Console') {
							void this.openAdminConsole(target);
						}
					});
			} else if (
				/<Server state changed to (?:SHUTTING_DOWN|FORCE_SHUTTING_DOWN)\.>/i.test(masked)
			) {
				entry.state = 'stopping';
				this._onDidChange.fire();
			}
		};

		const flush = (chunk: string, buffer: string): string => {
			const combined = buffer + chunk;
			const lines = combined.split(/\r?\n/);
			const remainder = lines.pop() ?? '';
			for (const line of lines) {
				processLine(line);
			}
			return remainder;
		};

		child.stdout?.on('data', (chunk: Buffer) => {
			stdoutBuffer = flush(chunk.toString('utf8'), stdoutBuffer);
		});
		child.stderr?.on('data', (chunk: Buffer) => {
			stderrBuffer = flush(chunk.toString('utf8'), stderrBuffer);
		});

		child.on('error', (err) => {
			logLine(this.serverOutputChannel, `[ERROR] WebLogic process error: ${err.message}`);
			this.managedServers.delete(target.id);
			this.liveAppsByDomain.delete(target.id);
			this._onDidChange.fire();
			void this.probeAllDomainPorts();
		});

		child.on('close', (code) => {
			if (stdoutBuffer.trim().length > 0) {
				processLine(stdoutBuffer);
			}
			if (stderrBuffer.trim().length > 0) {
				processLine(stderrBuffer);
			}
			logLine(
				this.serverOutputChannel,
				`WebLogic Server "${target.adminServerName}" exited (code: ${code ?? 'null'}).`
			);
			this.managedServers.delete(target.id);
			this.liveAppsByDomain.delete(target.id);
			this.portOpenCache.set(`${target.connectHost}:${target.listenPort}`, false);
			this._onDidChange.fire();
			void this.probeAllDomainPorts();
		});

		return true;
	}

	async stopServer(domain?: WebLogicDomainProfile): Promise<boolean> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return false;
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state === 'stopped' || status.state === 'portInUse') {
			vscode.window.showInformationMessage(
				`WebLogic Server "${target.displayName}" is not running.`
			);
			return false;
		}

		if (!fs.existsSync(target.stopScriptPath)) {
			vscode.window.showErrorMessage(`Stop script not found: ${target.stopScriptPath}`);
			return false;
		}

		const creds = await this.getOrPromptCredentials(target, false);
		if (!creds) {
			return false;
		}

		const managed = this.managedServers.get(target.id);
		if (managed) {
			managed.state = 'stopping';
			this._onDidChange.fire();
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const spec = buildStopWebLogicCommand({
			domain: target,
			adminUrl,
			username: creds.username,
			password: creds.password,
		});

		this.serverOutputChannel.show(true);
		logLine(this.serverOutputChannel, `=== ${spec.label} ===`);
		logLine(this.serverOutputChannel, `Admin URL: ${spec.env.ADMIN_URL}`);
		logLine(this.serverOutputChannel, `Username: ${creds.username}`);

		let combinedOutput = '';
		const exitCode = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Stopping WebLogic Server "${target.adminServerName}"...`,
				cancellable: true,
			},
			(_progress, token) =>
				new Promise<number | null>((resolve) => {
					let settled = false;
					let stdoutBuf = '';
					let stderrBuf = '';
					const child = spawn(spec.executablePath, spec.args, {
						cwd: spec.cwd,
						env: spec.env,
						shell: false,
						windowsHide: true,
					});

					const cancelDisposable = token.onCancellationRequested(() => {
						killProcessTree(child);
					});

					const appendLine = (rawLine: string): void => {
						const masked = maskSensitiveLogLine(rawLine.trimEnd());
						if (masked.length > 0) {
							combinedOutput += `${masked}\n`;
							this.serverOutputChannel.appendLine(`[stop] ${masked}`);
						}
					};

					const flush = (chunk: string, buf: string): string => {
						const combined = buf + chunk;
						const lines = combined.split(/\r?\n/);
						const rem = lines.pop() ?? '';
						for (const line of lines) {
							appendLine(line);
						}
						return rem;
					};

					child.stdout?.on('data', (chunk: Buffer) => {
						stdoutBuf = flush(chunk.toString('utf8'), stdoutBuf);
					});
					child.stderr?.on('data', (chunk: Buffer) => {
						stderrBuf = flush(chunk.toString('utf8'), stderrBuf);
					});
					child.on('error', (err) => {
						if (settled) {
							return;
						}
						settled = true;
						cancelDisposable.dispose();
						combinedOutput += `${err.message}\n`;
						logLine(this.serverOutputChannel, `[ERROR] stopWebLogic failed: ${err.message}`);
						resolve(null);
					});
					child.on('close', (code) => {
						if (settled) {
							return;
						}
						settled = true;
						cancelDisposable.dispose();
						if (stdoutBuf.trim().length > 0) {
							appendLine(stdoutBuf);
						}
						if (stderrBuf.trim().length > 0) {
							appendLine(stderrBuf);
						}
						resolve(code);
					});
				})
		);

		await this.probeAllDomainPorts();
		if (exitCode === 0) {
			this.liveAppsByDomain.delete(target.id);
			this._onDidChange.fire();
			vscode.window.showInformationMessage(
				`WebLogic Server "${target.adminServerName}" stopped cleanly.`
			);
			return true;
		}

		const hasManaged = this.managedServers.has(target.id);
		await this.notifyWebLogicFailure({
			operationLabel: `Graceful stop for "${target.adminServerName}"`,
			domain: target,
			username: creds.username,
			adminUrl,
			exitCode,
			combinedOutput,
			outputChannel: this.serverOutputChannel,
			extraActions: hasManaged ? ['Force Kill Server'] : [],
			onExtraAction: async (clicked) => {
				if (clicked === 'Force Kill Server') {
					await this.forceKillServer(target);
				}
			},
		});
		return false;
	}

	async forceKillServer(domain?: WebLogicDomainProfile): Promise<boolean> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return false;
		}

		const managed = this.managedServers.get(target.id);
		if (!managed) {
			vscode.window.showWarningMessage(
				`WebLogic Server "${target.displayName}" was not started by this VS Code session. Use graceful Stop instead.`
			);
			return false;
		}

		logLine(
			this.serverOutputChannel,
			`Force-killing WebLogic Server process tree (PID ${managed.child.pid ?? 'unknown'})...`
		);
		killProcessTree(managed.child);
		this.managedServers.delete(target.id);
		this.liveAppsByDomain.delete(target.id);
		this.portOpenCache.set(`${target.connectHost}:${target.listenPort}`, false);
		this._onDidChange.fire();
		setTimeout(() => {
			void this.probeAllDomainPorts();
		}, 1500);
		vscode.window.showInformationMessage(
			`Force-killed WebLogic Server "${target.adminServerName}".`
		);
		return true;
	}

	async openAdminConsole(domain?: WebLogicDomainProfile): Promise<void> {
		const target = await this.resolveDomain(domain, false);
		if (!target) {
			return;
		}
		await vscode.env.openExternal(vscode.Uri.parse(target.consoleUrl));
	}

	async listDeployedApps(domain?: WebLogicDomainProfile, silent = false): Promise<string[]> {
		const target = await this.resolveDomain(domain, !silent);
		if (!target) {
			return [];
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			if (!silent) {
				vscode.window.showWarningMessage(
					`WebLogic Server "${target.displayName}" is not running (port ${target.listenPort}).`
				);
			}
			return [];
		}

		const creds = silent
			? await this.getStoredCredentials(target)
			: await this.getOrPromptCredentials(target, false);
		if (!creds) {
			return [];
		}

		const prereqs = await this.resolveDeployerPrereqs(silent);
		if (!prereqs) {
			return [];
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const spec = buildWebLogicDeployerCommand({
			javaHome: prereqs.javaHome,
			weblogicJarPath: prereqs.weblogicJarPath,
			adminUrl,
			username: creds.username,
			password: creds.password,
			action: 'listapps',
		});

		if (!silent) {
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Listing deployed applications on ${target.adminServerName} (${adminUrl}) as "${creds.username}"...`
			);
		}

		const result = await this.runDeployerProcess(spec, !silent, silent);
		if (result.exitCode === 0) {
			const apps = parseListAppsOutput(result.stdout);
			this.liveAppsByDomain.set(target.id, apps);
			this._onDidChange.fire();
			if (!silent) {
				logLine(
					this.jdevOutputChannel,
					`Found ${apps.length} deployed application(s) on ${target.adminServerName}.`
				);
			}
			return apps;
		}

		if (!silent) {
			await this.notifyWebLogicFailure({
				operationLabel: 'Listing deployed applications',
				domain: target,
				username: creds.username,
				adminUrl,
				exitCode: result.exitCode,
				combinedOutput: result.combinedOutput,
				outputChannel: this.jdevOutputChannel,
			});
		} else if (isWebLogicAuthError(result.combinedOutput)) {
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Background -listapps failed authentication for "${creds.username}" on "${target.displayName}" (${adminUrl}).`
			);
		}
		return [];
	}

	async deployArchiveToWebLogic(options: {
		domain?: WebLogicDomainProfile;
		archivePath?: string;
		appName?: string;
		redeploy?: boolean;
		suppressSuccessNotification?: boolean;
	}): Promise<boolean> {
		const target = await this.resolveDomain(options.domain, true);
		if (!target) {
			logLine(this.jdevOutputChannel, '[WARN] [WebLogic] Deploy aborted: no target WebLogic domain selected.');
			return false;
		}

		let archivePath = options.archivePath;
		if (!archivePath) {
			const picked = await vscode.window.showOpenDialog({
				canSelectFiles: true,
				canSelectFolders: false,
				canSelectMany: false,
				openLabel: 'Select EAR/WAR/JAR Archive to Deploy',
				filters: {
					'Java EE Archives': ['ear', 'war', 'jar'],
				},
			});
			if (!picked || picked.length === 0) {
				logLine(this.jdevOutputChannel, '[WARN] [WebLogic] Deploy cancelled: no archive file selected.');
				return false;
			}
			archivePath = picked[0].fsPath;
		}

		if (!fs.existsSync(archivePath)) {
			logLine(this.jdevOutputChannel, `[ERROR] [WebLogic] Archive file not found: ${archivePath}`);
			vscode.window.showErrorMessage(`Archive file not found: ${archivePath}`);
			return false;
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Cannot deploy "${archivePath}": server "${target.displayName}" is ${status.state} on ${target.connectHost}:${target.listenPort}.`
			);
			const choice = await vscode.window.showWarningMessage(
				`WebLogic Server "${target.displayName}" is not running on port ${target.listenPort}. Start the server first, then deploy.`,
				'Start Server',
				'Show Output'
			);
			if (choice === 'Start Server') {
				await this.startServer(target);
			} else if (choice === 'Show Output') {
				this.jdevOutputChannel.show(true);
			}
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(false);
		if (!prereqs) {
			return false;
		}

		const creds = await this.getOrPromptCredentials(target, false);
		if (!creds) {
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Deploy cancelled: WebLogic credentials were not provided for "${target.displayName}".`
			);
			vscode.window.showWarningMessage(
				`WebLogic deployment cancelled: credentials for "${target.displayName}" were not provided.`
			);
			return false;
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const appName =
			(options.appName ?? '').trim() ||
			path.basename(archivePath, path.extname(archivePath));
		const liveApps = this.liveAppsByDomain.get(target.id);
		const alreadyDeployed =
			options.redeploy === true ||
			(liveApps !== undefined && liveApps.includes(appName)) ||
			target.apps.some((a) => a.name === appName);

		const runAction = async (action: 'deploy' | 'redeploy') => {
			const spec = buildWebLogicDeployerCommand({
				javaHome: prereqs.javaHome,
				weblogicJarPath: prereqs.weblogicJarPath,
				adminUrl,
				username: creds.username,
				password: creds.password,
				action,
				appName,
				targetServer: target.adminServerName,
				archivePath,
				verbose: true,
			});

			this.jdevOutputChannel.show(true);
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] ${action === 'redeploy' ? 'Redeploying' : 'Deploying'} ${archivePath} as "${appName}" to ${target.adminServerName} (${adminUrl})...`
			);
			logLine(this.jdevOutputChannel, `Executable: ${spec.executablePath}`);
			logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);

			return this.runDeployerProcess(spec, true, false);
		};

		const startTime = Date.now();
		let activeAction: 'deploy' | 'redeploy' = alreadyDeployed ? 'redeploy' : 'deploy';
		let result = await runAction(activeAction);

		if (
			activeAction === 'deploy' &&
			result.exitCode !== 0 &&
			!result.cancelled &&
			!result.spawnError &&
			isAlreadyDeployedError(result.combinedOutput)
		) {
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Application "${appName}" already exists on ${target.adminServerName}; retrying with -redeploy...`
			);
			activeAction = 'redeploy';
			result = await runAction('redeploy');
		}

		const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

		if (result.cancelled) {
			logLine(this.jdevOutputChannel, `[WebLogic] Deployment of "${appName}" cancelled after ${elapsedSec}s.`);
			vscode.window.showInformationMessage(`Deployment of "${appName}" cancelled.`);
			return false;
		}

		if (result.spawnError) {
			logLine(
				this.jdevOutputChannel,
				`[ERROR] [WebLogic] Failed to launch weblogic.Deployer: ${result.spawnError}`
			);
			void vscode.window
				.showErrorMessage(
					`Failed to run weblogic.Deployer: ${result.spawnError}`,
					'Show Output'
				)
				.then((clicked) => {
					if (clicked === 'Show Output') {
						this.jdevOutputChannel.show(true);
					}
				});
			return false;
		}

		if (result.exitCode === 0) {
			const verb = activeAction === 'redeploy' ? 'Redeployed' : 'Deployed';
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] ${verb} "${appName}" to ${target.adminServerName} in ${elapsedSec}s.`
			);
			void this.listDeployedApps(target, true);
			if (!options.suppressSuccessNotification) {
				void vscode.window
					.showInformationMessage(
						`${verb} "${appName}" to WebLogic "${target.adminServerName}" in ${elapsedSec}s.`,
						'Open Admin Console',
						'Show Output'
					)
					.then((clicked) => {
						if (clicked === 'Open Admin Console') {
							void this.openAdminConsole(target);
						} else if (clicked === 'Show Output') {
							this.jdevOutputChannel.show(true);
						}
					});
			}
			return true;
		}

		logLine(
			this.jdevOutputChannel,
			`[ERROR] [WebLogic] Deployment of "${appName}" failed (exit code: ${result.exitCode ?? 'null'}).`
		);
		void this.notifyWebLogicFailure({
			operationLabel: `WebLogic deployment of "${appName}"`,
			domain: target,
			username: creds.username,
			adminUrl,
			exitCode: result.exitCode,
			combinedOutput: result.combinedOutput,
			outputChannel: this.jdevOutputChannel,
		});
		return false;
	}

	async redeployApp(domain: WebLogicDomainProfile | undefined, appName: string): Promise<boolean> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return false;
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			vscode.window.showWarningMessage(
				`WebLogic Server "${target.displayName}" is not running on port ${target.listenPort}.`
			);
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(false);
		if (!prereqs) {
			return false;
		}
		const creds = await this.getOrPromptCredentials(target, false);
		if (!creds) {
			return false;
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const spec = buildWebLogicDeployerCommand({
			javaHome: prereqs.javaHome,
			weblogicJarPath: prereqs.weblogicJarPath,
			adminUrl,
			username: creds.username,
			password: creds.password,
			action: 'redeploy',
			appName,
			targetServer: target.adminServerName,
			verbose: true,
		});

		this.jdevOutputChannel.show(true);
		logLine(this.jdevOutputChannel, `Starting WebLogic ${spec.label}`);
		logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);

		const result = await this.runDeployerProcess(spec, true, false);
		if (result.exitCode === 0) {
			void this.listDeployedApps(target, true);
			vscode.window.showInformationMessage(
				`Redeployed "${appName}" on "${target.adminServerName}".`
			);
			return true;
		}

		await this.notifyWebLogicFailure({
			operationLabel: `Redeploy "${appName}"`,
			domain: target,
			username: creds.username,
			adminUrl,
			exitCode: result.exitCode,
			combinedOutput: result.combinedOutput,
			outputChannel: this.jdevOutputChannel,
		});
		return false;
	}

	async undeployApp(domain: WebLogicDomainProfile | undefined, appName: string): Promise<boolean> {
		const target = await this.resolveDomain(domain, true);
		if (!target) {
			return false;
		}

		const ref = parseVersionedAppReference(appName);
		const displayApp = ref.appVersion ? `${ref.name} (version "${ref.appVersion}")` : ref.name;

		const confirm = await vscode.window.showWarningMessage(
			`Undeploy "${displayApp}" from WebLogic Server "${target.adminServerName}" (${target.displayName})?`,
			{ modal: true },
			'Undeploy'
		);
		if (confirm !== 'Undeploy') {
			return false;
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			vscode.window.showWarningMessage(
				`WebLogic Server "${target.displayName}" is not running on port ${target.listenPort}.`
			);
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(false);
		if (!prereqs) {
			return false;
		}
		const creds = await this.getOrPromptCredentials(target, false);
		if (!creds) {
			return false;
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const spec = buildWebLogicDeployerCommand({
			javaHome: prereqs.javaHome,
			weblogicJarPath: prereqs.weblogicJarPath,
			adminUrl,
			username: creds.username,
			password: creds.password,
			action: 'undeploy',
			appName: ref.name,
			appVersion: ref.appVersion,
			targetServer: target.adminServerName,
			verbose: true,
		});

		this.jdevOutputChannel.show(true);
		logLine(this.jdevOutputChannel, `Starting WebLogic ${spec.label}`);
		logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);

		const result = await this.runDeployerProcess(spec, true, false);
		if (result.exitCode === 0) {
			void this.listDeployedApps(target, true);
			vscode.window.showInformationMessage(
				`Undeployed "${displayApp}" from "${target.adminServerName}".`
			);
			return true;
		}

		await this.notifyWebLogicFailure({
			operationLabel: `Undeploy "${displayApp}"`,
			domain: target,
			username: creds.username,
			adminUrl,
			exitCode: result.exitCode,
			combinedOutput: result.combinedOutput,
			outputChannel: this.jdevOutputChannel,
		});
		return false;
	}

	async packageAndDeployToWebLogic(selection?: PackageAndDeploySelection): Promise<boolean> {
		const targetDomain = await this.resolveDomain(selection?.domain, true);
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

		const adminUrl = this.getEffectiveAdminUrl(targetDomain);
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

		const appName = profile.enterpriseAppName || profile.name;
		return this.deployArchiveToWebLogic({
			domain: targetDomain,
			archivePath,
			appName,
			suppressSuccessNotification: selection?.suppressSuccessNotification,
		});
	}

	async undeployAppSilent(
		domain: WebLogicDomainProfile,
		appName: string,
		appVersion?: string,
		explicitCreds?: { username: string; password: string }
	): Promise<boolean> {
		await this.probeAllDomainPorts();
		const status = this.getServerStatus(domain);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(true);
		const creds = explicitCreds ?? (await this.getStoredCredentials(domain));
		if (!prereqs || !creds) {
			return false;
		}

		const parsed = parseVersionedAppReference(appName);
		const targetName = parsed.name;
		const targetVersion = appVersion?.trim() || parsed.appVersion;

		const spec = buildWebLogicDeployerCommand({
			javaHome: prereqs.javaHome,
			weblogicJarPath: prereqs.weblogicJarPath,
			adminUrl: this.getEffectiveAdminUrl(domain),
			username: creds.username,
			password: creds.password,
			action: 'undeploy',
			appName: targetName,
			appVersion: targetVersion,
			targetServer: domain.adminServerName,
			verbose: true,
		});

		const versionNote = targetVersion ? ` (version "${targetVersion}")` : '';
		this.jdevOutputChannel.show(true);
		logLine(
			this.jdevOutputChannel,
			`[WebLogic] Undeploying "${targetName}"${versionNote} from ${domain.adminServerName}...`
		);
		logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);

		const result = await this.runDeployerProcess(spec, true, false);
		if (result.exitCode === 0) {
			const current = this.liveAppsByDomain.get(domain.id);
			if (current) {
				this.liveAppsByDomain.set(
					domain.id,
					current.filter((entry) => {
						const ref = parseVersionedAppReference(entry);
						if (ref.name.toLowerCase() !== targetName.toLowerCase()) {
							return true;
						}
						if (targetVersion && ref.appVersion) {
							return ref.appVersion.toLowerCase() !== targetVersion.toLowerCase();
						}
						return false;
					})
				);
				this._onDidChange.fire();
			}
			return true;
		}
		return false;
	}

	async deployExplodedToWebLogic(options: {
		domain: WebLogicDomainProfile;
		explodedDir: string;
		appName: string;
		forceCleanDeploy?: boolean;
		suppressSuccessNotification?: boolean;
	}): Promise<boolean> {
		const target = options.domain;
		if (!fs.existsSync(options.explodedDir)) {
			const msg = `Exploded directory not found: ${options.explodedDir}`;
			logLine(this.jdevOutputChannel, `[ERROR] [WebLogic] ${msg}`);
			vscode.window.showErrorMessage(msg);
			return false;
		}

		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Cannot deploy exploded "${options.appName}": server "${target.displayName}" is ${status.state} on ${target.connectHost}:${target.listenPort}.`
			);
			const choice = await vscode.window.showWarningMessage(
				`WebLogic Server "${target.displayName}" is not running on port ${target.listenPort}.`,
				'Start Server',
				'Show Output'
			);
			if (choice === 'Start Server') {
				await this.startServer(target);
			} else if (choice === 'Show Output') {
				this.jdevOutputChannel.show(true);
			}
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(false);
		if (!prereqs) {
			return false;
		}

		const creds = await this.getOrPromptCredentials(target, false);
		if (!creds) {
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Exploded deploy cancelled: WebLogic credentials were not provided for "${target.displayName}".`
			);
			vscode.window.showWarningMessage(
				`WebLogic deployment cancelled: credentials for "${target.displayName}" were not provided.`
			);
			return false;
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const appName = options.appName.trim();
		const lowerApp = appName.toLowerCase();

		if (options.forceCleanDeploy) {
			await this.listDeployedApps(target, true);
			const candidateEntries = [
				...(this.liveAppsByDomain.get(target.id) ?? []),
				...target.apps.map((a) => a.name),
			];
			const conflicts = new Map<string, VersionedAppReference>();
			for (const entry of candidateEntries) {
				const ref = parseVersionedAppReference(entry);
				if (ref.name.toLowerCase() === lowerApp) {
					const dedupeKey = `${ref.name.toLowerCase()}#${(ref.appVersion ?? '').toLowerCase()}`;
					if (!conflicts.has(dedupeKey)) {
						conflicts.set(dedupeKey, ref);
					}
				}
			}
			for (const conflict of conflicts.values()) {
				const versionNote = conflict.appVersion ? ` (version "${conflict.appVersion}")` : '';
				logLine(
					this.jdevOutputChannel,
					`[WebLogic] Removing existing deployment "${conflict.name}"${versionNote} before exploded -nostage deploy...`
				);
				await this.undeployAppSilent(target, conflict.name, conflict.appVersion, creds);
			}
		}

		const runExplodedAction = async (action: 'deploy' | 'redeploy') => {
			const spec = buildWebLogicDeployerCommand({
				javaHome: prereqs.javaHome,
				weblogicJarPath: prereqs.weblogicJarPath,
				adminUrl,
				username: creds.username,
				password: creds.password,
				action,
				appName,
				targetServer: target.adminServerName,
				archivePath: action === 'deploy' ? options.explodedDir : undefined,
				nostage: true,
				verbose: true,
			});

			this.jdevOutputChannel.show(true);
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] ${action === 'redeploy' ? 'Fast Redeploying (-nostage)' : 'Deploying Exploded (-nostage)'} ${options.explodedDir} as "${appName}" to ${target.adminServerName} (${adminUrl})...`
			);
			logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);
			return this.runDeployerProcess(spec, true, false);
		};

		const startTime = Date.now();
		let activeAction: 'deploy' | 'redeploy' = options.forceCleanDeploy ? 'deploy' : 'redeploy';
		let result = await runExplodedAction(activeAction);

		if (
			activeAction === 'redeploy' &&
			result.exitCode !== 0 &&
			!result.cancelled &&
			!result.spawnError &&
			/(?:not\s+(?:currently\s+)?deployed|not\s+found|does\s+not\s+exist|unknown\s+application)/i.test(
				result.combinedOutput
			)
		) {
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] "${appName}" is not currently deployed on ${target.adminServerName}; running clean -deploy -nostage...`
			);
			activeAction = 'deploy';
			result = await runExplodedAction('deploy');
		}

		// One-time auto-recovery for [Deployer:149082] when an app was previously deployed with a version
		if (result.exitCode !== 0 && !result.cancelled && !result.spawnError) {
			const prevVersion = extractPreviouslyDeployedVersion(result.combinedOutput);
			if (prevVersion) {
				logLine(
					this.jdevOutputChannel,
					`[WebLogic] Detected previously deployed version "${prevVersion}" of "${appName}" ([Deployer:149082]); undeploying versioned app and retrying -deploy -nostage once...`
				);
				const undeployed = await this.undeployAppSilent(
					target,
					appName,
					prevVersion,
					creds
				);
				if (undeployed) {
					activeAction = 'deploy';
					result = await runExplodedAction('deploy');
				}
			}
		}

		const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
		if (result.cancelled) {
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Exploded deployment of "${appName}" cancelled after ${elapsedSec}s.`
			);
			return false;
		}

		if (result.spawnError) {
			logLine(
				this.jdevOutputChannel,
				`[ERROR] [WebLogic] Failed to launch weblogic.Deployer: ${result.spawnError}`
			);
			void vscode.window
				.showErrorMessage(
					`Failed to run weblogic.Deployer: ${result.spawnError}`,
					'Show Output'
				)
				.then((clicked) => {
					if (clicked === 'Show Output') {
						this.jdevOutputChannel.show(true);
					}
				});
			return false;
		}

		if (result.exitCode !== 0) {
			logLine(
				this.jdevOutputChannel,
				`[ERROR] [WebLogic] Exploded deployment of "${appName}" failed (exit code: ${result.exitCode ?? 'null'}).`
			);
			void this.notifyWebLogicFailure({
				operationLabel: `WebLogic exploded deployment of "${appName}"`,
				domain: target,
				username: creds.username,
				adminUrl,
				exitCode: result.exitCode,
				combinedOutput: result.combinedOutput,
				outputChannel: this.jdevOutputChannel,
			});
			return false;
		}

		logLine(
			this.jdevOutputChannel,
			`[WebLogic] Exploded "${appName}" ready (-nostage) on ${target.adminServerName} in ${elapsedSec}s.`
		);
		void this.listDeployedApps(target, true);

		if (!options.suppressSuccessNotification) {
			void vscode.window
				.showInformationMessage(
					`Exploded "${appName}" deployed (-nostage) to "${target.adminServerName}" in ${elapsedSec}s.`,
					'Open Admin Console',
					'Show Output'
				)
				.then((clicked) => {
					if (clicked === 'Open Admin Console') {
						void this.openAdminConsole(target);
					} else if (clicked === 'Show Output') {
						this.jdevOutputChannel.show(true);
					}
				});
		}
		return true;
	}

	private async resolveDeployerPrereqs(
		silent: boolean
	): Promise<{ javaHome: string; weblogicJarPath: string } | undefined> {
		const config = vscode.workspace.getConfiguration('jdeveloper');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');
		const javaHome = config.get<string>('javaHome', '');

		const jarCheck = resolveWebLogicJar(weblogicHome, jdeveloperHome);
		if (!jarCheck.valid || !jarCheck.weblogicJarPath) {
			if (!silent) {
				logLine(
					this.jdevOutputChannel,
					`[WARN] [WebLogic] Deploy aborted: ${jarCheck.error ?? 'Could not locate weblogic.jar.'}`
				);
				const action = await vscode.window.showWarningMessage(
					jarCheck.error ?? 'Could not locate weblogic.jar.',
					'Open Settings'
				);
				if (action === 'Open Settings') {
					await vscode.commands.executeCommand('jdeveloper.openSettings');
				}
			}
			return undefined;
		}

		const javaCheck = validateJava8Home(javaHome);
		if (!javaCheck.valid || !javaCheck.path) {
			if (!silent) {
				logLine(
					this.jdevOutputChannel,
					`[WARN] [WebLogic] Deploy aborted: ${javaCheck.error ?? 'Invalid JDK 8 configuration.'}`
				);
				const action = await vscode.window.showWarningMessage(
					javaCheck.error ?? 'Invalid JDK 8 configuration.',
					'Open Settings'
				);
				if (action === 'Open Settings') {
					await vscode.commands.executeCommand('jdeveloper.openSettings');
				}
			}
			return undefined;
		}

		return {
			javaHome: javaCheck.path,
			weblogicJarPath: jarCheck.weblogicJarPath,
		};
	}

	private resolveConfigTarget(key: string): vscode.ConfigurationTarget {
		const inspect = vscode.workspace.getConfiguration('jdeveloper').inspect<string>(key);
		return inspect?.workspaceValue !== undefined
			? vscode.ConfigurationTarget.Workspace
			: vscode.ConfigurationTarget.Global;
	}

	private async notifyWebLogicFailure(options: {
		operationLabel: string;
		domain: WebLogicDomainProfile;
		username: string;
		adminUrl: string;
		exitCode: number | null;
		combinedOutput: string;
		outputChannel: vscode.OutputChannel;
		extraActions?: readonly string[];
		onExtraAction?: (action: string) => Promise<void>;
	}): Promise<void> {
		const summary = extractWebLogicErrorSummary(options.combinedOutput);
		const isAuthFailure = isWebLogicAuthError(options.combinedOutput);
		const extra = options.extraActions ?? [];

		if (summary) {
			logLine(options.outputChannel, `[ERROR] [WebLogic] ${summary}`);
		}

		if (isAuthFailure) {
			await this.secrets.delete(this.getSecretKey(options.domain));
			logLine(
				options.outputChannel,
				`[WARN] [WebLogic] Cleared cached password for "${options.domain.displayName}" after authentication failure (username: "${options.username}", adminUrl: ${options.adminUrl}).`
			);
			const message = `WebLogic authentication failed for "${options.username}" on "${options.domain.displayName}" (${options.adminUrl})${summary ? `: ${summary}` : '.'}`;
			const clicked = await vscode.window.showErrorMessage(
				message,
				'Update Credentials',
				...extra,
				'Show Output'
			);
			if (clicked === 'Update Credentials') {
				await this.setCredentials(options.domain);
			} else if (clicked === 'Show Output') {
				options.outputChannel.show(true);
			} else if (clicked && options.onExtraAction) {
				await options.onExtraAction(clicked);
			}
			return;
		}

		const message = summary
			? `${options.operationLabel} failed: ${summary}`
			: `${options.operationLabel} failed (exit code ${options.exitCode ?? 'unknown'}).`;
		const clicked = await vscode.window.showErrorMessage(message, ...extra, 'Show Output');
		if (clicked === 'Show Output') {
			options.outputChannel.show(true);
		} else if (clicked && options.onExtraAction) {
			await options.onExtraAction(clicked);
		}
	}

	private getSecretKey(domain: WebLogicDomainProfile): string {
		return buildWebLogicSecretKey(domain.domainHome);
	}

	private async getStoredCredentials(
		domain: WebLogicDomainProfile
	): Promise<{ username: string; password: string } | undefined> {
		const username = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<string>('weblogicUsername', 'weblogic')
			.trim();
		const password = await this.secrets.get(this.getSecretKey(domain));
		if (!username || !password) {
			return undefined;
		}
		return { username, password };
	}

	private async getOrPromptCredentials(
		domain: WebLogicDomainProfile,
		forcePrompt: boolean
	): Promise<{ username: string; password: string } | undefined> {
		const config = vscode.workspace.getConfiguration('jdeveloper');
		let username = config.get<string>('weblogicUsername', 'weblogic').trim() || 'weblogic';
		const secretKey = this.getSecretKey(domain);

		if (!forcePrompt) {
			const existingPassword = await this.secrets.get(secretKey);
			if (existingPassword && existingPassword.length > 0) {
				return { username, password: existingPassword };
			}
		}

		if (forcePrompt) {
			const enteredUser = await vscode.window.showInputBox({
				title: `WebLogic Credentials — ${domain.displayName}`,
				prompt: `WebLogic Admin username for "${domain.displayName}" (${this.getEffectiveAdminUrl(domain)})`,
				value: username,
				ignoreFocusOut: true,
			});
			if (enteredUser === undefined || enteredUser.trim().length === 0) {
				return undefined;
			}
			username = enteredUser.trim();
			await config.update(
				'weblogicUsername',
				username,
				this.resolveConfigTarget('weblogicUsername')
			);
		}

		const password = await vscode.window.showInputBox({
			title: `WebLogic Credentials — ${domain.displayName}`,
			prompt: `Password for username "${username}" (${this.getEffectiveAdminUrl(domain)}). Run "Set WebLogic Credentials" to change username. Stored in VS Code SecretStorage.`,
			password: true,
			ignoreFocusOut: true,
		});
		if (password === undefined || password.length === 0) {
			return undefined;
		}

		await this.secrets.store(secretKey, password);
		return { username, password };
	}

	private async resolveDomain(
		explicitDomain: WebLogicDomainProfile | undefined,
		promptIfAmbiguous: boolean
	): Promise<WebLogicDomainProfile | undefined> {
		if (explicitDomain) {
			return explicitDomain;
		}

		if (this.domains.length === 0) {
			this.refreshDomains(false);
		}
		if (this.domains.length === 0) {
			const action = await vscode.window.showWarningMessage(
				'No WebLogic domain found. Configure "jdeveloper.weblogicDomainHome" in settings.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return undefined;
		}

		const configuredId = this.getConfiguredDomainId();
		if (configuredId) {
			const matched = this.domains.find((d) => d.id === configuredId);
			if (matched) {
				return matched;
			}
		}

		if (this.domains.length === 1 || !promptIfAmbiguous) {
			return this.domains[0];
		}

		return this.pickDomain('Select target WebLogic Domain');
	}

	private async pickDomain(placeHolder: string): Promise<WebLogicDomainProfile | undefined> {
		const picked = await vscode.window.showQuickPick(
			this.domains.map((domain) => {
				const status = this.getServerStatus(domain);
				const primaryTag = domain.isPrimaryJdev12c ? ' ★ Primary 12.2.1.4' : '';
				return {
					label: `${domain.adminServerName} · ${domain.displayName}${primaryTag}`,
					description: `${status.state} • ${domain.connectHost}:${domain.listenPort} • ${domain.dataSources.length} DS`,
					detail: domain.domainHome,
					domain,
				};
			}),
			{ placeHolder }
		);
		return picked?.domain;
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

	private async runDeployerProcess(
		spec: ReturnType<typeof buildWebLogicDeployerCommand>,
		showProgress: boolean,
		silentOutput: boolean
	): Promise<{
		exitCode: number | null;
		stdout: string;
		combinedOutput: string;
		cancelled: boolean;
		spawnError?: string;
	}> {
		const runner = (token?: vscode.CancellationToken) =>
			new Promise<{
				exitCode: number | null;
				stdout: string;
				combinedOutput: string;
				cancelled: boolean;
				spawnError?: string;
			}>((resolve) => {
				let stdoutAll = '';
				let combinedAll = '';
				let stdoutBuf = '';
				let stderrBuf = '';
				let settled = false;
				let cancelled = false;

				const handleLine = (line: string, isStderr: boolean): void => {
					const masked = maskSensitiveLogLine(line.trimEnd());
					if (masked.length === 0) {
						return;
					}
					combinedAll += `${masked}\n`;
					if (!isStderr) {
						stdoutAll += `${masked}\n`;
					}
					if (silentOutput) {
						return;
					}
					if (isStderr && isIgnorableJvmWarning(masked)) {
						this.jdevOutputChannel.appendLine(`[jvm-warning] ${masked}`);
						return;
					}
					this.jdevOutputChannel.appendLine(masked);
				};

				const flush = (chunk: string, buf: string, isStderr: boolean): string => {
					const combined = buf + chunk;
					const lines = combined.split(/\r?\n/);
					const rem = lines.pop() ?? '';
					for (const l of lines) {
						handleLine(l, isStderr);
					}
					return rem;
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
					const msg = error instanceof Error ? error.message : String(error);
					if (!silentOutput) {
						logLine(this.jdevOutputChannel, `[ERROR] Failed to launch weblogic.Deployer: ${msg}`);
					}
					resolve({
						exitCode: null,
						stdout: '',
						combinedOutput: '',
						cancelled: false,
						spawnError: msg,
					});
					return;
				}

				const cancelDisp = token?.onCancellationRequested(() => {
					cancelled = true;
					killProcessTree(child);
				});

				child.stdout?.on('data', (chunk: Buffer) => {
					stdoutBuf = flush(chunk.toString('utf8'), stdoutBuf, false);
				});
				child.stderr?.on('data', (chunk: Buffer) => {
					stderrBuf = flush(chunk.toString('utf8'), stderrBuf, true);
				});
				child.on('error', (err) => {
					if (settled) {
						return;
					}
					settled = true;
					cancelDisp?.dispose();
					if (!silentOutput) {
						logLine(this.jdevOutputChannel, `[ERROR] weblogic.Deployer error: ${err.message}`);
					}
					resolve({
						exitCode: null,
						stdout: stdoutAll,
						combinedOutput: combinedAll,
						cancelled,
						spawnError: err.message,
					});
				});
				child.on('close', (code) => {
					if (settled) {
						return;
					}
					settled = true;
					cancelDisp?.dispose();
					if (stdoutBuf.trim().length > 0) {
						handleLine(stdoutBuf, false);
					}
					if (stderrBuf.trim().length > 0) {
						handleLine(stderrBuf, true);
					}
					resolve({
						exitCode: code,
						stdout: stdoutAll,
						combinedOutput: combinedAll,
						cancelled,
					});
				});
			});

		if (!showProgress) {
			return runner(undefined);
		}

		return vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `WebLogic: ${spec.label}...`,
				cancellable: true,
			},
			(_progress, token) => runner(token)
		);
	}

	dispose(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this._onDidChange.dispose();
		this.serverOutputChannel.dispose();
	}
}
