import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as vscode from 'vscode';
import { normalizeCliPath } from '../core/deploy/ojdeployCommandBuilder';
import {
	extractDefaultServerDisplayName,
	getServerAliases,
	getServerDisplayName,
	setServerAlias,
} from '../core/server/serverAliasHelper';
import {
	buildStartWebLogicCommand,
	buildStopWebLogicCommand,
} from '../core/weblogic/weblogicCommandBuilder';
import {
	isServerAlreadyStoppingError,
	maskSensitiveLogLine,
} from '../core/weblogic/weblogicOutputParser';
import {
	discoverLocalWebLogicDomains,
	normalizeDomainId,
	readCurrentDomainApps,
	WebLogicDomainProfile,
} from '../core/weblogic/weblogicDomainInspector';
import { WebLogicRestClient } from '../core/weblogic/weblogicRestClient';
import { killProcessTree } from './oracleCliSupport';
import {
	WebLogicCredentialsService,
	WebLogicFailureNotificationOptions,
} from './weblogicCredentialsService';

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

interface ManagedServerEntry {
	child: ChildProcess;
	domain: WebLogicDomainProfile;
	state: 'starting' | 'running' | 'stopping';
	debugMode: boolean;
	debugPort?: number;
}

const PORT_POLL_INTERVAL_MS = 8000;
const PORT_PROBE_TIMEOUT_MS = 600;
const REGISTERED_DOMAINS_STATE_KEY = 'xlogic.registeredDomains';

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

/**
 * Manages WebLogic domain discovery, port status polling, Admin Console launching,
 * and server lifecycle processes (start, debug start, graceful stop, force kill).
 */
export class WebLogicLifecycleService implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	private readonly _onDidLogLine = new vscode.EventEmitter<string>();
	readonly onDidLogLine = this._onDidLogLine.event;

	private readonly _onDidStartServerLog = new vscode.EventEmitter<void>();
	readonly onDidStartServerLog = this._onDidStartServerLog.event;

	private readonly serverOutputChannel = vscode.window.createOutputChannel('WebLogic Server');
	private domains: WebLogicDomainProfile[] = [];
	private readonly managedServers = new Map<string, ManagedServerEntry>();
	private readonly stoppingDomains = new Map<string, Promise<boolean>>();
	private readonly portOpenCache = new Map<string, boolean>();
	private pollTimer: NodeJS.Timeout | undefined;
	private isPolling = false;

	constructor(
		private readonly jdevOutputChannel: vscode.OutputChannel,
		private readonly credentialsService: WebLogicCredentialsService,
		private readonly onFailure: (options: WebLogicFailureNotificationOptions) => Promise<void>,
		private readonly onDomainAppsInvalidated: (domainId: string) => void,
		private readonly onServerReady?: (domain: WebLogicDomainProfile) => void,
		private readonly globalState?: vscode.Memento
	) {
		this.refreshDomains(false);
		this.startStatusPolling();
	}

	private refreshDomainConfigApps(domain: WebLogicDomainProfile): void {
		domain.apps = readCurrentDomainApps(domain.configXmlPath);
	}

	getDomains(): readonly WebLogicDomainProfile[] {
		return this.domains;
	}

	getDefaultDomainDisplayName(domain: WebLogicDomainProfile): string {
		return extractDefaultServerDisplayName(domain);
	}

	getDomainDisplayName(domain: WebLogicDomainProfile): string {
		const defaultName = this.getDefaultDomainDisplayName(domain);
		const aliases = getServerAliases(this.globalState);
		return getServerDisplayName(domain.domainHome, defaultName, aliases);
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

	async isTcpPortOpen(host: string, port: number): Promise<boolean> {
		return probeTcpPort(host, port);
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
		const initial = this.getServerStatus(domain);
		if (initial.state === 'running' || initial.state === 'runningExternal') {
			return true;
		}
		if (token?.isCancellationRequested) {
			return false;
		}

		const startedManaged = this.managedServers.has(domain.id);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			let changeDisp: vscode.Disposable | undefined;
			let cancelDisp: vscode.Disposable | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			let externalProbeTimer: NodeJS.Timeout | undefined;

			const finish = (ready: boolean): void => {
				if (settled) {
					return;
				}
				settled = true;
				changeDisp?.dispose();
				cancelDisp?.dispose();
				if (timeoutHandle) {
					clearTimeout(timeoutHandle);
				}
				if (externalProbeTimer) {
					clearInterval(externalProbeTimer);
				}
				resolve(ready);
			};

			const checkState = async (): Promise<void> => {
				if (settled) {
					return;
				}
				const status = this.getServerStatus(domain);
				if (status.state === 'running' || status.state === 'runningExternal') {
					finish(true);
					return;
				}
				if (
					(startedManaged || status.state === 'stopped') &&
					!this.managedServers.has(domain.id)
				) {
					const open = await probeTcpPort(domain.connectHost, domain.listenPort);
					if (open) {
						this.portOpenCache.set(`${domain.connectHost}:${domain.listenPort}`, true);
						this._onDidChange.fire();
						finish(true);
					} else if (status.state === 'stopped') {
						finish(false);
					}
				}
			};

			changeDisp = this.onDidChange(() => {
				void checkState();
			});
			cancelDisp = token?.onCancellationRequested(() => finish(false));
			timeoutHandle = setTimeout(() => finish(false), timeoutMs);

			if (!this.managedServers.has(domain.id)) {
				externalProbeTimer = setInterval(() => {
					void probeTcpPort(domain.connectHost, domain.listenPort).then((open) => {
						if (open && !settled) {
							this.portOpenCache.set(`${domain.connectHost}:${domain.listenPort}`, true);
							this._onDidChange.fire();
							finish(true);
						}
					});
				}, 1500);
			}
		});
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
		const additionalDomainHomes =
			this.globalState?.get<string[]>(REGISTERED_DOMAINS_STATE_KEY, []) ?? [];

		this.domains = discoverLocalWebLogicDomains({
			configuredDomainHome,
			jdeveloperHome,
			weblogicHome,
			additionalDomainHomes,
		});

		this._onDidChange.fire();
		if (probePorts) {
			void this.probeAllDomainPorts();
		}
	}

	async registerCustomDomain(domainHome: string): Promise<void> {
		const normalized = normalizeCliPath(domainHome);
		const existing = this.globalState?.get<string[]>(REGISTERED_DOMAINS_STATE_KEY, []) ?? [];
		const targetId = normalizeDomainId(normalized);
		const alreadyPresent = existing.some((item) => normalizeDomainId(item) === targetId);
		if (!alreadyPresent && this.globalState) {
			await this.globalState.update(REGISTERED_DOMAINS_STATE_KEY, [...existing, normalized]);
		}
		this.refreshDomains(true);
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
				const wasOpen = this.portOpenCache.get(key) === true;
				const isOpen = await probeTcpPort(ep.host, ep.port);
				if (this.portOpenCache.get(key) !== isOpen) {
					this.portOpenCache.set(key, isOpen);
					changed = true;
				}
				if (!wasOpen && isOpen) {
					const owner = this.getPrimaryDomainForPort(ep.port);
					if (owner && !this.managedServers.has(owner.id)) {
						this.refreshDomainConfigApps(owner);
						this.onServerReady?.(owner);
					}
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

	async resolveDomain(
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
					label: `${this.getDomainDisplayName(domain)}${primaryTag}`,
					description: `${status.state} • ${domain.adminServerName} • ${domain.connectHost}:${domain.listenPort} • ${domain.dataSources.length} DS`,
					detail: domain.domainHome,
					domain,
				};
			}),
			{ placeHolder }
		);
		return picked?.domain;
	}

	async renameDomain(domain?: WebLogicDomainProfile): Promise<void> {
		const target = domain ?? (await this.pickDomain('Select WebLogic server to rename'));
		if (!target) {
			return;
		}
		if (!this.globalState) {
			vscode.window.showWarningMessage('Unable to store server alias (extension state unavailable).');
			return;
		}

		const defaultName = this.getDefaultDomainDisplayName(target);
		const currentName = this.getDomainDisplayName(target);
		const entered = await vscode.window.showInputBox({
			title: `Rename Server — ${currentName}`,
			prompt: `Leave empty to reset to default name (${defaultName})`,
			value: currentName,
			ignoreFocusOut: true,
		});
		if (entered === undefined) {
			return;
		}

		const trimmed = entered.trim();
		const nextAlias = trimmed.length === 0 || trimmed === defaultName ? undefined : trimmed;
		await setServerAlias(this.globalState, target.domainHome, nextAlias);
		this._onDidChange.fire();

		if (nextAlias) {
			logLine(
				this.jdevOutputChannel,
				`Renamed server "${defaultName}" to "${nextAlias}" (${target.domainHome})`
			);
			vscode.window.showInformationMessage(`Server renamed to "${nextAlias}".`);
		} else {
			logLine(
				this.jdevOutputChannel,
				`Reset server alias for "${defaultName}" (${target.domainHome})`
			);
			vscode.window.showInformationMessage(`Server name reset to default "${defaultName}".`);
		}
	}

	async setActiveDomain(domain?: WebLogicDomainProfile): Promise<void> {
		const target = domain ?? (await this.pickDomain('Select WebLogic domain to set as Active'));
		if (!target) {
			return;
		}
		const displayName = this.getDomainDisplayName(target);
		await vscode.workspace
			.getConfiguration('jdeveloper')
			.update(
				'weblogicDomainHome',
				target.domainHome,
				this.credentialsService.resolveConfigTarget('weblogicDomainHome')
			);
		logLine(
			this.jdevOutputChannel,
			`Set active WebLogic domain: ${displayName} (${target.domainHome})`
		);
		this.refreshDomains(true);
		vscode.window.showInformationMessage(`Active WebLogic Domain set to "${displayName}".`);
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
		const disableDerby =
			target.isFastBasicDomain === true || config.get<boolean>('disableDerbyOnStart', false);
		const fastServerStartup = config.get<boolean>('fastServerStartup', true);

		const spec = buildStartWebLogicCommand({
			domain: target,
			debugMode,
			debugPort,
			disableDerby,
			fastServerStartup,
		});

		const useColorizedTerminal = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<boolean>('useColorizedLogTerminal', true);
		if (useColorizedTerminal) {
			this._onDidStartServerLog.fire();
		} else {
			this.serverOutputChannel.show(true);
		}
		const headerLine = `=== ${spec.label} ===`;
		const domainLine = `Domain: ${target.domainHome}`;
		const adminLine = `Admin URL: ${this.getEffectiveAdminUrl(target)}`;
		logLine(this.serverOutputChannel, headerLine);
		logLine(this.serverOutputChannel, domainLine);
		logLine(this.serverOutputChannel, adminLine);
		this._onDidLogLine.fire(headerLine);
		this._onDidLogLine.fire(domainLine);
		this._onDidLogLine.fire(adminLine);
		if (disableDerby || fastServerStartup) {
			logLine(
				this.serverOutputChannel,
				`Startup tuning: DERBY_FLAG=${disableDerby ? 'false' : 'default'}${fastServerStartup ? ', FastStartup (-XX:TieredStopAtLevel=1 -noverify)' : ''}${debugMode ? `, FastDebug JDWP(:${debugPort})` : ''}`
			);
		}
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
			this._onDidLogLine.fire(masked);

			if (
				entry.state !== 'running' &&
				/<Server state changed to RUNNING\.>/i.test(masked)
			) {
				entry.state = 'running';
				this.portOpenCache.set(`${target.connectHost}:${target.listenPort}`, true);
				this.refreshDomainConfigApps(target);
				this._onDidChange.fire();
				this.onServerReady?.(target);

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
			this.refreshDomainConfigApps(target);
			this.onDomainAppsInvalidated(target.id);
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
			this.refreshDomainConfigApps(target);
			this.onDomainAppsInvalidated(target.id);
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

		const inflight = this.stoppingDomains.get(target.id);
		if (inflight) {
			logLine(
				this.serverOutputChannel,
				`[WebLogic] Stop already in progress for "${target.adminServerName}"; awaiting active shutdown...`
			);
			return inflight;
		}

		const stopPromise = this.executeStopServer(target).finally(() => {
			this.stoppingDomains.delete(target.id);
		});
		this.stoppingDomains.set(target.id, stopPromise);
		return stopPromise;
	}

	private finalizeStopped(target: WebLogicDomainProfile): true {
		this.refreshDomainConfigApps(target);
		this.onDomainAppsInvalidated(target.id);
		this.portOpenCache.set(`${target.connectHost}:${target.listenPort}`, false);
		this._onDidChange.fire();
		vscode.window.showInformationMessage(
			`WebLogic Server "${target.adminServerName}" stopped cleanly.`
		);
		return true;
	}

	private async waitWithProgress(
		target: WebLogicDomainProfile,
		title: string,
		timeoutMs: number
	): Promise<{ closed: boolean; cancelled: boolean }> {
		let cancelled = false;
		const closed = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title,
				cancellable: true,
			},
			(_progress, token) => {
				const sub = token.onCancellationRequested(() => {
					cancelled = true;
				});
				return this.waitForPortClosed(target, timeoutMs, token).finally(() => sub.dispose());
			}
		);
		return { closed, cancelled: cancelled && !closed };
	}

	private async escalateForceShutdown(
		target: WebLogicDomainProfile,
		restClient?: WebLogicRestClient
	): Promise<boolean> {
		if (restClient) {
			logLine(
				this.serverOutputChannel,
				`[WARN] [WebLogic] Graceful shutdown timed out on port ${target.listenPort}; escalating via REST forceShutdown for "${target.adminServerName}"...`
			);
			const forceRes = await restClient.shutdownServer(target.adminServerName, true);
			if (forceRes.ok) {
				const forceWait = await this.waitWithProgress(
					target,
					`Force-stopping WebLogic Server "${target.adminServerName}"...`,
					10_000
				);
				if (forceWait.closed) {
					return true;
				}
				if (forceWait.cancelled) {
					return false;
				}
			}
		}

		const managed = this.managedServers.get(target.id);
		if (managed) {
			logLine(
				this.serverOutputChannel,
				`[WARN] [WebLogic] Escalating shutdown to managed process tree kill (PID ${managed.child.pid ?? 'unknown'})...`
			);
			killProcessTree(managed.child);
			this.managedServers.delete(target.id);
			await this.waitForPortClosed(target, 3_000);
			return true;
		}
		return false;
	}

	private async executeStopServer(target: WebLogicDomainProfile): Promise<boolean> {
		await this.probeAllDomainPorts();
		const status = this.getServerStatus(target);
		if (status.state === 'stopped' || status.state === 'portInUse') {
			vscode.window.showInformationMessage(
				`WebLogic Server "${target.displayName}" is not running.`
			);
			return false;
		}

		const adminUrl = this.getEffectiveAdminUrl(target);
		const creds = await this.credentialsService.resolveCredentials(target, adminUrl, false);
		if (!creds) {
			return false;
		}

		const managed = this.managedServers.get(target.id);
		if (managed) {
			managed.state = 'stopping';
			this._onDidChange.fire();
		}

		const useRestApi = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<boolean>('useWebLogicRestApi', true);

		this.serverOutputChannel.show(true);
		logLine(
			this.serverOutputChannel,
			`=== Stop ${target.adminServerName} [${target.displayName}] ===`
		);
		logLine(this.serverOutputChannel, `Admin URL: ${adminUrl}`);
		logLine(this.serverOutputChannel, `Username: ${creds.username}`);

		let restClient: WebLogicRestClient | undefined;
		if (useRestApi) {
			restClient = new WebLogicRestClient({
				adminUrl,
				username: creds.username,
				password: creds.password,
			});
			const restRes = await restClient.shutdownServer(target.adminServerName, false);
			if (restRes.isAuthError) {
				await this.onFailure({
					operationLabel: `Graceful stop for "${target.adminServerName}"`,
					domain: target,
					username: creds.username,
					adminUrl,
					exitCode: 1,
					combinedOutput: restRes.message ?? 'Authentication failed',
					outputChannel: this.serverOutputChannel,
				});
				await this.probeAllDomainPorts();
				return false;
			}
			if (restRes.ok) {
				logLine(
					this.serverOutputChannel,
					restRes.alreadyStopping
						? `[WebLogic] (REST) Server "${target.adminServerName}" is already stopping (${restRes.message ?? 'in progress'}); waiting for port ${target.listenPort} to close...`
						: `[WebLogic] (REST) Shutdown accepted for "${target.adminServerName}"; waiting for port ${target.listenPort} to close...`
				);
				const waitRes = await this.waitWithProgress(
					target,
					`Stopping WebLogic Server "${target.adminServerName}"...`,
					20_000
				);
				if (waitRes.closed) {
					return this.finalizeStopped(target);
				}
				if (waitRes.cancelled) {
					logLine(this.serverOutputChannel, `[WARN] [WebLogic] Stop wait cancelled by user.`);
					await this.probeAllDomainPorts();
					return false;
				}
				if (await this.escalateForceShutdown(target, restClient)) {
					return this.finalizeStopped(target);
				}
				logLine(
					this.serverOutputChannel,
					`[WARN] [WebLogic] Server port ${target.listenPort} remained open after REST shutdown/forceShutdown; falling back to stopWebLogic script...`
				);
			} else if (restRes.fallbackToCli) {
				logLine(
					this.serverOutputChannel,
					`[WebLogic] (REST) Shutdown unavailable (${restRes.message ?? 'fallback'}); using stopWebLogic script...`
				);
			} else {
				logLine(
					this.serverOutputChannel,
					`[WARN] [WebLogic] (REST) Shutdown failed (${restRes.message ?? 'unknown'}); checking forceShutdown/CLI fallback...`
				);
				if (await this.escalateForceShutdown(target, restClient)) {
					return this.finalizeStopped(target);
				}
			}
		}

		if (!fs.existsSync(target.stopScriptPath)) {
			vscode.window.showErrorMessage(`Stop script not found: ${target.stopScriptPath}`);
			return false;
		}

		const spec = buildStopWebLogicCommand({
			domain: target,
			adminUrl,
			username: creds.username,
			password: creds.password,
		});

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
							this._onDidLogLine.fire(`[stop] ${masked}`);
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
			return this.finalizeStopped(target);
		}

		if (isServerAlreadyStoppingError(combinedOutput)) {
			logLine(
				this.serverOutputChannel,
				`[WebLogic] WLST reported "${target.adminServerName}" is already stopping; waiting for port ${target.listenPort} to close...`
			);
			const waitRes = await this.waitWithProgress(
				target,
				`Waiting for "${target.adminServerName}" shutdown...`,
				15_000
			);
			if (waitRes.closed) {
				return this.finalizeStopped(target);
			}
			if (!waitRes.cancelled && (await this.escalateForceShutdown(target, restClient))) {
				return this.finalizeStopped(target);
			}
			if (waitRes.cancelled) {
				return false;
			}
		}

		const hasManaged = this.managedServers.has(target.id);
		await this.onFailure({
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
		this.refreshDomainConfigApps(target);
		this.onDomainAppsInvalidated(target.id);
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

	private async waitForPortClosed(
		domain: WebLogicDomainProfile,
		timeoutMs: number,
		token?: vscode.CancellationToken
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (token?.isCancellationRequested) {
				return false;
			}
			const isOpen = await probeTcpPort(domain.connectHost, domain.listenPort);
			if (!isOpen && !this.managedServers.has(domain.id)) {
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
		return false;
	}

	async openAdminConsole(domain?: WebLogicDomainProfile): Promise<void> {
		const target = await this.resolveDomain(domain, false);
		if (!target) {
			return;
		}
		await vscode.env.openExternal(vscode.Uri.parse(target.consoleUrl));
	}

	dispose(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this._onDidChange.dispose();
		this._onDidLogLine.dispose();
		this._onDidStartServerLog.dispose();
		this.serverOutputChannel.dispose();
	}
}
