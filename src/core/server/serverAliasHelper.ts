import * as path from 'path';
import { normalizeCliPath } from '../deploy/ojdeployCommandBuilder';

export const SERVER_ALIASES_STATE_KEY = 'jdeveloper.serverAliases';
export type ServerAliasMap = Record<string, string>;

export interface StateStoreLike {
	get<T>(key: string, defaultValue: T): T;
	update(key: string, value: unknown): PromiseLike<void>;
}

/** Normalizes a WebLogic domain path into a consistent storage key for `globalState`. */
export function normalizeDomainAliasKey(
	domainPath: string,
	platform: NodeJS.Platform = process.platform
): string {
	const normalized = normalizeCliPath(domainPath, platform).replace(/\\/g, '/');
	const stripped =
		normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)
			? normalized
			: normalized.replace(/\/+$/, '');
	return platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/** Resolves the default user-facing display name from domain metadata (avoiding repeated `DefaultServer`). */
export function extractDefaultServerDisplayName(domain: {
	domainName?: string;
	displayName?: string;
	domainHome?: string;
	adminServerName?: string;
}): string {
	const domainName = domain.domainName?.trim();
	if (domainName) {
		return domainName;
	}
	const rawDisplay = domain.displayName?.trim() ?? '';
	const parenMatch = /\(([^()]+)\)\s*$/.exec(rawDisplay);
	if (parenMatch && parenMatch[1].trim().length > 0) {
		return parenMatch[1].trim();
	}
	if (rawDisplay.length > 0) {
		return rawDisplay;
	}
	const home = domain.domainHome?.trim();
	if (home) {
		const folder = path.win32.basename(home.replace(/\/+$/, '')) || path.posix.basename(home);
		if (folder.length > 0) {
			return folder;
		}
	}
	return domain.adminServerName?.trim() || 'WebLogic Server';
}

export function getServerAliases(store?: StateStoreLike): ServerAliasMap {
	const raw = store?.get<unknown>(SERVER_ALIASES_STATE_KEY, {});
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return {};
	}
	const result: ServerAliasMap = {};
	for (const [key, val] of Object.entries(raw)) {
		if (typeof val === 'string' && val.trim().length > 0) {
			result[key] = val.trim();
		}
	}
	return result;
}

export function getServerDisplayName(
	domainPath: string,
	defaultDisplayName: string,
	aliases: Readonly<ServerAliasMap>,
	platform: NodeJS.Platform = process.platform
): string {
	const custom = aliases[normalizeDomainAliasKey(domainPath, platform)]?.trim();
	return custom && custom.length > 0 ? custom : defaultDisplayName;
}

export function applyServerAliasUpdate(
	aliases: Readonly<ServerAliasMap>,
	domainPath: string,
	newAlias: string | undefined,
	platform: NodeJS.Platform = process.platform
): ServerAliasMap {
	const targetKey = normalizeDomainAliasKey(domainPath, platform);
	const trimmed = newAlias?.trim() ?? '';
	const next: ServerAliasMap = {};
	for (const [existingKey, existingVal] of Object.entries(aliases)) {
		if (normalizeDomainAliasKey(existingKey, platform) === targetKey) {
			continue;
		}
		if (typeof existingVal === 'string' && existingVal.trim().length > 0) {
			next[existingKey] = existingVal.trim();
		}
	}
	if (trimmed.length > 0) {
		next[targetKey] = trimmed;
	}
	return next;
}

export async function setServerAlias(
	store: StateStoreLike,
	domainPath: string,
	newAlias: string | undefined,
	platform: NodeJS.Platform = process.platform
): Promise<ServerAliasMap> {
	const next = applyServerAliasUpdate(getServerAliases(store), domainPath, newAlias, platform);
	await store.update(SERVER_ALIASES_STATE_KEY, next);
	return next;
}
