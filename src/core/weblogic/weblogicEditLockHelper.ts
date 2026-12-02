import * as http from 'http';
import * as https from 'https';
import {
	matchesExistingExplodedDeployment,
	normalizeComparablePath,
} from './weblogicCommandBuilder';
import { WebLogicAppDeployment } from './weblogicDomainInspector';
import { parseVersionedAppReference } from './weblogicOutputParser';
import type { WebLogicRestAppInfo } from './weblogicRestClient';

export interface WebLogicEditLockStatus {
	reachable: boolean; locked: boolean; lockOwner?: string;
	exclusive?: boolean; hasChanges?: boolean; cancelled: boolean;
}
export interface TryReleaseEditLockOptions {
	adminUrl: string; username: string; password: string;
	requestTimeoutMs?: number; rejectUnauthorized?: boolean;
}
export interface SkipRedundantDeployOptions {
	appName: string; explodedDir: string;
	configApps: readonly WebLogicAppDeployment[];
	liveApps?: readonly string[]; liveAppDetails?: readonly WebLogicRestAppInfo[];
	domainHome?: string; hasExistingMetadata: boolean; platform?: NodeJS.Platform;
}
export interface SkipRedundantDeployResult { skip: boolean; reason?: string; matchedViaLiveDetails?: boolean; }

export function mapAdminUrlToRestBaseUrl(adminUrl: string): string {
	const t = adminUrl.trim().replace(/\/+$/, '');
	if (/^t3s:\/\//i.test(t)) { return t.replace(/^t3s:\/\//i, 'https://'); }
	if (/^iiops:\/\//i.test(t)) { return t.replace(/^iiops:\/\//i, 'https://'); }
	if (/^t3:\/\//i.test(t)) { return t.replace(/^t3:\/\//i, 'http://'); }
	if (/^iiop:\/\//i.test(t)) { return t.replace(/^iiop:\/\//i, 'http://'); }
	return /^https?:\/\//i.test(t) ? t : `http://${t}`;
}

export function isRestAsyncJobPending(statusCode: number | undefined, data: unknown): boolean {
	if (statusCode === 202) { return true; }
	if (!statusCode || statusCode < 200 || statusCode >= 300 || typeof data !== 'object' || data === null || Array.isArray(data)) {
		return false;
	}
	const rec = data as Record<string, unknown>;
	if (rec.completed === false) { return true; }
	if (typeof rec.progress === 'string' && rec.progress.trim().toLowerCase() === 'processing') { return true; }
	const upperState = typeof rec.state === 'string' ? rec.state.trim().toUpperCase() : '';
	return upperState === 'STATE_NEW' || upperState === 'STATE_RUNNING';
}

function sendChangeManagerJson(
	method: 'GET' | 'POST',
	fullUrl: string,
	authHeader: string,
	timeoutMs: number,
	rejectUnauthorized: boolean,
	body?: Record<string, unknown>
): Promise<{ ok: boolean; statusCode?: number; data?: Record<string, unknown> }> {
	const url = new URL(fullUrl);
	const isHttps = url.protocol === 'https:';
	const payload = body !== undefined ? JSON.stringify(body) : undefined;
	return new Promise((resolve) => {
		let settled = false;
		const finish = (res: { ok: boolean; statusCode?: number; data?: Record<string, unknown> }): void => {
			if (!settled) { settled = true; resolve(res); }
		};
		const headers: Record<string, string> = {
			Authorization: authHeader,
			Accept: 'application/json',
			'X-Requested-By': 'vscode-jdeveloper',
			...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload, 'utf8')) } : {}),
		};
		const req = (isHttps ? https : http).request(
			{
				protocol: url.protocol, hostname: url.hostname, method, headers,
				port: url.port ? Number(url.port) : isHttps ? 443 : 80,
				path: `${url.pathname}${url.search}`, timeout: timeoutMs,
				...(isHttps ? { rejectUnauthorized } : {}),
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (c: Buffer) => chunks.push(c));
				res.on('end', () => {
					const raw = Buffer.concat(chunks).toString('utf8').trim();
					let parsed: Record<string, unknown> | undefined;
					if (raw) {
						try {
							const v = JSON.parse(raw) as unknown;
							if (typeof v === 'object' && v !== null && !Array.isArray(v)) { parsed = v as Record<string, unknown>; }
						} catch { /* ignore invalid JSON */ }
					}
					const code = res.statusCode ?? 0;
					finish({ ok: code >= 200 && code < 300, statusCode: code, data: parsed });
				});
			}
		);
		req.on('timeout', () => req.destroy());
		req.on('error', () => finish({ ok: false }));
		if (payload !== undefined) { req.write(payload); }
		req.end();
	});
}

/**
 * Queries `/management/weblogic/latest/edit/changeManager` and safely cancels a stale lock
 * ONLY when held by the same admin user with no pending configuration edits.
 */
export async function tryReleaseStaleEditLock(options: TryReleaseEditLockOptions): Promise<WebLogicEditLockStatus> {
	const baseUrl = mapAdminUrlToRestBaseUrl(options.adminUrl);
	const authHeader = `Basic ${Buffer.from(`${options.username}:${options.password}`, 'utf8').toString('base64')}`;
	const timeoutMs = options.requestTimeoutMs ?? 4000;
	const rejectUnauthorized = options.rejectUnauthorized === true;
	const cmRes = await sendChangeManagerJson('GET', `${baseUrl}/management/weblogic/latest/edit/changeManager`, authHeader, timeoutMs, rejectUnauthorized);
	if (!cmRes.ok || !cmRes.data) { return { reachable: cmRes.statusCode !== undefined, locked: false, cancelled: false }; }
	const locked = cmRes.data.locked === true;
	const lockOwner = typeof cmRes.data.lockOwner === 'string' ? cmRes.data.lockOwner.trim() : undefined;
	const exclusive = typeof cmRes.data.exclusive === 'boolean' ? cmRes.data.exclusive : undefined;
	const hasChanges = cmRes.data.hasChanges === true;
	const sameOwner = Boolean(lockOwner && lockOwner.toLowerCase() === options.username.trim().toLowerCase());
	if (!locked || !sameOwner || hasChanges) {
		return { reachable: true, locked, lockOwner, exclusive, hasChanges, cancelled: false };
	}
	const cancelRes = await sendChangeManagerJson('POST', `${baseUrl}/management/weblogic/latest/edit/changeManager/cancelEdit`, authHeader, timeoutMs, rejectUnauthorized, {});
	return { reachable: true, locked, lockOwner, exclusive, hasChanges: false, cancelled: cancelRes.ok };
}

/**
 * Determines whether a repeat Fast-Dev Run can skip WebLogic deploy/redeploy completely because
 * the target app is already active in `-nostage` exploded mode at the exact same directory.
 */
export function shouldSkipRedundantExplodedDeploy(options: SkipRedundantDeployOptions): SkipRedundantDeployResult {
	if (!options.hasExistingMetadata) { return { skip: false, reason: 'missing exploded metadata' }; }
	const platform = options.platform ?? process.platform;
	const lowerApp = options.appName.trim().toLowerCase();
	const details = options.liveAppDetails ?? [];
	const liveApps = options.liveApps ?? [];
	const unversionedDetail = details.find((d) => {
		const ref = parseVersionedAppReference(d.name);
		return ref.name.toLowerCase() === lowerApp && !ref.appVersion && !d.appVersion;
	});
	const hasActiveState = (state: string | undefined): boolean => !state || /(?:^|_)ACTIVE$/i.test(state.trim());
	const confirmedLiveActive = unversionedDetail
		? hasActiveState(unversionedDetail.state)
		: liveApps.some((entry) => {
				const ref = parseVersionedAppReference(entry);
				return ref.name.toLowerCase() === lowerApp && !ref.appVersion;
			});

	const explodedMatch = matchesExistingExplodedDeployment({
		appName: options.appName, explodedDir: options.explodedDir, configApps: options.configApps,
		liveApps, domainHome: options.domainHome, platform,
	});
	if (explodedMatch.matches && confirmedLiveActive) { return { skip: true }; }

	const hasVersionedLive = liveApps.some((e) => {
		const ref = parseVersionedAppReference(e);
		return ref.name.toLowerCase() === lowerApp && Boolean(ref.appVersion);
	});
	if (!hasVersionedLive && unversionedDetail?.sourcePath && hasActiveState(unversionedDetail.state)) {
		const stageMode = unversionedDetail.stagingMode?.trim().toLowerCase();
		if (!stageMode || stageMode === 'nostage') {
			const liveKey = normalizeComparablePath(unversionedDetail.sourcePath, options.domainHome, platform);
			const targetKey = normalizeComparablePath(options.explodedDir, undefined, platform);
			if (liveKey === targetKey) { return { skip: true, matchedViaLiveDetails: true }; }
		}
	}
	return { skip: false, reason: explodedMatch.reason ?? 'application is not active at exploded directory' };
}
