import * as vscode from 'vscode';
import { maskSensitiveLogLine } from '../core/weblogic/weblogicOutputParser';
import {
	buildWebLogicSecretKey,
	WebLogicDomainProfile,
} from '../core/weblogic/weblogicDomainInspector';

export interface WebLogicCredentials {
	username: string;
	password: string;
}

export interface WebLogicFailureNotificationOptions {
	operationLabel: string;
	domain: WebLogicDomainProfile;
	username: string;
	adminUrl: string;
	exitCode: number | null;
	combinedOutput: string;
	outputChannel: vscode.OutputChannel;
	extraActions?: readonly string[];
	onExtraAction?: (action: string) => Promise<void>;
}

function logLine(channel: vscode.OutputChannel, message: string): void {
	channel.appendLine(`[${new Date().toISOString()}] ${maskSensitiveLogLine(message)}`);
}

/**
 * Manages per-domain WebLogic credentials stored in VS Code SecretStorage
 * and resolves workspace vs global setting targets for WebLogic configuration.
 */
export class WebLogicCredentialsService {
	constructor(
		private readonly jdevOutputChannel: vscode.OutputChannel,
		private readonly secrets: vscode.SecretStorage
	) {}

	resolveConfigTarget(key: string): vscode.ConfigurationTarget {
		const inspect = vscode.workspace.getConfiguration('jdeveloper').inspect<string>(key);
		return inspect?.workspaceValue !== undefined
			? vscode.ConfigurationTarget.Workspace
			: vscode.ConfigurationTarget.Global;
	}

	getSecretKey(domain: WebLogicDomainProfile): string {
		return buildWebLogicSecretKey(domain.domainHome);
	}

	async getStoredCredentials(
		domain: WebLogicDomainProfile
	): Promise<WebLogicCredentials | undefined> {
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

	async resolveCredentials(
		domain: WebLogicDomainProfile,
		adminUrl: string,
		forcePrompt: boolean
	): Promise<WebLogicCredentials | undefined> {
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
				prompt: `WebLogic Admin username for "${domain.displayName}" (${adminUrl})`,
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
			prompt: `Password for username "${username}" (${adminUrl}). Run "Set WebLogic Credentials" to change username. Stored in VS Code SecretStorage.`,
			password: true,
			ignoreFocusOut: true,
		});
		if (password === undefined || password.length === 0) {
			return undefined;
		}

		await this.secrets.store(secretKey, password);
		return { username, password };
	}

	async setCredentials(
		domain: WebLogicDomainProfile,
		adminUrl: string
	): Promise<WebLogicCredentials | undefined> {
		const creds = await this.resolveCredentials(domain, adminUrl, true);
		if (creds) {
			vscode.window.showInformationMessage(
				`Saved WebLogic credentials for "${domain.displayName}" (${creds.username}) securely in SecretStorage.`
			);
		}
		return creds;
	}

	async clearCredentials(domain: WebLogicDomainProfile, silent = false): Promise<void> {
		await this.secrets.delete(this.getSecretKey(domain));
		if (!silent) {
			logLine(
				this.jdevOutputChannel,
				`Cleared stored WebLogic password for "${domain.displayName}".`
			);
			vscode.window.showInformationMessage(
				`Cleared stored WebLogic password for "${domain.displayName}".`
			);
		}
	}
}
