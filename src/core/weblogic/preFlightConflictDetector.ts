import * as path from 'path';
import { parseVersionedAppReference } from './weblogicOutputParser';

export interface DeployedAppEntry {
	name: string;
	appVersion?: string;
	state?: string;
	sourcePath?: string;
	stagingMode?: string;
}

export interface SiblingAppConflict {
	deployedName: string;
	state?: string;
	sourcePath?: string;
	reason: string;
}

export interface SharedPortConflict {
	expectedPort: number;
	respondingPort: number;
	domainDisplayName: string;
}

const SYSTEM_APP_EXACT = new Set([
	'dms',
	'wsil-wls',
	'wls-management-services',
	'wls-wsat',
	'uddi',
	'uddiexplorer',
	'em',
	'console',
	'consoleapp',
	'bea_wls_internal',
	'bea_wls_cluster_internal',
	'bea_wls_deployment_internal',
	'bea_wls_diagnostics',
	'bea_wls_management_internal2',
	'mejb',
	'opss-rest'
]);

const SYSTEM_APP_PREFIXES = [
	'oracle.',
	'adf.',
	'jsf',
	'jstl',
	'wls-',
	'bea_wls',
	'coherence'
];

const SYSTEM_SOURCE_PATH_MARKERS = [
	`${path.sep}oracle_common${path.sep}`,
	`${path.sep}wlserver${path.sep}`,
	'/oracle_common/',
	'/wlserver/'
];

/**
 * Returns true if the deployed app belongs to Oracle/WebLogic internal/system infrastructure.
 */
export function isWebLogicSystemApp(appName: string, sourcePath?: string): boolean {
	const base = parseVersionedAppReference(appName).name.trim().toLowerCase();
	if (!base) {
		return true;
	}
	if (SYSTEM_APP_EXACT.has(base)) {
		return true;
	}
	if (SYSTEM_APP_PREFIXES.some((prefix) => base.startsWith(prefix))) {
		return true;
	}
	if (sourcePath) {
		const lowerPath = sourcePath.toLowerCase();
		if (SYSTEM_SOURCE_PATH_MARKERS.some((marker) => lowerPath.includes(marker))) {
			return true;
		}
	}
	return false;
}

/**
 * Detects sibling deployed user applications that could collide on JNDI/EJB/context-root names
 * (e.g. `PMS` vs `PMSService`, or another deployment profile in the same workspace).
 */
export function detectSiblingAppConflicts(
	targetAppName: string,
	deployedApps: readonly DeployedAppEntry[],
	knownWorkspaceAppNames: readonly string[] = []
): SiblingAppConflict[] {
	const targetBase = normalizeBaseName(targetAppName);
	if (!targetBase) {
		return [];
	}

	const workspaceKnownBases = new Set(
		knownWorkspaceAppNames
			.map((name) => normalizeBaseName(name))
			.filter((base) => base.length > 0 && base !== targetBase)
	);

	const stem = stripCommonAppSuffix(targetBase);
	const conflicts: SiblingAppConflict[] = [];
	const seen = new Set<string>();

	for (const app of deployedApps) {
		const rawName = app.name?.trim();
		if (!rawName || isWebLogicSystemApp(rawName, app.sourcePath)) {
			continue;
		}

		const appBase = normalizeBaseName(rawName);
		if (!appBase || appBase === targetBase || seen.has(appBase)) {
			continue;
		}

		const appStem = stripCommonAppSuffix(appBase);
		let reason: string | undefined;

		if (workspaceKnownBases.has(appBase)) {
			reason = `Shares workspace with target app "${targetAppName}" (risk of duplicate EJB JNDI or context-root collision).`;
		} else if (stem.length >= 2 && (appBase.startsWith(stem) || targetBase.startsWith(appStem) || appStem === stem)) {
			reason = `Similar application family to "${targetAppName}" (risk of EJB JNDI or web context collision).`;
		}

		if (reason) {
			seen.add(appBase);
			conflicts.push({
				deployedName: parseVersionedAppReference(rawName).name || rawName,
				state: app.state,
				sourcePath: app.sourcePath,
				reason
			});
		}
	}

	return conflicts;
}

/**
 * Checks if another running WebLogic server appears to occupy the target listen port
 * when the expected domain itself is not clearly confirmed, or reports when domain ports diverge.
 */
export function detectSharedPortConflict(
	domainDisplayName: string,
	expectedPort: number,
	listeningPorts: readonly number[]
): SharedPortConflict | undefined {
	if (listeningPorts.length === 0) {
		return undefined;
	}
	if (!listeningPorts.includes(expectedPort)) {
		return {
			expectedPort,
			respondingPort: listeningPorts[0],
			domainDisplayName
		};
	}
	return undefined;
}

function normalizeBaseName(appName: string): string {
	return parseVersionedAppReference(appName).name.trim().toLowerCase();
}

function stripCommonAppSuffix(lowerName: string): string {
	return lowerName
		.replace(/(service|services|app|application|ear|war|api|web|ui)$/i, '')
		.replace(/[-_]+$/, '');
}
