import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isIgnorableJvmWarning } from '../core/build/ojmakeOutputParser';
import {
	buildWebLogicDeployerCommand,
	matchesExistingArchiveDeployment,
	matchesExistingExplodedDeployment,
	resolveWebLogicJar,
} from '../core/weblogic/weblogicCommandBuilder';
import {
	extractPreviouslyDeployedVersion,
	extractWebLogicErrorSummary,
	isExistingDeploymentConflictError,
	isWebLogicAuthError,
	maskSensitiveArgs,
	maskSensitiveLogLine,
	parseListAppsOutput,
	parseVersionedAppReference,
	VersionedAppReference,
} from '../core/weblogic/weblogicOutputParser';
import {
	readCurrentDomainApps,
	WebLogicDomainProfile,
} from '../core/weblogic/weblogicDomainInspector';
import { killProcessTree, validateJava8Home } from './oracleCliSupport';
import {
	WebLogicCredentials,
	WebLogicCredentialsService,
	WebLogicFailureNotificationOptions,
} from './weblogicCredentialsService';
import { WebLogicLifecycleService } from './weblogicLifecycleService';

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${maskSensitiveLogLine(message)}`);
}

/**
 * Wraps `weblogic.Deployer` invocations (`-listapps`, `-deploy`, `-redeploy`, `-undeploy`),
 * including `-nostage` exploded deployment, `[Deployer:149082]` auto-recovery, and error classification.
 */
export class WebLogicDeployerService implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;

	private readonly liveAppsByDomain = new Map<string, string[]>();

	constructor(
		private readonly jdevOutputChannel: vscode.OutputChannel,
		private readonly credentialsService: WebLogicCredentialsService,
		private readonly lifecycleService: WebLogicLifecycleService
	) {}

	getLiveDeployedApps(domainId: string): readonly string[] | undefined {
		return this.liveAppsByDomain.get(domainId);
	}

	clearLiveApps(domainId: string): void {
		this.liveAppsByDomain.delete(domainId);
	}

	async listDeployedApps(
		domain?: WebLogicDomainProfile,
		silent = false,
		explicitCreds?: WebLogicCredentials
	): Promise<string[]> {
		const target = await this.lifecycleService.resolveDomain(domain, !silent);
		if (!target) {
			return [];
		}

		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(target);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			if (!silent) {
				vscode.window.showWarningMessage(
					`WebLogic Server "${target.displayName}" is not running (port ${target.listenPort}).`
				);
			}
			return [];
		}

		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(target);
		const creds =
			explicitCreds ??
			(silent
				? await this.credentialsService.getStoredCredentials(target)
				: await this.credentialsService.resolveCredentials(target, adminUrl, false));
		if (!creds) {
			return [];
		}

		const prereqs = await this.resolveDeployerPrereqs(silent);
		if (!prereqs) {
			return [];
		}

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
		const target = await this.lifecycleService.resolveDomain(options.domain, true);
		if (!target) {
			logLine(
				this.jdevOutputChannel,
				'[WARN] [WebLogic] Deploy aborted: no target WebLogic domain selected.'
			);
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
				logLine(
					this.jdevOutputChannel,
					'[WARN] [WebLogic] Deploy cancelled: no archive file selected.'
				);
				return false;
			}
			archivePath = picked[0].fsPath;
		}

		if (!fs.existsSync(archivePath)) {
			logLine(
				this.jdevOutputChannel,
				`[ERROR] [WebLogic] Archive file not found: ${archivePath}`
			);
			vscode.window.showErrorMessage(`Archive file not found: ${archivePath}`);
			return false;
		}

		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(target);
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
				await this.lifecycleService.startServer(target);
			} else if (choice === 'Show Output') {
				this.jdevOutputChannel.show(true);
			}
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(false);
		if (!prereqs) {
			return false;
		}

		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(target);
		const creds = await this.credentialsService.resolveCredentials(target, adminUrl, false);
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

		const appName =
			(options.appName ?? '').trim() ||
			path.basename(archivePath, path.extname(archivePath));
		const liveApps = await this.listDeployedApps(target, true, creds);
		const configApps = readCurrentDomainApps(target.configXmlPath);
		const archiveMatch = matchesExistingArchiveDeployment({
			appName,
			archivePath,
			configApps,
			liveApps,
			domainHome: target.domainHome,
		});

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
		let activeAction: 'deploy' | 'redeploy';
		if (archiveMatch.hasAnyExisting) {
			if (archiveMatch.matches) {
				activeAction = 'redeploy';
			} else {
				const mismatchReason = archiveMatch.reason ?? 'existing deployment mismatch';
				logLine(
					this.jdevOutputChannel,
					`[WebLogic] Switching from -redeploy to clean undeploy + -deploy for "${appName}" (${mismatchReason}).`
				);
				await this.undeployMatchingApp(target, appName, creds, mismatchReason);
				activeAction = 'deploy';
			}
		} else {
			activeAction = options.redeploy === true ? 'redeploy' : 'deploy';
		}

		let result = await runAction(activeAction);

		// One-time scoped auto-recovery when an existing deployment conflict blocks deploy/redeploy
		if (
			result.exitCode !== 0 &&
			!result.cancelled &&
			!result.spawnError &&
			isExistingDeploymentConflictError(result.combinedOutput)
		) {
			const prevVersion = extractPreviouslyDeployedVersion(result.combinedOutput);
			const versionNote = prevVersion ? ` (version "${prevVersion}")` : '';
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Existing deployment conflict detected for "${appName}"${versionNote}; undeploying "${appName}" and retrying clean -deploy once...`
			);
			const recovered = await this.undeployMatchingApp(
				target,
				appName,
				creds,
				'existing deployment conflict auto-recovery',
				{
					extraVersions: prevVersion ? [prevVersion] : undefined,
					forceIfUnlisted: true,
				}
			);
			if (recovered) {
				activeAction = 'deploy';
				result = await runAction('deploy');
			}
		}

		const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

		if (result.cancelled) {
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Deployment of "${appName}" cancelled after ${elapsedSec}s.`
			);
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
							void this.lifecycleService.openAdminConsole(target);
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
		const target = await this.lifecycleService.resolveDomain(domain, true);
		if (!target) {
			return false;
		}

		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(target);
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
		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(target);
		const creds = await this.credentialsService.resolveCredentials(target, adminUrl, false);
		if (!creds) {
			return false;
		}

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
		const target = await this.lifecycleService.resolveDomain(domain, true);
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

		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(target);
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
		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(target);
		const creds = await this.credentialsService.resolveCredentials(target, adminUrl, false);
		if (!creds) {
			return false;
		}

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

	async undeployAppSilent(
		domain: WebLogicDomainProfile,
		appName: string,
		appVersion?: string,
		explicitCreds?: WebLogicCredentials,
		options?: { allVersions?: boolean }
	): Promise<boolean> {
		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(domain);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(true);
		const creds = explicitCreds ?? (await this.credentialsService.getStoredCredentials(domain));
		if (!prereqs || !creds) {
			return false;
		}

		const parsed = parseVersionedAppReference(appName);
		const targetName = parsed.name;
		const targetVersion = appVersion?.trim() || parsed.appVersion;
		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(domain);

		const runUndeployAttempt = async (
			targetServer: string | undefined,
			allVersions: boolean
		) => {
			const spec = buildWebLogicDeployerCommand({
				javaHome: prereqs.javaHome,
				weblogicJarPath: prereqs.weblogicJarPath,
				adminUrl,
				username: creds.username,
				password: creds.password,
				action: 'undeploy',
				appName: targetName,
				appVersion: allVersions ? undefined : targetVersion,
				allVersions,
				targetServer,
				verbose: true,
			});

			const versionNote = allVersions
				? ' (all versions)'
				: targetVersion
					? ` (version "${targetVersion}")`
					: '';
			const scopeNote = targetServer ? ` from ${targetServer}` : ' (untargeted fallback)';
			this.jdevOutputChannel.show(true);
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Undeploying "${targetName}"${versionNote}${scopeNote}...`
			);
			logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);
			return this.runDeployerProcess(spec, true, false);
		};

		const initialAllVersions = options?.allVersions === true;
		let result = await runUndeployAttempt(domain.adminServerName, initialAllVersions);

		if (
			result.exitCode !== 0 &&
			!result.cancelled &&
			!result.spawnError &&
			!isWebLogicAuthError(result.combinedOutput)
		) {
			const summary = extractWebLogicErrorSummary(result.combinedOutput);
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Targeted undeploy of "${targetName}" failed (${summary ?? `exit code ${result.exitCode ?? 'null'}`}); retrying untargeted -undeploy...`
			);
			const retryAllVersions =
				initialAllVersions ||
				(!targetVersion && /\b(?:multi|version)/i.test(result.combinedOutput));
			result = await runUndeployAttempt(undefined, retryAllVersions);
		}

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
						if (!initialAllVersions && targetVersion && ref.appVersion) {
							return ref.appVersion.toLowerCase() !== targetVersion.toLowerCase();
						}
						return false;
					})
				);
				this._onDidChange.fire();
			}
			return true;
		}

		if (!result.cancelled) {
			const summary = extractWebLogicErrorSummary(result.combinedOutput);
			logLine(
				this.jdevOutputChannel,
				`[WARN] [WebLogic] Undeploy of "${targetName}" did not succeed (exit code: ${result.exitCode ?? 'null'}${summary ? `: ${summary}` : ''}).`
			);
		}
		return false;
	}

	private async undeployMatchingApp(
		domain: WebLogicDomainProfile,
		appName: string,
		creds: WebLogicCredentials,
		reason: string,
		options?: { extraVersions?: readonly string[]; forceIfUnlisted?: boolean }
	): Promise<boolean> {
		const lowerApp = appName.trim().toLowerCase();
		const liveApps = await this.listDeployedApps(domain, true, creds);
		const configApps = readCurrentDomainApps(domain.configXmlPath);

		const conflicts = new Map<string, VersionedAppReference>();
		const addCandidate = (rawEntry: string, explicitVer?: string): void => {
			const parsed = parseVersionedAppReference(rawEntry);
			if (parsed.name.toLowerCase() !== lowerApp) {
				return;
			}
			const ver = explicitVer?.trim() || parsed.appVersion;
			const dedupeKey = `${lowerApp}#${(ver ?? '').toLowerCase()}`;
			if (!conflicts.has(dedupeKey)) {
				conflicts.set(dedupeKey, ver ? { name: parsed.name, appVersion: ver } : { name: parsed.name });
			}
		};

		for (const entry of liveApps) {
			addCandidate(entry);
		}
		for (const cfgApp of configApps) {
			addCandidate(cfgApp.name);
		}
		for (const extraVer of options?.extraVersions ?? []) {
			if (extraVer.trim().length > 0) {
				addCandidate(appName, extraVer);
			}
		}

		if (conflicts.size === 0) {
			if (!options?.forceIfUnlisted) {
				return true;
			}
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Attempting fallback undeploy of "${appName}" (${reason})...`
			);
			return this.undeployAppSilent(domain, appName, undefined, creds);
		}

		let anySucceeded = false;
		for (const conflict of conflicts.values()) {
			const versionNote = conflict.appVersion ? ` (version "${conflict.appVersion}")` : '';
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Removing existing deployment "${conflict.name}"${versionNote} (${reason})...`
			);
			const ok = await this.undeployAppSilent(domain, conflict.name, conflict.appVersion, creds);
			if (ok) {
				anySucceeded = true;
			}
		}
		return anySucceeded;
	}

	async undeployMatchingAppBeforeCleanup(
		domain: WebLogicDomainProfile,
		appName: string
	): Promise<boolean> {
		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(domain);
		if (status.state !== 'running' && status.state !== 'runningExternal') {
			return false;
		}
		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(domain);
		const creds = await this.credentialsService.resolveCredentials(domain, adminUrl, false);
		if (!creds) {
			return false;
		}
		return this.undeployMatchingApp(domain, appName, creds, 'pre-cleanup release locks');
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

		await this.lifecycleService.probeAllDomainPorts();
		const status = this.lifecycleService.getServerStatus(target);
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
				await this.lifecycleService.startServer(target);
			} else if (choice === 'Show Output') {
				this.jdevOutputChannel.show(true);
			}
			return false;
		}

		const prereqs = await this.resolveDeployerPrereqs(false);
		if (!prereqs) {
			return false;
		}

		const adminUrl = this.lifecycleService.getEffectiveAdminUrl(target);
		const creds = await this.credentialsService.resolveCredentials(target, adminUrl, false);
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

		const appName = options.appName.trim();
		const liveApps = await this.listDeployedApps(target, true, creds);
		const configApps = readCurrentDomainApps(target.configXmlPath);
		const explodedMatch = matchesExistingExplodedDeployment({
			appName,
			explodedDir: options.explodedDir,
			configApps,
			liveApps,
			domainHome: target.domainHome,
		});

		let effectiveForceCleanDeploy = options.forceCleanDeploy === true;
		if (!effectiveForceCleanDeploy && !explodedMatch.matches) {
			if (explodedMatch.hasAnyExisting) {
				logLine(
					this.jdevOutputChannel,
					`[WebLogic] Switching from -redeploy to clean -deploy -nostage for "${appName}" (${explodedMatch.reason ?? 'existing deployment mismatch'}).`
				);
			}
			effectiveForceCleanDeploy = true;
		}

		if (effectiveForceCleanDeploy && explodedMatch.hasAnyExisting) {
			await this.undeployMatchingApp(
				target,
				appName,
				creds,
				explodedMatch.reason ?? 'clean exploded deploy'
			);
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
				nostage: action === 'deploy',
				verbose: true,
			});

			this.jdevOutputChannel.show(true);
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] ${action === 'redeploy' ? 'Fast Redeploying' : 'Deploying Exploded (-nostage)'} ${options.explodedDir} as "${appName}" to ${target.adminServerName} (${adminUrl})...`
			);
			logLine(this.jdevOutputChannel, `Arguments: ${maskSensitiveArgs(spec.args).join(' ')}`);
			return this.runDeployerProcess(spec, true, false);
		};

		const startTime = Date.now();
		let activeAction: 'deploy' | 'redeploy' = effectiveForceCleanDeploy ? 'deploy' : 'redeploy';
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

		// One-time scoped auto-recovery when an existing deployment conflict blocks deploy/redeploy
		if (
			result.exitCode !== 0 &&
			!result.cancelled &&
			!result.spawnError &&
			isExistingDeploymentConflictError(result.combinedOutput)
		) {
			const prevVersion = extractPreviouslyDeployedVersion(result.combinedOutput);
			const versionNote = prevVersion ? ` (version "${prevVersion}")` : '';
			logLine(
				this.jdevOutputChannel,
				`[WebLogic] Existing deployment conflict detected for "${appName}"${versionNote}; undeploying "${appName}" and retrying clean -deploy -nostage once...`
			);
			const recovered = await this.undeployMatchingApp(
				target,
				appName,
				creds,
				'existing deployment conflict auto-recovery',
				{
					extraVersions: prevVersion ? [prevVersion] : undefined,
					forceIfUnlisted: true,
				}
			);
			if (recovered) {
				activeAction = 'deploy';
				result = await runExplodedAction('deploy');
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
						void this.lifecycleService.openAdminConsole(target);
					} else if (clicked === 'Show Output') {
						this.jdevOutputChannel.show(true);
					}
				});
		}
		return true;
	}

	async notifyWebLogicFailure(options: WebLogicFailureNotificationOptions): Promise<void> {
		const summary = extractWebLogicErrorSummary(options.combinedOutput);
		const isAuthFailure = isWebLogicAuthError(options.combinedOutput);
		const extra = options.extraActions ?? [];

		if (summary) {
			logLine(options.outputChannel, `[ERROR] [WebLogic] ${summary}`);
		}

		if (isAuthFailure) {
			await this.credentialsService.clearCredentials(options.domain, true);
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
				await this.credentialsService.setCredentials(options.domain, options.adminUrl);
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
		this._onDidChange.dispose();
	}
}
