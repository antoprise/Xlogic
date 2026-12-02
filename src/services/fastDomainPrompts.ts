import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { normalizeCliPath } from '../core/deploy/ojdeployCommandBuilder';
import {
	getDefaultFastDomainDir,
	validateWebLogicDomainPath,
} from '../core/server/fastDomainBuilder';
import {
	normalizeDomainId,
	WebLogicDomainProfile,
} from '../core/weblogic/weblogicDomainInspector';

export interface FastDomainWizardInput {
	sourceDomain?: WebLogicDomainProfile;
	targetDomainDir: string;
	listenPort: number;
	adminPassword: string;
}

function isSameOrInsideDir(candidateDir: string, protectedDir: string): boolean {
	const rel = path.relative(
		normalizeDomainId(protectedDir),
		normalizeDomainId(candidateDir)
	);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function directoryHasEntries(targetDir: string): boolean {
	try {
		return fs.statSync(targetDir).isDirectory() && fs.readdirSync(targetDir).length > 0;
	} catch {
		return false;
	}
}

async function promptSourceDomain(
	domains: readonly WebLogicDomainProfile[],
	resolveDisplayName?: (domain: WebLogicDomainProfile) => string
): Promise<{ domain?: WebLogicDomainProfile } | undefined> {
	const items: Array<vscode.QuickPickItem & { domain?: WebLogicDomainProfile }> = domains.map(
		(domain) => {
			const name = resolveDisplayName ? resolveDisplayName(domain) : domain.domainName;
			return {
				label: `${name}${domain.isPrimaryJdev12c ? ' ★' : ''}`,
				description: `${domain.adminServerName} • ${domain.dataSources.length} DS • ${domain.connectHost}:${domain.listenPort}`,
				detail: `Read-only clone from: ${domain.domainHome}`,
				domain,
			};
		}
	);
	items.push({
		label: '$(circle-slash) None — Empty Basic Domain',
		description: 'No DataSources cloned',
		detail: 'Creates a standalone Basic WebLogic Domain with DefaultServer',
	});

	const picked = await vscode.window.showQuickPick(items, {
		title: 'Create Fast Basic Domain (1/4) — Source DataSources',
		placeHolder: 'Select an existing WebLogic domain to clone DataSources from (read-only)',
		ignoreFocusOut: true,
	});
	return picked ? { domain: picked.domain } : undefined;
}

async function promptTargetDomainDir(
	sourceDomain?: WebLogicDomainProfile
): Promise<string | undefined> {
	const defaultDir = getDefaultFastDomainDir();
	const raw = await vscode.window.showInputBox({
		title: 'Create Fast Basic Domain (2/4) — Target Folder',
		prompt: 'Enter target directory (no dots or spaces, e.g., xlogic_domains\\FastDomain)',
		value: defaultDir,
		ignoreFocusOut: true,
		validateInput: (val) => {
			const trimmed = val.trim();
			const pathCheck = validateWebLogicDomainPath(trimmed);
			if (!pathCheck.valid) {
				return pathCheck.error ?? 'Invalid domain directory path.';
			}
			if (sourceDomain && isSameOrInsideDir(trimmed, sourceDomain.domainHome)) {
				return 'Target directory cannot be inside or equal to the source domain (Zero-Touch).';
			}
			return undefined;
		},
	});
	if (!raw) {
		return undefined;
	}
	const targetDir = normalizeCliPath(raw.trim());
	if (directoryHasEntries(targetDir)) {
		const confirm = await vscode.window.showWarningMessage(
			`Target directory "${targetDir}" already exists and is not empty. Overwrite domain?`,
			{ modal: true },
			'Overwrite & Recreate'
		);
		if (confirm !== 'Overwrite & Recreate') {
			return undefined;
		}
	}
	return targetDir;
}

async function promptListenPort(): Promise<number | undefined> {
	const raw = await vscode.window.showInputBox({
		title: 'Create Fast Basic Domain (3/4) — Listen Port',
		prompt: 'HTTP Listen Port for DefaultServer (stop DefaultDomain if sharing 7101)',
		value: '7101',
		ignoreFocusOut: true,
		validateInput: (val) => {
			const parsed = Number.parseInt(val.trim(), 10);
			if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
				return 'Enter a valid port number between 1024 and 65535.';
			}
			return undefined;
		},
	});
	return raw ? Number.parseInt(raw.trim(), 10) : undefined;
}

async function promptAdminPassword(): Promise<string | undefined> {
	return vscode.window.showInputBox({
		title: 'Create Fast Basic Domain (4/4) — Admin Password (weblogic)',
		prompt: 'Password for "weblogic" admin user (min 8 chars, include 1 digit or special char)',
		placeHolder: 'password',
		password: true,
		ignoreFocusOut: true,
		validateInput: (val) => {
			if (val.length < 8) {
				return 'WebLogic requires at least 8 characters.';
			}
			if (!/[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(val)) {
				return 'WebLogic requires at least one number or special character.';
			}
			return undefined;
		},
	});
}

/**
 * Interactive 4-step prompt wizard collecting Fast Basic Domain parameters.
 */
export async function promptFastDomainWizard(
	domains: readonly WebLogicDomainProfile[],
	resolveDisplayName?: (domain: WebLogicDomainProfile) => string
): Promise<FastDomainWizardInput | undefined> {
	const sourceSelection = await promptSourceDomain(domains, resolveDisplayName);
	if (sourceSelection === undefined) {
		return undefined;
	}
	const targetDomainDir = await promptTargetDomainDir(sourceSelection.domain);
	if (!targetDomainDir) {
		return undefined;
	}
	const listenPort = await promptListenPort();
	if (listenPort === undefined) {
		return undefined;
	}
	const adminPassword = await promptAdminPassword();
	if (!adminPassword) {
		return undefined;
	}
	return {
		sourceDomain: sourceSelection.domain,
		targetDomainDir,
		listenPort,
		adminPassword,
	};
}
