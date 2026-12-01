import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveOjmakeExecutable } from '../core/build/ojmakeCommandBuilder';
import { resolveOjdeployExecutable } from '../core/deploy/ojdeployCommandBuilder';
import { resolveOracleHomes } from '../core/libraries/oracleLibraryResolver';
import { resolveWebLogicJar } from '../core/weblogic/weblogicCommandBuilder';
import { WebLogicDomainProfile } from '../core/weblogic/weblogicDomainInspector';
import { ApplicationDiscoveryService } from './applicationDiscoveryService';
import { validateJava8Home } from './oracleCliSupport';
import { WebLogicServerService } from './weblogicServerService';

type DoctorStatus = 'PASS' | 'WARN' | 'FAIL';
type DoctorFixId =
	| 'openSettings'
	| 'setDisableDerbyFalse'
	| 'initWorkspace'
	| 'installRedHatJava'
	| 'installJavaDebug';

interface DoctorCheckItem {
	status: DoctorStatus;
	label: string;
	detail: string;
	fixId?: DoctorFixId;
}

interface DoctorFixOption extends vscode.QuickPickItem {
	fixId: DoctorFixId;
}

const FIX_ACTIONS: Record<DoctorFixId, DoctorFixOption> = {
	setDisableDerbyFalse: {
		label: '$(wrench) Set jdeveloper.disableDerbyOnStart = false',
		description: 'Recommended for JDeveloper DefaultDomain',
		fixId: 'setDisableDerbyFalse'
	},
	initWorkspace: {
		label: '$(sync) Run Initialize Java Workspace (.classpath)',
		description: 'Generate .classpath / .project for live .class compilation',
		fixId: 'initWorkspace'
	},
	openSettings: {
		label: '$(settings-gear) Open JDeveloper Extension Settings',
		description: 'Configure jdeveloperHome, weblogicHome, or javaHome',
		fixId: 'openSettings'
	},
	installRedHatJava: {
		label: '$(extensions) Open Language Support for Java (redhat.java)',
		fixId: 'installRedHatJava'
	},
	installJavaDebug: {
		label: '$(extensions) Open Debugger for Java (vscjava.vscode-java-debug)',
		fixId: 'installJavaDebug'
	}
};

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

/**
 * Runs read-only health diagnostics for Oracle/JDeveloper tooling, JDK 8,
 * WebLogic domains, VS Code extensions, and workspace Java sync state.
 */
export class EnvironmentDoctorService {
	constructor(
		private readonly outputChannel: vscode.OutputChannel,
		private readonly discoveryService: ApplicationDiscoveryService,
		private readonly weblogicService: WebLogicServerService
	) {}

	async runDoctor(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration('jdeveloper');
		const jdevHome = cfg.get<string>('jdeveloperHome');
		const wlsHome = cfg.get<string>('weblogicHome');
		const javaHome = cfg.get<string>('javaHome');
		const disableDerby = cfg.get<boolean>('disableDerbyOnStart', false);

		const oracle = resolveOracleHomes(jdevHome, wlsHome);
		const ojmake = resolveOjmakeExecutable(jdevHome, wlsHome);
		const ojdeploy = resolveOjdeployExecutable(jdevHome, wlsHome);
		const wlsJar = resolveWebLogicJar(wlsHome, jdevHome);
		const jdk8 = validateJava8Home(javaHome);

		const items: DoctorCheckItem[] = [
			this.toolResult('Oracle_Home', oracle.valid, oracle.oracleHome, oracle.error),
			this.toolResult('ojmake', ojmake.valid, ojmake.executablePath, ojmake.error),
			this.toolResult('ojdeploy', ojdeploy.valid, ojdeploy.executablePath, ojdeploy.error),
			this.toolResult('weblogic.jar', wlsJar.valid, wlsJar.weblogicJarPath, wlsJar.error),
			this.toolResult('JDK 8', jdk8.valid, jdk8.path, jdk8.error),
			...this.checkDomains(disableDerby),
			...this.checkExtensions(),
			...this.checkWorkspaceSyncState()
		];

		this.outputChannel.show(true);
		logLine(this.outputChannel, '=== JDeveloper Environment Doctor ===');

		let passCount = 0;
		let warnCount = 0;
		let failCount = 0;
		for (const item of items) {
			if (item.status === 'PASS') {
				passCount += 1;
			} else if (item.status === 'WARN') {
				warnCount += 1;
			} else {
				failCount += 1;
			}
			logLine(this.outputChannel, `[${item.status}] [Doctor] ${item.label}: ${item.detail}`);
		}
		logLine(
			this.outputChannel,
			`[Doctor] Summary: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL`
		);

		await this.promptQuickFixes(items, passCount, warnCount, failCount);
	}

	private toolResult(
		label: string,
		valid: boolean,
		okDetail?: string,
		errDetail?: string
	): DoctorCheckItem {
		return valid
			? { status: 'PASS', label, detail: okDetail ?? 'Available' }
			: { status: 'FAIL', label, detail: errDetail ?? 'Not found', fixId: 'openSettings' };
	}

	private checkDomains(disableDerbyOnStart: boolean): DoctorCheckItem[] {
		const domains = this.weblogicService.getDomains();
		if (domains.length === 0) {
			return [
				{
					status: 'WARN',
					label: 'WebLogic Domains',
					detail: 'No WebLogic domains discovered under JDeveloper or custom paths.',
					fixId: 'openSettings'
				}
			];
		}

		const results: DoctorCheckItem[] = [];
		let hasDefaultDomain = false;
		for (const domain of domains) {
			if (domain.isPrimaryJdev12c || domain.domainName.toLowerCase() === 'defaultdomain') {
				hasDefaultDomain = true;
			}
			const prodMode = this.isProductionModeEnabled(domain);
			results.push(
				prodMode
					? {
							status: 'WARN',
							label: `Domain (${domain.displayName})`,
							detail: `Production Mode is enabled (${domain.adminUrl}); Dev Mode is recommended for FastSwap/hot reload.`
						}
					: {
							status: 'PASS',
							label: `Domain (${domain.displayName})`,
							detail: `Dev Mode (${domain.adminUrl}, path: ${domain.domainHome})`
						}
			);
		}

		if (disableDerbyOnStart && hasDefaultDomain) {
			results.push({
				status: 'WARN',
				label: 'Derby Startup Setting',
				detail: 'jdeveloper.disableDerbyOnStart is true, which can break OPSS/MDS in JDeveloper DefaultDomain; recommend false.',
				fixId: 'setDisableDerbyFalse'
			});
		}
		return results;
	}

	private isProductionModeEnabled(domain: WebLogicDomainProfile): boolean {
		try {
			if (!fs.existsSync(domain.configXmlPath)) {
				return false;
			}
			const xml = fs.readFileSync(domain.configXmlPath, 'utf8');
			return /<production-mode-enabled>\s*true\s*<\/production-mode-enabled>/i.test(xml);
		} catch {
			return false;
		}
	}

	private checkExtensions(): DoctorCheckItem[] {
		const checks: Array<{ id: string; desc: string; fixId: DoctorFixId }> = [
			{
				id: 'redhat.java',
				desc: 'Missing Language Support for Java (recommended for live .class compile).',
				fixId: 'installRedHatJava'
			},
			{
				id: 'vscjava.vscode-java-debug',
				desc: 'Missing Debugger for Java (needed for WebLogic JDWP Attach).',
				fixId: 'installJavaDebug'
			}
		];
		return checks.map((entry) =>
			vscode.extensions.getExtension(entry.id)
				? { status: 'PASS', label: `Extension ${entry.id}`, detail: 'Installed' }
				: { status: 'WARN', label: `Extension ${entry.id}`, detail: entry.desc, fixId: entry.fixId }
		);
	}

	private checkWorkspaceSyncState(): DoctorCheckItem[] {
		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			return [
				{
					status: 'WARN',
					label: 'Workspace Sync',
					detail: 'No .jws application currently loaded.'
				}
			];
		}

		return workspaces.map((ws) => {
			let missingClasspath = 0;
			let missingBin = 0;
			for (const proj of ws.projects) {
				if (!fs.existsSync(path.join(proj.rootDir, '.classpath'))) {
					missingClasspath += 1;
				}
				const binDir = path.join(proj.rootDir, '.jdev-vscode', 'bin');
				if (!this.directoryHasFiles(binDir)) {
					missingBin += 1;
				}
			}
			return missingClasspath > 0 || missingBin > 0
				? {
						status: 'WARN',
						label: `Workspace (${ws.name})`,
						detail: `${missingClasspath} project(s) missing .classpath, ${missingBin} missing .jdev-vscode/bin classes.`,
						fixId: 'initWorkspace'
					}
				: {
						status: 'PASS',
						label: `Workspace (${ws.name})`,
						detail: `All ${ws.projects.length} project(s) have .classpath and compiled .jdev-vscode/bin output.`
					};
		});
	}

	private directoryHasFiles(dir: string): boolean {
		try {
			return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
		} catch {
			return false;
		}
	}

	private async promptQuickFixes(
		items: DoctorCheckItem[],
		passCount: number,
		warnCount: number,
		failCount: number
	): Promise<void> {
		const fixIds = new Set(items.map((item) => item.fixId).filter((id): id is DoctorFixId => Boolean(id)));
		const options: DoctorFixOption[] = [];
		for (const id of Object.keys(FIX_ACTIONS) as DoctorFixId[]) {
			if (fixIds.has(id)) {
				options.push(FIX_ACTIONS[id]);
			}
		}

		if (options.length === 0) {
			vscode.window.showInformationMessage(
				`JDeveloper Environment Doctor: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL. See Output Channel for details.`
			);
			return;
		}

		const picked = await vscode.window.showQuickPick(options, {
			placeHolder: `Environment Doctor: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL — pick a quick fix or Esc to dismiss`
		});
		if (!picked) {
			return;
		}
		if (picked.fixId === 'setDisableDerbyFalse') {
			await vscode.workspace
				.getConfiguration('jdeveloper')
				.update('disableDerbyOnStart', false, vscode.ConfigurationTarget.Global);
			vscode.window.showInformationMessage('Updated jdeveloper.disableDerbyOnStart to false.');
			return;
		}
		const commands: Record<Exclude<DoctorFixId, 'setDisableDerbyFalse'>, [string, string?]> = {
			initWorkspace: ['jdeveloper.syncJavaProject'],
			openSettings: ['workbench.action.openSettings', 'jdeveloper.'],
			installRedHatJava: ['extension.open', 'redhat.java'],
			installJavaDebug: ['extension.open', 'vscjava.vscode-java-debug']
		};
		const [cmd, arg] = commands[picked.fixId];
		await vscode.commands.executeCommand(cmd, arg);
	}
}
