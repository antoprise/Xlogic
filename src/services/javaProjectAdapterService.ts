import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	detectUnmanagedConflicts,
	ensureGitInfoExclude,
	generateProjectAdapterPlan,
	ProjectAdapterPlan,
	SourceExclusionMode,
} from '../core/adapter/eclipseProjectGenerator';
import {
	OracleLibraryResolver,
	resolveOracleHomes,
} from '../core/libraries/oracleLibraryResolver';
import { JDeveloperProject, JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';

interface JavaRuntimeEntry {
	name: string;
	path: string;
	default?: boolean;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function validateJava8Home(javaHome?: string): { valid: boolean; path?: string; error?: string } {
	const trimmed = (javaHome ?? '').trim();
	if (trimmed.length === 0) {
		return {
			valid: false,
			error: 'Setting "jdeveloper.javaHome" is not configured.',
		};
	}

	const resolved = path.resolve(trimmed);
	const javacName = process.platform === 'win32' ? 'javac.exe' : 'javac';
	const javacPath = path.join(resolved, 'bin', javacName);
	if (!fs.existsSync(javacPath)) {
		return {
			valid: false,
			error: `Could not find "${javacName}" under "${path.join(resolved, 'bin')}". Set "jdeveloper.javaHome" to a valid JDK 8 directory.`,
		};
	}

	return { valid: true, path: resolved };
}

export class JavaProjectAdapterService {
	private resolverCacheKey = '';
	private resolver: OracleLibraryResolver | undefined;

	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly discoveryService: ApplicationDiscoveryService
	) {}

	clearCache(): void {
		this.resolver?.clearCache();
		this.resolver = undefined;
		this.resolverCacheKey = '';
	}

	async syncWorkspace(targetWorkspace?: JDeveloperWorkspace): Promise<void> {
		const workspace = await this.pickWorkspace(targetWorkspace);
		if (!workspace) {
			return;
		}

		const config = vscode.workspace.getConfiguration('jdeveloper');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const javaHome = config.get<string>('javaHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');
		const sourceExclusionMode = config.get<SourceExclusionMode>('sourceExclusionMode', 'smart');

		const homes = resolveOracleHomes(jdeveloperHome, weblogicHome);
		if (!homes.valid) {
			logLine(this.outputChannel, `[WARN] Sync aborted: ${homes.error}`);
			const action = await vscode.window.showWarningMessage(
				homes.error ?? 'Invalid JDeveloper Home configuration.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return;
		}

		const javaCheck = validateJava8Home(javaHome);
		if (!javaCheck.valid || !javaCheck.path) {
			logLine(this.outputChannel, `[WARN] Sync aborted: ${javaCheck.error}`);
			const action = await vscode.window.showWarningMessage(
				javaCheck.error ?? 'Invalid JDK 8 configuration.',
				'Open Settings'
			);
			if (action === 'Open Settings') {
				await vscode.commands.executeCommand('jdeveloper.openSettings');
			}
			return;
		}

		const resolvedJavaHome = javaCheck.path;
		const resolverKey = `${homes.oracleHome ?? ''}|${homes.jdevHome ?? ''}|${homes.weblogicHome ?? ''}`;
		if (!this.resolver || this.resolverCacheKey !== resolverKey) {
			this.resolver = new OracleLibraryResolver(homes);
			this.resolverCacheKey = resolverKey;
		}
		const activeResolver = this.resolver;

		let syncedCount = 0;
		let totalJars = 0;
		let totalWarnings = 0;
		let cancelled = false;
		const syncedProjects: JDeveloperProject[] = [];

		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `Syncing JDeveloper Java project "${workspace.name}"...`,
				cancellable: false,
			},
			async (progress) => {
				progress.report({ message: 'Loading Oracle library catalog...' });
				const catalogStats = activeResolver.getCatalogStats();
				logLine(
					this.outputChannel,
					`Syncing "${workspace.name}" (Oracle_Home: ${homes.oracleHome}, catalog: ${catalogStats.definitionCount} libraries, ${catalogStats.aliasCount} aliases).`
				);

				for (const project of workspace.projects) {
					progress.report({ message: `Preparing ${project.name}...` });
					const plan = generateProjectAdapterPlan(workspace, project, activeResolver, {
						sourceExclusionMode,
					});
					const conflicts = detectUnmanagedConflicts(plan.files);

					if (conflicts.length > 0) {
						const conflictNames = conflicts.map((f) => path.basename(f)).join(', ');
						const choice = await vscode.window.showWarningMessage(
							`Project "${project.name}" already has non-generated Eclipse file(s): ${conflictNames}. Overwrite them?`,
							{ modal: true },
							'Overwrite',
							'Skip Project'
						);

						if (choice === undefined) {
							logLine(this.outputChannel, `Sync cancelled by user at project "${project.name}".`);
							cancelled = true;
							break;
						}
						if (choice === 'Skip Project') {
							logLine(this.outputChannel, `Skipped project "${project.name}" due to unmanaged files.`);
							continue;
						}
					}

					await this.writePlanFiles(plan);
					this.logPlanSummary(plan);
					syncedCount++;
					totalJars += plan.resolvedJarCount;
					totalWarnings +=
						plan.unresolvedLibraries.length +
						plan.missingJars.length +
						plan.invalidPackageDirs.length;
					syncedProjects.push(project);
				}

				if (!cancelled && syncedProjects.length > 0) {
					const gitExcludeResult = ensureGitInfoExclude(workspace.rootDir, syncedProjects);
					if (gitExcludeResult.updated && gitExcludeResult.excludePath) {
						logLine(
							this.outputChannel,
							`Updated local git exclude: ${gitExcludeResult.excludePath}`
						);
					}

					await this.ensureJava8RuntimeSetting(resolvedJavaHome);
					await this.triggerRedhatJavaRefresh(syncedProjects);
				}
			}
		);

		if (cancelled) {
			return;
		}

		const summaryMsg =
			totalWarnings > 0
				? `Synced ${syncedCount} project(s) for "${workspace.name}" (${totalJars} classpath JARs, ${totalWarnings} warning(s)).`
				: `Synced ${syncedCount} project(s) for "${workspace.name}" (${totalJars} classpath JARs).`;

		const clicked = await vscode.window.showInformationMessage(
			summaryMsg,
			'Show Output',
			'Reload Java Projects',
			'Reload Window'
		);
		if (clicked === 'Show Output') {
			this.outputChannel.show(true);
		} else if (clicked === 'Reload Java Projects') {
			await this.triggerRedhatJavaRefresh(syncedProjects);
		} else if (clicked === 'Reload Window') {
			await vscode.commands.executeCommand('workbench.action.reloadWindow');
		}
	}

	private async pickWorkspace(
		targetWorkspace?: JDeveloperWorkspace
	): Promise<JDeveloperWorkspace | undefined> {
		if (targetWorkspace) {
			return targetWorkspace;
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
			{ placeHolder: 'Select a JDeveloper application to sync with Java Language Server' }
		);
		return picked?.workspace;
	}

	private async writePlanFiles(plan: ProjectAdapterPlan): Promise<void> {
		for (const file of plan.files) {
			await fs.promises.mkdir(path.dirname(file.filePath), { recursive: true });
			await fs.promises.writeFile(file.filePath, file.content, 'utf8');
		}
	}

	private logPlanSummary(plan: ProjectAdapterPlan): void {
		logLine(
			this.outputChannel,
			`  [SYNC] ${plan.projectName}: wrote ${plan.files.length} files, ${plan.resolvedJarCount} JAR(s), ${plan.excludedPatternCount} exclusion pattern(s).`
		);
		if (plan.smartUnexcludedCount && plan.smartUnexcludedCount > 0) {
			logLine(
				this.outputChannel,
				`    [INFO] Smart un-exclusion kept ${plan.smartUnexcludedCount} referenced .java file(s) on classpath.`
			);
		}
		for (const skipped of plan.skippedEntries) {
			logLine(this.outputChannel, `    [INFO] ${skipped}`);
		}
		for (const unresolved of plan.unresolvedLibraries) {
			logLine(this.outputChannel, `    [WARN] Unresolved library: "${unresolved}"`);
		}
		for (const missingJar of plan.missingJars) {
			logLine(this.outputChannel, `    [WARN] Missing JAR: ${missingJar}`);
		}
		for (const invalidDir of plan.invalidPackageDirs) {
			const suggestedPath = invalidDir
				.split('/')
				.map((segment) => (segment.includes('.') ? segment.replace(/\./g, '/') : segment))
				.join('/');
			logLine(
				this.outputChannel,
				`    [WARN] Source directory "${invalidDir}" contains "." in its folder name, which Eclipse JDT (redhat.java) rejects as a Java package directory (code 1006). Move its .java files to "${suggestedPath}" to enable full Java diagnostics in VS Code.`
			);
		}
	}

	private async ensureJava8RuntimeSetting(resolvedJavaHome: string): Promise<void> {
		try {
			const javaConfig = vscode.workspace.getConfiguration('java');
			const inspected = javaConfig.inspect<JavaRuntimeEntry[]>('configuration.runtimes');
			const existingGlobal = Array.isArray(inspected?.globalValue)
				? inspected.globalValue.map((entry) => ({ ...entry }))
				: [];

			const targetKey = normalizePathKey(resolvedJavaHome);
			const existingIdx = existingGlobal.findIndex((entry) => entry.name === 'JavaSE-1.8');

			if (existingIdx >= 0) {
				if (normalizePathKey(existingGlobal[existingIdx].path) === targetKey) {
					return;
				}
				existingGlobal[existingIdx] = {
					...existingGlobal[existingIdx],
					name: 'JavaSE-1.8',
					path: resolvedJavaHome,
				};
			} else {
				existingGlobal.push({
					name: 'JavaSE-1.8',
					path: resolvedJavaHome,
				});
			}

			await javaConfig.update(
				'configuration.runtimes',
				existingGlobal,
				vscode.ConfigurationTarget.Global
			);
			logLine(
				this.outputChannel,
				`Updated global "java.configuration.runtimes" JavaSE-1.8 -> ${resolvedJavaHome}`
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(
				this.outputChannel,
				`[WARN] Could not update java.configuration.runtimes automatically: ${message}`
			);
		}
	}

	private async triggerRedhatJavaRefresh(
		syncedProjects: readonly JDeveloperProject[]
	): Promise<void> {
		let availableCommands: string[] = [];
		try {
			availableCommands = await vscode.commands.getCommands(true);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logLine(this.outputChannel, `[WARN] Could not query commands: ${message}`);
			return;
		}

		if (availableCommands.includes('java.project.import')) {
			try {
				await vscode.commands.executeCommand('java.project.import');
				logLine(this.outputChannel, 'Triggered Red Hat Java command: java.project.import');
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logLine(this.outputChannel, `[WARN] java.project.import failed: ${message}`);
			}
		} else if (availableCommands.includes('java.execute.workspaceCommand')) {
			try {
				await vscode.commands.executeCommand(
					'java.execute.workspaceCommand',
					'java.project.import'
				);
				logLine(
					this.outputChannel,
					'Triggered Red Hat Java workspace command: java.project.import'
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logLine(
					this.outputChannel,
					`[WARN] java.execute.workspaceCommand(java.project.import) failed: ${message}`
				);
			}
		} else {
			logLine(
				this.outputChannel,
				'Red Hat Java import command is not currently available; use "Reload Window" if needed.'
			);
		}

		if (
			syncedProjects.length > 0 &&
			availableCommands.includes('java.projectConfiguration.update')
		) {
			try {
				const configUris = syncedProjects.map((project) =>
					vscode.Uri.file(path.join(project.rootDir, '.classpath'))
				);
				await vscode.commands.executeCommand('java.projectConfiguration.update', configUris);
				logLine(
					this.outputChannel,
					`Triggered Red Hat Java command: java.projectConfiguration.update (${configUris.length} project(s))`
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logLine(this.outputChannel, `[WARN] java.projectConfiguration.update failed: ${message}`);
			}
		}

		if (availableCommands.includes('java.workspace.compile')) {
			try {
				await vscode.commands.executeCommand('java.workspace.compile', true);
				logLine(
					this.outputChannel,
					'Triggered Red Hat Java command: java.workspace.compile (full build)'
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logLine(this.outputChannel, `[WARN] java.workspace.compile failed: ${message}`);
			}
		}
	}
}
