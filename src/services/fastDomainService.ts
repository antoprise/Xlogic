import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	assertValidWebLogicDomainPath,
	buildFastDomainWlstScript,
	buildWlstRunCommand,
	FAST_DOMAIN_MARKER_FILE,
	resolveWlstExecutable,
	withTempWlstScript,
} from '../core/server/fastDomainBuilder';
import {
	buildWebLogicSecretKey,
	normalizeDomainId,
} from '../core/weblogic/weblogicDomainInspector';
import { maskSensitiveLogLine } from '../core/weblogic/weblogicOutputParser';
import { promptFastDomainWizard } from './fastDomainPrompts';
import { killProcessTree } from './oracleCliSupport';
import { WebLogicServerService } from './weblogicServerService';

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${maskSensitiveLogLine(message)}`);
}

/**
 * Automates creation of a lightweight Basic WebLogic Server Domain via offline WLST
 * and safely clones DataSources (decrypting/re-encrypting passwords in memory) from a source domain.
 */
export class FastDomainService {
	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly secrets: vscode.SecretStorage,
		private readonly weblogicService: WebLogicServerService
	) {}

	async createFastDomain(): Promise<void> {
		const config = vscode.workspace.getConfiguration('jdeveloper');
		const weblogicHome = config.get<string>('weblogicHome', '');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const javaHome = config.get<string>('javaHome', '');

		const wlst = resolveWlstExecutable(weblogicHome, jdeveloperHome);
		if (!wlst.valid || !wlst.executablePath) {
			logLine(this.outputChannel, `[ERROR] [FastDomain] ${wlst.error ?? 'WLST not found.'}`);
			const action = await vscode.window.showErrorMessage(
				wlst.error ?? 'WLST executable not found. Configure Oracle Home or WebLogic Home.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return;
		}

		const wizard = await promptFastDomainWizard(
			this.weblogicService.getDomains(),
			(domain) => this.weblogicService.getDomainDisplayName(domain)
		);
		if (!wizard) {
			return;
		}
		const { sourceDomain, targetDomainDir, listenPort, adminPassword } = wizard;
		assertValidWebLogicDomainPath(targetDomainDir);
		const domainName = path.basename(targetDomainDir) || 'FastDomain';
		const script = buildFastDomainWlstScript({
			domainName,
			targetDomainDir,
			adminServerName: 'DefaultServer',
			listenPort,
			adminUsername: 'weblogic',
			adminPassword,
			javaHome: javaHome.trim() || undefined,
			oracleHome: wlst.oracleHome,
			wlsTemplateJarPath: wlst.wlsTemplateJarPath,
			sourceDomainDir: sourceDomain?.domainHome,
			excludeSystemDataSources: true,
		});

		this.outputChannel.show(true);
		logLine(this.outputChannel, `=== Create Fast Basic Domain: ${domainName} ===`);
		logLine(this.outputChannel, `WLST: ${wlst.executablePath}`);
		logLine(this.outputChannel, `Target: ${targetDomainDir} (port ${listenPort})`);
		logLine(
			this.outputChannel,
			sourceDomain
				? `Source DataSources (read-only): ${sourceDomain.domainHome}`
				: 'Source DataSources: None (empty Basic Domain)'
		);

		const result = await this.executeWlstProvisioning(
			wlst.executablePath,
			script,
			javaHome.trim() || undefined,
			domainName
		);

		if (result.cancelled) {
			logLine(this.outputChannel, '[WARN] [FastDomain] Provisioning cancelled by user.');
			vscode.window.showWarningMessage('Fast Basic Domain creation was cancelled.');
			return;
		}
		if (!result.ok || !fs.existsSync(path.join(targetDomainDir, 'config', 'config.xml'))) {
			const msg = `Failed to create Fast Basic Domain (exit ${result.exitCode ?? 'null'}). Check Output for details.`;
			logLine(this.outputChannel, `[ERROR] [FastDomain] ${msg}`);
			const action = await vscode.window.showErrorMessage(msg, 'Show Output');
			if (action === 'Show Output') {
				this.outputChannel.show(true);
			}
			return;
		}

		this.writeMarkerFile(targetDomainDir, sourceDomain?.domainHome);
		await this.secrets.store(buildWebLogicSecretKey(targetDomainDir), adminPassword);
		await this.weblogicService.registerCustomDomain(targetDomainDir);
		await this.weblogicService.probeAllDomainPorts();

		const targetId = normalizeDomainId(targetDomainDir);
		const createdProfile = this.weblogicService.getDomains().find((d) => d.id === targetId);
		const dsCount = createdProfile?.dataSources.length ?? 0;

		const action = await vscode.window.showInformationMessage(
			`Fast Basic Domain "${domainName}" created (port ${listenPort}, ${dsCount} DataSource(s)).`,
			'Switch Active Domain',
			'Start Server'
		);
		if (action === 'Switch Active Domain' && createdProfile) {
			await this.weblogicService.setActiveDomain(createdProfile);
		} else if (action === 'Start Server' && createdProfile) {
			await this.weblogicService.startServer(createdProfile, { debugMode: false });
		}
	}

	private writeMarkerFile(targetDomainDir: string, sourceDomainHome?: string): void {
		try {
			const payload = {
				createdBy: 'xlogic',
				version: 1,
				clonedFrom: sourceDomainHome ?? null,
				createdAt: new Date().toISOString(),
			};
			fs.writeFileSync(
				path.join(targetDomainDir, FAST_DOMAIN_MARKER_FILE),
				JSON.stringify(payload, null, 2),
				'utf8'
			);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(this.outputChannel, `[WARN] [FastDomain] Could not write marker file: ${message}`);
		}
	}

	private async executeWlstProvisioning(
		wlstPath: string,
		scriptContent: string,
		javaHome: string | undefined,
		domainName: string
	): Promise<{ ok: boolean; cancelled: boolean; exitCode: number | null }> {
		return withTempWlstScript(scriptContent, async (scriptPath) => {
			return vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: `Xlogic: Creating Fast Basic Domain "${domainName}"...`,
					cancellable: true,
				},
				(progress, token) =>
					new Promise<{ ok: boolean; cancelled: boolean; exitCode: number | null }>(
						(resolve) => {
							const spec = buildWlstRunCommand({ wlstPath, scriptPath, javaHome });
							let settled = false;
							let cancelled = false;
							let stdoutBuf = '';
							let stderrBuf = '';

							progress.report({ message: 'Running offline WLST...' });
							const child = spawn(spec.executablePath, spec.args, {
								cwd: spec.cwd,
								env: spec.env,
								shell: false,
								windowsHide: true,
							});

							const finish = (ok: boolean, exitCode: number | null): void => {
								if (settled) {
									return;
								}
								settled = true;
								cancelDisp.dispose();
								resolve({ ok, cancelled, exitCode });
							};

							const cancelDisp = token.onCancellationRequested(() => {
								cancelled = true;
								killProcessTree(child);
								finish(false, null);
							});

							const flush = (chunk: string, buf: string): string => {
								const lines = (buf + chunk).split(/\r?\n/);
								const rem = lines.pop() ?? '';
								for (const line of lines) {
									if (line.trim().length > 0) {
										logLine(this.outputChannel, line);
									}
								}
								return rem;
							};

							child.stdout?.on('data', (c: Buffer) => {
								stdoutBuf = flush(c.toString('utf8'), stdoutBuf);
							});
							child.stderr?.on('data', (c: Buffer) => {
								stderrBuf = flush(c.toString('utf8'), stderrBuf);
							});
							child.on('error', (err) => {
								logLine(this.outputChannel, `[ERROR] [FastDomain] WLST spawn error: ${err.message}`);
								finish(false, 1);
							});
							child.on('close', (code) => {
								if (stdoutBuf.trim()) {
									logLine(this.outputChannel, stdoutBuf.trim());
								}
								if (stderrBuf.trim()) {
									logLine(this.outputChannel, stderrBuf.trim());
								}
								finish(!cancelled && code === 0, code);
							});
						}
					)
			);
		});
	}
}
