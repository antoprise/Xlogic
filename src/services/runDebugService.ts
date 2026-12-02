import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveExpectedArchivePath } from '../core/deploy/ojdeployCommandBuilder';
import {
	isJdtOutputFreshForWorkspace,
	resolvePreferredClassOutputDir,
	syncClassOutputDirectory,
} from '../core/weblogic/classSyncHelper';
import {
	assembleDirectExplodedDeploymentAsync,
	checkDirectAssemblyEligibility,
} from '../core/weblogic/directExplodedAssembler';
import {
	ExplodedDeploymentMetadata,
	getExplodedAppDir,
	hasJavaFilesModifiedSince,
	prepareExplodedDeployment,
	readExplodedMetadata,
	removeDirectoryWithRetry,
	syncDirectoryChangedFiles,
	writeExplodedMetadata,
} from '../core/weblogic/explodedDeployBuilder';
import {
	buildTargetWebUrl,
	isSupportedWebFile,
	resolveWebRunTarget,
	WebRunProfileCandidate,
} from '../core/weblogic/webRunTargetResolver';
import { shouldSkipRedundantExplodedDeploy } from '../core/weblogic/weblogicEditLockHelper';
import {
	matchesExistingExplodedDeployment,
	parseVersionedAppReference,
} from '../core/weblogic/weblogicCommandBuilder';
import {
	readCurrentDomainApps,
	WebLogicDomainProfile,
} from '../core/weblogic/weblogicDomainInspector';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import { BuildService } from './buildService';
import { DeploymentService } from './deploymentService';
import {
	LiveClassSyncService,
	workspaceHasJavaCompileErrors,
} from './liveClassSyncService';
import { LiveWebSyncService } from './liveWebSyncService';
import { PreFlightGuardService } from './preFlightGuardService';
import { WebLogicServerService } from './weblogicServerService';

export interface RunOnWebLogicOptions {
	debugMode?: boolean;
	noCompile?: boolean;
}

interface StoredDefaultRunProfile {
	scope: 'application' | 'project';
	profileName: string;
}

const DEFAULT_PROFILE_STATE_PREFIX = 'jdeveloper.defaultRunProfile.';
const JAVA_DEBUG_EXTENSION_ID = 'vscjava.vscode-java-debug';
const SERVER_START_TIMEOUT_MS = 180_000;
const DEBUG_PORT_WAIT_TIMEOUT_MS = 15_000;

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RunDebugService {
	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly workspaceState: vscode.Memento,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly buildService: BuildService,
		private readonly deploymentService: DeploymentService,
		private readonly weblogicService: WebLogicServerService,
		private readonly liveWebSyncService: LiveWebSyncService,
		private readonly liveClassSyncService: LiveClassSyncService,
		private readonly preFlightGuard?: PreFlightGuardService
	) {}

	async runOnWebLogic(
		fileUri?: vscode.Uri,
		options?: RunOnWebLogicOptions
	): Promise<boolean> {
		const targetUri = fileUri ?? vscode.window.activeTextEditor?.document.uri;
		if (!targetUri || targetUri.scheme !== 'file') {
			vscode.window.showWarningMessage(
				'Open or right-click a JSP/HTML file inside a JDeveloper web project first.'
			);
			return false;
		}

		const filePath = targetUri.fsPath;
		if (!isSupportedWebFile(filePath)) {
			vscode.window.showWarningMessage(
				`"${path.basename(filePath)}" is not a supported web page (.jsp, .jspx, .html, .xhtml).`
			);
			return false;
		}

		const workspaces = this.discoveryService.getWorkspaces();
		const resolved = resolveWebRunTarget(filePath, workspaces);
		if (!resolved) {
			const msg = `"${path.basename(filePath)}" is not inside a JDeveloper project's web content directory (e.g., public_html/).`;
			logLine(this.outputChannel, `[WARN] [Run] ${msg}`);
			vscode.window.showWarningMessage(msg);
			return false;
		}

		if (resolved.candidates.length === 0) {
			const msg = `No EAR or WAR deployment profile was found for project "${resolved.project.name}" in "${resolved.workspace.name}".`;
			logLine(this.outputChannel, `[WARN] [Run] ${msg}`);
			vscode.window.showWarningMessage(msg);
			return false;
		}

		const candidate = await this.resolveProfileCandidate(
			resolved.workspace.filePath,
			resolved.project.name,
			resolved.candidates,
			false
		);
		if (!candidate) {
			logLine(this.outputChannel, '[WARN] [Run] Cancelled: no deployment profile selected.');
			return false;
		}

		const domain = await this.weblogicService.resolveDomainForAction(undefined, true);
		if (!domain) {
			logLine(this.outputChannel, '[WARN] [Run] Aborted: no WebLogic domain selected.');
			return false;
		}

		const debugPort = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<number>('weblogicDebugPort', 8453);
		let shouldAttachDebugger = options?.debugMode === true;

		this.outputChannel.show(true);
		logLine(
			this.outputChannel,
			`[Run] Target file: ${resolved.relativeWebPath} (${resolved.project.name}) | Profile: ${candidate.label} | Mode: ${shouldAttachDebugger ? `Debug (:${debugPort})` : options?.noCompile ? 'Run (No Compile)' : 'Run'}`
		);

		const serverReady = await this.ensureServerReady(domain, shouldAttachDebugger, debugPort);
		if (!serverReady.ready) {
			return false;
		}
		shouldAttachDebugger = serverReady.attachDebugger;

		const fastDevMode = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<boolean>('fastDevMode', true);
		const preFlightApp = candidate.profile.enterpriseAppName || candidate.profile.name;
		if (fastDevMode && this.preFlightGuard && !(await this.preFlightGuard.checkBeforeDeploy(domain, preFlightApp, candidate.workspace))) {
			return false;
		}

		const deployed = fastDevMode
			? await this.deployFastDevMode(domain, candidate, {
					noCompile: options?.noCompile === true,
				})
			: await this.weblogicService.packageAndDeployToWebLogic({
					domain,
					workspace: candidate.workspace,
					project: candidate.project,
					profile: candidate.profile,
					noCompile: options?.noCompile === true,
					suppressSuccessNotification: true,
				});
		if (!deployed) {
			logLine(
				this.outputChannel,
				`[WARN] [Run] Stopped before opening browser because packaging or WebLogic deployment did not succeed.`
			);
			return false;
		}

		if (shouldAttachDebugger) {
			await this.attachDebugger(domain, {
				workspaceRootDir: resolved.workspace.rootDir,
				waitForPort: true,
			});
		}

		const targetUrl = buildTargetWebUrl(
			domain.connectHost,
			domain.listenPort,
			candidate.contextRoot,
			resolved.relativeWebPath
		);
		logLine(this.outputChannel, `[Run] Opening browser: ${targetUrl}`);
		await vscode.env.openExternal(vscode.Uri.parse(targetUrl));

		const actionLabel = shouldAttachDebugger ? 'Debugging' : 'Running';
		void vscode.window
			.showInformationMessage(
				`${actionLabel} "${candidate.profile.name}" → ${targetUrl}`,
				'Copy URL',
				'Change Default Profile'
			)
			.then((clicked) => {
				if (clicked === 'Copy URL') {
					void vscode.env.clipboard.writeText(targetUrl);
				} else if (clicked === 'Change Default Profile') {
					void this.selectDefaultRunProfile(targetUri);
				}
			});

		return true;
	}

	async attachDebugger(
		explicitDomain?: WebLogicDomainProfile,
		options?: { workspaceRootDir?: string; waitForPort?: boolean }
	): Promise<boolean> {
		if (!vscode.extensions.getExtension(JAVA_DEBUG_EXTENSION_ID)) {
			const msg = `Extension "${JAVA_DEBUG_EXTENSION_ID}" (Debugger for Java) is required for remote Java debugging.`;
			logLine(this.outputChannel, `[WARN] [Debug] ${msg}`);
			void vscode.window
				.showWarningMessage(msg, 'Search Extensions')
				.then((clicked) => {
					if (clicked === 'Search Extensions') {
						void vscode.commands.executeCommand(
							'workbench.extensions.search',
							JAVA_DEBUG_EXTENSION_ID
						);
					}
				});
			return false;
		}

		const domain = await this.weblogicService.resolveDomainForAction(explicitDomain, true);
		if (!domain) {
			logLine(this.outputChannel, '[WARN] [Debug] Attach aborted: no WebLogic domain selected.');
			return false;
		}

		const debugPort = vscode.workspace
			.getConfiguration('jdeveloper')
			.get<number>('weblogicDebugPort', 8453);

		logLine(
			this.outputChannel,
			`[Debug] Checking JDWP debug port ${domain.connectHost}:${debugPort}...`
		);

		const portReady = options?.waitForPort
			? await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Waiting for WebLogic JDWP debug port ${debugPort}...`,
						cancellable: true,
					},
					(_progress, token) =>
						this.weblogicService.waitForTcpPort(
							domain.connectHost,
							debugPort,
							DEBUG_PORT_WAIT_TIMEOUT_MS,
							token
						)
				)
			: await this.weblogicService.isTcpPortOpen(domain.connectHost, debugPort);

		if (!portReady) {
			const msg = `WebLogic JDWP debug port ${domain.connectHost}:${debugPort} is not open. Start WebLogic in Debug Mode first.`;
			logLine(this.outputChannel, `[WARN] [Debug] ${msg}`);
			const status = this.weblogicService.getServerStatus(domain);
			const buttons =
				status.state === 'stopped' ? ['Start in Debug Mode', 'Show Output'] : ['Show Output'];
			void vscode.window.showWarningMessage(msg, ...buttons).then((clicked) => {
				if (clicked === 'Start in Debug Mode') {
					void this.weblogicService.startServer(domain, { debugMode: true });
				} else if (clicked === 'Show Output') {
					this.outputChannel.show(true);
				}
			});
			return false;
		}

		const workspaceFolder =
			(options?.workspaceRootDir
				? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(options.workspaceRootDir))
				: undefined) ?? vscode.workspace.workspaceFolders?.[0];

		const debugConfig: vscode.DebugConfiguration = {
			type: 'java',
			name: `Attach to WebLogic (${domain.adminServerName}:${debugPort})`,
			request: 'attach',
			hostName: domain.connectHost,
			port: debugPort,
		};

		logLine(
			this.outputChannel,
			`[Debug] Attaching Java Debugger to ${domain.connectHost}:${debugPort}...`
		);
		const started = await vscode.debug.startDebugging(workspaceFolder, debugConfig);
		if (!started) {
			logLine(
				this.outputChannel,
				`[WARN] [Debug] VS Code could not start the Java attach debug session on ${domain.connectHost}:${debugPort}.`
			);
			return false;
		}

		logLine(
			this.outputChannel,
			`[Debug] Java Debugger attached to ${domain.connectHost}:${debugPort}.`
		);
		return true;
	}

	async rebuildExplodedApp(fileUri?: vscode.Uri): Promise<boolean> {
		const activeSession = this.liveWebSyncService.getActiveSession();
		let domain: WebLogicDomainProfile | undefined = activeSession?.domain;
		let candidate: WebRunProfileCandidate | undefined;

		if (activeSession) {
			const workspaces = this.discoveryService.getWorkspaces();
			const matchedWs = workspaces.find(
				(ws) =>
					normalizePathKey(ws.filePath) ===
					normalizePathKey(activeSession.metadata.workspaceFilePath)
			);
			if (matchedWs) {
				const matchedProfile =
					matchedWs.deploymentProfiles.find(
						(p) =>
							p.scope === activeSession.metadata.profileScope &&
							p.name === activeSession.metadata.profileName
					) ??
					matchedWs.projects
						.flatMap((proj) => proj.deploymentProfiles)
						.find(
							(p) =>
								p.scope === activeSession.metadata.profileScope &&
								p.name === activeSession.metadata.profileName
						);
				if (matchedProfile) {
					const matchedProject =
						matchedProfile.scope === 'project'
							? matchedWs.projects.find((p) => p.name === matchedProfile.ownerProject)
							: undefined;
					candidate = {
						workspace: matchedWs,
						project: matchedProject,
						profile: matchedProfile,
						contextRoot: activeSession.metadata.webModules[0]?.contextRoot ?? matchedProfile.name,
						label: matchedProfile.name,
					};
				}
			}
		}

		if (!candidate) {
			const targetUri = fileUri ?? vscode.window.activeTextEditor?.document.uri;
			const workspaces = this.discoveryService.getWorkspaces();
			if (targetUri && targetUri.scheme === 'file') {
				const resolved = resolveWebRunTarget(targetUri.fsPath, workspaces);
				if (resolved && resolved.candidates.length > 0) {
					candidate = await this.resolveProfileCandidate(
						resolved.workspace.filePath,
						resolved.project.name,
						resolved.candidates,
						false
					);
				}
			}
			if (!candidate && workspaces.length > 0) {
				const ws = workspaces[0];
				const appProf =
					ws.deploymentProfiles.find((p) => p.profileType === 'ear') ??
					ws.deploymentProfiles[0];
				if (appProf) {
					candidate = {
						workspace: ws,
						profile: appProf,
						contextRoot: appProf.name,
						label: appProf.name,
					};
				}
			}
		}

		if (!candidate) {
			vscode.window.showInformationMessage(
				'No active JDeveloper exploded deployment or EAR/WAR profile was found to rebuild.'
			);
			return false;
		}

		domain = await this.weblogicService.resolveDomainForAction(domain, true);
		if (!domain) {
			return false;
		}

		const serverReady = await this.ensureServerReady(domain, false, 8453);
		if (!serverReady.ready) {
			return false;
		}

		this.outputChannel.show(true);
		logLine(
			this.outputChannel,
			`[FastDev] Rebuilding exploded deployment for "${candidate.profile.name}"...`
		);
		return this.bootstrapExplodedDeployment(domain, candidate, {
			noCompile: false,
			isInPlaceRebuild: true,
		});
	}

	private async deployFastDevMode(
		domain: WebLogicDomainProfile,
		candidate: WebRunProfileCandidate,
		options: { noCompile: boolean }
	): Promise<boolean> {
		const explodedDir = getExplodedAppDir(candidate.workspace.rootDir, candidate.profile.name);
		const existingMeta = readExplodedMetadata(explodedDir);

		const queriedApps = await this.weblogicService.listDeployedApps(domain, true);
		const knownApps =
			queriedApps.length > 0
				? queriedApps
				: (this.weblogicService.getLiveDeployedApps(domain.id) ?? []);
		const liveAppDetails = this.weblogicService.getLiveDeployedAppDetails(domain.id);
		const configApps = readCurrentDomainApps(domain.configXmlPath);
		const targetAppName = existingMeta?.appName ?? candidate.profile.enterpriseAppName ?? candidate.profile.name;
		const explodedMatch = existingMeta
			? matchesExistingExplodedDeployment({
					appName: existingMeta.appName,
					explodedDir,
					configApps,
					liveApps: knownApps,
					domainHome: domain.domainHome,
				})
			: undefined;
		const hasExistingMetadata = existingMeta !== undefined && fs.existsSync(explodedDir);
		const skipCheck = shouldSkipRedundantExplodedDeploy({
			appName: targetAppName,
			explodedDir,
			configApps,
			liveApps: knownApps,
			liveAppDetails,
			domainHome: domain.domainHome,
			hasExistingMetadata,
		});

		const alreadyExplodedDeployed =
			hasExistingMetadata &&
			(skipCheck.skip ||
				(existingMeta.domainId === domain.id &&
					explodedMatch?.matches === true &&
					this.liveWebSyncService.isSessionActive(explodedDir, domain.id)));

		if (!alreadyExplodedDeployed) {
			if (existingMeta && explodedMatch?.hasAnyExisting && !explodedMatch.matches) {
				logLine(
					this.outputChannel,
					`[FastDev] Existing deployment "${existingMeta.appName}" does not match exploded directory (${explodedMatch.reason ?? 'mismatch'}); switching to clean exploded deploy.`
				);
			}
			return this.bootstrapExplodedDeployment(domain, candidate, options);
		}
		existingMeta.domainId = domain.id;

		const fastStart = Date.now();
		let totalCopiedWeb = 0;
		const changedDescriptors: string[] = [];

		for (const mod of existingMeta.webModules) {
			const syncRes = syncDirectoryChangedFiles(mod.sourceWebRootDir, mod.explodedWarDir, {
				mode: 'web',
				contextRoot: mod.contextRoot,
			});
			totalCopiedWeb += syncRes.copiedFiles.length;
			for (const desc of syncRes.descriptorFiles) {
				changedDescriptors.push(`${mod.projectName}/${desc}`);
			}
		}

		const liveClassSyncEnabled = this.liveClassSyncService.isEnabled();
		const javaChanged =
			!options.noCompile &&
			(hasJavaFilesModifiedSince(candidate.workspace, existingMeta.lastJavaSyncAt) ||
				this.liveClassSyncService.hasPendingRedeploy());

		if (javaChanged) {
			let usedJdtClasses = false;
			if (liveClassSyncEnabled && !workspaceHasJavaCompileErrors(candidate.workspace)) {
				let jdtStatus = isJdtOutputFreshForWorkspace(candidate.workspace);
				if (!jdtStatus.fresh) {
					await delay(600);
					jdtStatus = isJdtOutputFreshForWorkspace(candidate.workspace);
				}
				if (jdtStatus.fresh) {
					usedJdtClasses = true;
					logLine(
						this.outputChannel,
						'[FastDev] Using fresh redhat.java .class output (.jdev-vscode/bin); skipped ojmake64.'
					);
				}
			}

			if (!usedJdtClasses) {
				logLine(
					this.outputChannel,
					`[FastDev] Java source modifications detected; running incremental ojmake64 build...`
				);
				const built = await this.buildService.runBuild({
					workspace: candidate.workspace,
					action: 'make',
				});
				if (!built) {
					return false;
				}
			}

			let syncedClasses = 0;
			let removedClasses = 0;
			for (const mod of existingMeta.classModules) {
				const proj = candidate.workspace.projects.find((p) => p.name === mod.projectName);
				const srcDir = proj
					? (resolvePreferredClassOutputDir(proj, usedJdtClasses)?.dir ?? mod.sourceClassesDir)
					: mod.sourceClassesDir;
				const clsRes = syncClassOutputDirectory(srcDir, mod.explodedClassesDir, {
					isEjbModule: mod.isEjbModule === true,
					pruneStale: true,
				});
				syncedClasses += clsRes.copiedFiles.length;
				removedClasses += clsRes.removedFiles.length;
			}
			existingMeta.lastJavaSyncAt = Date.now();
			logLine(
				this.outputChannel,
				`[FastDev] Synced ${syncedClasses} compiled class/resource file(s) and ${totalCopiedWeb} web file(s).`
			);

			if (syncedClasses > 0 || removedClasses > 0 || changedDescriptors.length > 0) {
				const redeployed = await this.weblogicService.deployExplodedToWebLogic({
					domain,
					explodedDir,
					appName: existingMeta.appName,
					forceCleanDeploy: false,
					suppressSuccessNotification: true,
				});
				if (!redeployed) {
					return false;
				}
			} else {
				const elapsedMs = Date.now() - fastStart;
				logLine(
					this.outputChannel,
					`[FastDev] Fast re-run ready in ${elapsedMs}ms (no compiled class changes; skipped WebLogic redeploy).`
				);
			}
			this.liveClassSyncService.clearPendingRedeploy();
		} else if (changedDescriptors.length > 0) {
			logLine(
				this.outputChannel,
				`[FastDev] Descriptor(s) updated (${changedDescriptors.join(', ')}); running fast -redeploy -nostage...`
			);
			const redeployed = await this.weblogicService.deployExplodedToWebLogic({
				domain,
				explodedDir,
				appName: existingMeta.appName,
				forceCleanDeploy: false,
				suppressSuccessNotification: true,
			});
			if (!redeployed) {
				return false;
			}
		} else {
			const elapsedMs = Date.now() - fastStart;
			logLine(
				this.outputChannel,
				`[FastDev] Fast re-run ready in ${elapsedMs}ms (synced ${totalCopiedWeb} modified web file(s); skipped ojdeploy64 & weblogic.Deployer).`
			);
		}

		existingMeta.lastWebSyncAt = Date.now();
		writeExplodedMetadata(existingMeta);
		if (!this.liveWebSyncService.isSessionActive(explodedDir, domain.id)) {
			this.liveWebSyncService.activateSession(existingMeta, domain, () =>
				this.redeployExplodedSession(existingMeta, domain)
			);
			this.liveClassSyncService.activateSession(existingMeta, candidate.workspace, () =>
				this.redeployExplodedSession(existingMeta, domain)
			);
		}
		return true;
	}

	private async bootstrapExplodedDeployment(
		domain: WebLogicDomainProfile,
		candidate: WebRunProfileCandidate,
		options: { noCompile: boolean; isInPlaceRebuild?: boolean }
	): Promise<boolean> {
		const explodedDir = getExplodedAppDir(candidate.workspace.rootDir, candidate.profile.name);
		const config = vscode.workspace.getConfiguration('jdeveloper');
		const directAssemblyEnabled = config.get<boolean>('directExplodedAssembly', true);
		const liveClassSyncEnabled = this.liveClassSyncService.isEnabled();
		const enableFastSwap = config.get<boolean>('weblogicFastSwap', false);
		const targetAppName = candidate.profile.enterpriseAppName || candidate.profile.name;

		if (directAssemblyEnabled) {
			let preferJdtForAssembly = liveClassSyncEnabled;
			let ranOjmakeBuild = false;
			if (!options.noCompile) {
				if (preferJdtForAssembly && workspaceHasJavaCompileErrors(candidate.workspace)) {
					preferJdtForAssembly = false;
				}
				if (preferJdtForAssembly) {
					let jdtStatus = isJdtOutputFreshForWorkspace(candidate.workspace);
					if (!jdtStatus.fresh) {
						await delay(500);
						jdtStatus = isJdtOutputFreshForWorkspace(candidate.workspace);
					}
					if (jdtStatus.staleOjmakeProjects.length > 0) {
						logLine(
							this.outputChannel,
							`[FastDev] Running ojmake64 for project(s) requiring ojmake output (${jdtStatus.staleOjmakeProjects.join(', ')})...`
						);
						const built = await this.buildService.runBuild({
							workspace: candidate.workspace,
							action: 'make',
						});
						if (!built) {
							return false;
						}
						ranOjmakeBuild = true;
					} else if (!jdtStatus.fresh) {
						preferJdtForAssembly = false;
					}
				}
			}
			if (!options.noCompile && !preferJdtForAssembly && !ranOjmakeBuild) {
				logLine(
					this.outputChannel,
					`[FastDev] Running incremental ojmake64 build before direct exploded assembly...`
				);
				const built = await this.buildService.runBuild({
					workspace: candidate.workspace,
					action: 'make',
				});
				if (!built) {
					return false;
				}
			}

			const eligibility = checkDirectAssemblyEligibility(
				candidate.workspace,
				candidate.profile,
				candidate.project,
				preferJdtForAssembly
			);

			if (eligibility.eligible) {
				for (const warn of eligibility.warnings ?? []) {
					logLine(this.outputChannel, `[WARN] [FastDev] ${warn}`);
				}
				this.liveWebSyncService.stopSession();
				this.liveClassSyncService.stopSession();

				const knownApps = await this.weblogicService.listDeployedApps(domain, true);
				const configApps = readCurrentDomainApps(domain.configXmlPath);
				const lowerTarget = targetAppName.toLowerCase();
				const alreadyDeployedUnversioned = knownApps.some(
					(entry) =>
						parseVersionedAppReference(entry).name.toLowerCase() === lowerTarget &&
						!parseVersionedAppReference(entry).appVersion
				);
				const explodedMatch = matchesExistingExplodedDeployment({
					appName: targetAppName,
					explodedDir,
					configApps,
					liveApps: knownApps,
					domainHome: domain.domainHome,
				});
				const useInPlaceRedeploy =
					options.isInPlaceRebuild === true &&
					alreadyDeployedUnversioned &&
					explodedMatch.matches &&
					fs.existsSync(explodedDir);
				if (options.isInPlaceRebuild === true && alreadyDeployedUnversioned && !explodedMatch.matches) {
					logLine(
						this.outputChannel,
						`[FastDev] Skipping in-place -redeploy for "${targetAppName}" (${explodedMatch.reason ?? 'existing deployment mismatch'}); switching to clean undeploy + -deploy -nostage.`
					);
				}

				const startAssemblyAt = Date.now();
				const directResult = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Assembling exploded deployment for "${candidate.profile.name}"...`,
						cancellable: false,
					},
					async () =>
						assembleDirectExplodedDeploymentAsync({
							explodedDir,
							workspace: candidate.workspace,
							profile: candidate.profile,
							project: candidate.project,
							domainId: domain.id,
							preferJdtClasses: preferJdtForAssembly,
							enableFastSwap,
						})
				);

				const assemblyMs = Date.now() - startAssemblyAt;
				logLine(
					this.outputChannel,
					`[FastDev] Direct exploded assembly ready in ${assemblyMs}ms (web copied=${directResult.copiedWebFiles}, classes copied=${directResult.copiedClassFiles}, removed=${directResult.removedClassFiles}, JARs copied=${directResult.copiedJars}, skipped=${directResult.skippedJars}).`
				);
				if (directResult.classErrors.length > 0) {
					logLine(
						this.outputChannel,
						`[WARN] [FastDev] ${directResult.classErrors.length} class sync warning(s): ${directResult.classErrors[0]}`
					);
				}

				const deployed = await this.weblogicService.deployExplodedToWebLogic({
					domain,
					explodedDir: directResult.metadata.explodedDir,
					appName: directResult.metadata.appName,
					forceCleanDeploy: !useInPlaceRedeploy,
					suppressSuccessNotification: true,
				});
				if (!deployed) {
					return false;
				}

				this.liveWebSyncService.activateSession(directResult.metadata, domain, () =>
					this.redeployExplodedSession(directResult.metadata, domain)
				);
				this.liveClassSyncService.activateSession(
					directResult.metadata,
					candidate.workspace,
					() => this.redeployExplodedSession(directResult.metadata, domain)
				);
				return true;
			}

			logLine(
				this.outputChannel,
				`[FastDev] Direct exploded assembly skipped (${eligibility.reason ?? 'ineligible'}); falling back to ojdeploy64 packaging.`
			);
		}

		const archivePath = resolveExpectedArchivePath(
			candidate.workspace,
			candidate.profile,
			candidate.project
		);
		if (!archivePath) {
			vscode.window.showErrorMessage(
				`Deployment profile "${candidate.profile.name}" does not declare an output archive path.`
			);
			return false;
		}

		const archiveExists = fs.existsSync(archivePath);
		if (!options.noCompile || !archiveExists) {
			const packaged = await this.deploymentService.deployProfile({
				workspace: candidate.workspace,
				project: candidate.project,
				profile: candidate.profile,
				mode: options.noCompile ? 'deployNoCompile' : 'deploy',
				suppressSuccessNotification: true,
			});
			if (!packaged) {
				return false;
			}
		} else {
			logLine(
				this.outputChannel,
				`[FastDev] Using existing archive for exploded bootstrap: ${archivePath}`
			);
		}

		if (!fs.existsSync(archivePath)) {
			const msg = `Archive not found for exploded extraction: ${archivePath}`;
			logLine(this.outputChannel, `[ERROR] [FastDev] ${msg}`);
			vscode.window.showErrorMessage(msg);
			return false;
		}

		this.liveWebSyncService.stopSession();
		this.liveClassSyncService.stopSession();

		if (fs.existsSync(explodedDir)) {
			// Undeploy running app (including versioned entries) first so Windows releases JAR locks
			await this.weblogicService.undeployMatchingAppBeforeCleanup(domain, targetAppName);

			const cleanup = await removeDirectoryWithRetry(explodedDir, 3, 600);
			if (!cleanup.removed) {
				const lockMsg = `Cannot replace exploded directory "${explodedDir}" because a file is locked by WebLogic (${cleanup.lockedError ?? 'EBUSY'}). Stop WebLogic Server and try again.`;
				logLine(this.outputChannel, `[ERROR] [FastDev] ${lockMsg}`);
				void vscode.window
					.showErrorMessage(lockMsg, 'Stop WebLogic Server', 'Show Output')
					.then((clicked) => {
						if (clicked === 'Stop WebLogic Server') {
							void this.weblogicService.stopServer(domain);
						} else if (clicked === 'Show Output') {
							this.outputChannel.show(true);
						}
					});
				return false;
			}
		}

		let metadata: ExplodedDeploymentMetadata;
		try {
			metadata = await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: `Extracting exploded archive for "${candidate.profile.name}"...`,
					cancellable: false,
				},
				async () =>
					prepareExplodedDeployment({
						archivePath,
						explodedDir,
						workspace: candidate.workspace,
						profile: candidate.profile,
						project: candidate.project,
						domainId: domain.id,
						enableFastSwap,
					})
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(
				this.outputChannel,
				`[ERROR] [FastDev] Failed to prepare exploded directory: ${message}`
			);
			vscode.window.showErrorMessage(`Failed to prepare exploded directory: ${message}`);
			return false;
		}

		logLine(
			this.outputChannel,
			`[FastDev] Exploded directory ready at ${metadata.explodedDir} (${metadata.webModules.length} web module(s), ${metadata.classModules.length} class module(s)).`
		);

		const deployed = await this.weblogicService.deployExplodedToWebLogic({
			domain,
			explodedDir: metadata.explodedDir,
			appName: metadata.appName,
			forceCleanDeploy: true,
			suppressSuccessNotification: true,
		});
		if (!deployed) {
			return false;
		}

		this.liveWebSyncService.activateSession(metadata, domain, () =>
			this.redeployExplodedSession(metadata, domain)
		);
		this.liveClassSyncService.activateSession(metadata, candidate.workspace, () =>
			this.redeployExplodedSession(metadata, domain)
		);
		return true;
	}

	private async redeployExplodedSession(
		metadata: ExplodedDeploymentMetadata,
		domain: WebLogicDomainProfile
	): Promise<boolean> {
		const ok = await this.weblogicService.deployExplodedToWebLogic({
			domain,
			explodedDir: metadata.explodedDir,
			appName: metadata.appName,
			forceCleanDeploy: false,
			suppressSuccessNotification: false,
		});
		if (ok) {
			metadata.lastJavaSyncAt = Date.now();
			writeExplodedMetadata(metadata);
			this.liveClassSyncService.clearPendingRedeploy();
		}
		return ok;
	}

	async selectDefaultRunProfile(fileUri?: vscode.Uri): Promise<void> {
		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			vscode.window.showInformationMessage('No JDeveloper application is currently loaded.');
			return;
		}

		const targetUri = fileUri ?? vscode.window.activeTextEditor?.document.uri;
		if (targetUri && targetUri.scheme === 'file') {
			const resolved = resolveWebRunTarget(targetUri.fsPath, workspaces);
			if (resolved && resolved.candidates.length > 0) {
				const picked = await this.resolveProfileCandidate(
					resolved.workspace.filePath,
					resolved.project.name,
					resolved.candidates,
					true
				);
				if (picked) {
					vscode.window.showInformationMessage(
						`Default Run profile for "${resolved.project.name}" set to "${picked.label}".`
					);
				}
				return;
			}
		}

		// Fallback when invoked from Command Palette without an active JSP editor
		const allWebProjects: Array<{
			workspaceFilePath: string;
			workspaceName: string;
			projectName: string;
			candidates: WebRunProfileCandidate[];
		}> = [];

		for (const ws of workspaces) {
			for (const proj of ws.projects) {
				const webRoot = proj.webContentPaths[0] ?? 'public_html';
				const probeFile = path.join(proj.rootDir, webRoot, 'index.jsp');
				const res = resolveWebRunTarget(probeFile, [ws], { checkFileSystem: true });
				if (res && res.candidates.length > 0) {
					allWebProjects.push({
						workspaceFilePath: ws.filePath,
						workspaceName: ws.name,
						projectName: proj.name,
						candidates: res.candidates,
					});
				}
			}
		}

		if (allWebProjects.length === 0) {
			vscode.window.showInformationMessage(
				'No web projects with EAR/WAR deployment profiles were found.'
			);
			return;
		}

		let chosenProject = allWebProjects[0];
		if (allWebProjects.length > 1) {
			const pickedProj = await vscode.window.showQuickPick(
				allWebProjects.map((entry) => ({
					label: `${entry.projectName} (${entry.workspaceName})`,
					description: `${entry.candidates.length} profile(s)`,
					entry,
				})),
				{ placeHolder: 'Select web project to configure default Run profile' }
			);
			if (!pickedProj) {
				return;
			}
			chosenProject = pickedProj.entry;
		}

		const picked = await this.resolveProfileCandidate(
			chosenProject.workspaceFilePath,
			chosenProject.projectName,
			chosenProject.candidates,
			true
		);
		if (picked) {
			vscode.window.showInformationMessage(
				`Default Run profile for "${chosenProject.projectName}" set to "${picked.label}".`
			);
		}
	}

	private async ensureServerReady(
		domain: WebLogicDomainProfile,
		debugMode: boolean,
		debugPort: number
	): Promise<{ ready: boolean; attachDebugger: boolean }> {
		await this.weblogicService.probeAllDomainPorts();
		const status = this.weblogicService.getServerStatus(domain);

		if (status.state === 'portInUse') {
			const owner = status.portOwnerLabel ? ` (${status.portOwnerLabel})` : '';
			const msg = `Port ${domain.listenPort} on ${domain.connectHost} is in use by another server${owner}. Stop it or select the running domain first.`;
			logLine(this.outputChannel, `[ERROR] [Run] ${msg}`);
			vscode.window.showErrorMessage(msg);
			return { ready: false, attachDebugger: false };
		}

		if (status.state === 'stopped') {
			logLine(
				this.outputChannel,
				`[Run] WebLogic Server "${domain.displayName}" is stopped; starting in ${debugMode ? `Debug Mode (:${debugPort})` : 'Normal Mode'}...`
			);
			const started = await this.weblogicService.startServer(domain, { debugMode });
			if (!started) {
				return { ready: false, attachDebugger: false };
			}
			const becameRunning = await this.waitForStartWithProgress(domain);
			if (!becameRunning) {
				return { ready: false, attachDebugger: false };
			}
			return { ready: true, attachDebugger: debugMode };
		}

		if (status.state === 'starting') {
			logLine(
				this.outputChannel,
				`[Run] WebLogic Server "${domain.displayName}" is currently starting; waiting for RUNNING state...`
			);
			const becameRunning = await this.waitForStartWithProgress(domain);
			if (!becameRunning) {
				return { ready: false, attachDebugger: false };
			}
			if (debugMode && !status.debugMode) {
				return this.handleRunningWithoutDebug(domain, debugPort);
			}
			return { ready: true, attachDebugger: debugMode };
		}

		if (status.state === 'stopping') {
			const msg = `WebLogic Server "${domain.displayName}" is currently stopping. Wait for it to stop and retry.`;
			logLine(this.outputChannel, `[WARN] [Run] ${msg}`);
			vscode.window.showWarningMessage(msg);
			return { ready: false, attachDebugger: false };
		}

		// Server is running or runningExternal
		if (debugMode) {
			const debugPortOpen =
				status.debugMode === true ||
				(await this.weblogicService.isTcpPortOpen(domain.connectHost, debugPort));
			if (!debugPortOpen) {
				return this.handleRunningWithoutDebug(domain, debugPort);
			}
		}

		return { ready: true, attachDebugger: debugMode };
	}

	private async handleRunningWithoutDebug(
		domain: WebLogicDomainProfile,
		debugPort: number
	): Promise<{ ready: boolean; attachDebugger: boolean }> {
		const choice = await vscode.window.showWarningMessage(
			`WebLogic Server "${domain.adminServerName}" is already running in Normal Mode (JDWP port ${debugPort} is closed).`,
			{ modal: true },
			'Restart in Debug Mode',
			'Continue without Debugger'
		);

		if (choice === 'Continue without Debugger') {
			logLine(
				this.outputChannel,
				'[Run] Continuing without Java Debugger per user choice.'
			);
			return { ready: true, attachDebugger: false };
		}

		if (choice !== 'Restart in Debug Mode') {
			logLine(this.outputChannel, '[WARN] [Run] Debug launch cancelled by user.');
			return { ready: false, attachDebugger: false };
		}

		logLine(
			this.outputChannel,
			`[Run] Restarting WebLogic Server "${domain.displayName}" in Debug Mode (:${debugPort})...`
		);
		const stopped = await this.weblogicService.stopServer(domain);
		if (!stopped) {
			logLine(
				this.outputChannel,
				'[ERROR] [Run] Could not stop running WebLogic Server for Debug restart.'
			);
			return { ready: false, attachDebugger: false };
		}

		// Wait briefly for the listen port to release cleanly before restarting
		for (let i = 0; i < 15; i++) {
			const stillOpen = await this.weblogicService.isTcpPortOpen(
				domain.connectHost,
				domain.listenPort
			);
			if (!stillOpen) {
				break;
			}
			await delay(1000);
		}

		const started = await this.weblogicService.startServer(domain, { debugMode: true });
		if (!started) {
			return { ready: false, attachDebugger: false };
		}
		const becameRunning = await this.waitForStartWithProgress(domain);
		return { ready: becameRunning, attachDebugger: becameRunning };
	}

	private async waitForStartWithProgress(domain: WebLogicDomainProfile): Promise<boolean> {
		const ready = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Waiting for WebLogic Server "${domain.adminServerName}" to reach RUNNING...`,
				cancellable: true,
			},
			(_progress, token) =>
				this.weblogicService.waitForServerRunning(domain, SERVER_START_TIMEOUT_MS, token)
		);

		if (!ready) {
			const msg = `WebLogic Server "${domain.adminServerName}" did not reach RUNNING state in time (or was cancelled). Check the "WebLogic Server" output channel.`;
			logLine(this.outputChannel, `[WARN] [Run] ${msg}`);
			vscode.window.showWarningMessage(msg);
		}
		return ready;
	}

	private getDefaultProfileKey(workspaceFilePath: string, projectName: string): string {
		return `${DEFAULT_PROFILE_STATE_PREFIX}${normalizePathKey(workspaceFilePath)}::${projectName}`;
	}

	private async resolveProfileCandidate(
		workspaceFilePath: string,
		projectName: string,
		candidates: readonly WebRunProfileCandidate[],
		forcePrompt: boolean
	): Promise<WebRunProfileCandidate | undefined> {
		if (candidates.length === 1 && !forcePrompt) {
			return candidates[0];
		}

		const stateKey = this.getDefaultProfileKey(workspaceFilePath, projectName);
		if (!forcePrompt) {
			const stored = this.workspaceState.get<StoredDefaultRunProfile>(stateKey);
			if (stored) {
				const matched = candidates.find(
					(c) =>
						c.profile.scope === stored.scope && c.profile.name === stored.profileName
				);
				if (matched) {
					return matched;
				}
			}
		}

		const picked = await vscode.window.showQuickPick(
			candidates.map((candidate) => ({
				label: candidate.profile.name,
				description: `${candidate.profile.profileType.toUpperCase()} • /${candidate.contextRoot}`,
				detail:
					candidate.profile.scope === 'application'
						? `Application EAR (${candidate.workspace.name})${candidate.linkedWarProfile ? ` → includes ${candidate.linkedWarProfile.name}` : ''}`
						: `Project WAR (${candidate.project?.name ?? projectName})`,
				candidate,
			})),
			{
				placeHolder: `Select default deployment profile for "${projectName}" (saved for this workspace)`,
			}
		);
		if (!picked) {
			return undefined;
		}

		await this.workspaceState.update(stateKey, {
			scope: picked.candidate.profile.scope,
			profileName: picked.candidate.profile.name,
		} satisfies StoredDefaultRunProfile);

		return picked.candidate;
	}
}
