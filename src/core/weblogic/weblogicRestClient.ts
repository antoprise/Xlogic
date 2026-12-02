import * as http from 'http';
import * as https from 'https';
import {
	isServerAlreadyStoppingError,
	parseVersionedAppReference,
} from './weblogicOutputParser';

export interface WebLogicRestAppInfo {
	name: string;
	appVersion?: string;
	state?: string;
	sourcePath?: string;
	stagingMode?: string;
	moduleType?: string;
}

export interface WebLogicRestResult<T = void> {
	ok: boolean;
	alreadyStopping?: boolean;
	data?: T;
	statusCode?: number;
	message?: string;
	isAuthError: boolean;
	fallbackToCli: boolean;
}

export interface WebLogicRestClientOptions {
	adminUrl: string;
	username: string;
	password: string;
	requestTimeoutMs?: number;
	pollIntervalMs?: number;
	jobTimeoutMs?: number;
	rejectUnauthorized?: boolean;
}

interface HttpJsonResponse {
	ok: boolean;
	statusCode?: number;
	headers: http.IncomingHttpHeaders;
	data?: unknown;
	rawText?: string;
	networkErrorCode?: string;
	requestSent: boolean;
	errorMessage?: string;
}

const FALLBACK_STATUSES = new Set([400, 403, 404, 405, 415, 501]);

export function mapAdminUrlToRestBaseUrl(adminUrl: string): string {
	const trimmed = adminUrl.trim().replace(/\/+$/, '');
	if (/^t3s:\/\//i.test(trimmed)) { return trimmed.replace(/^t3s:\/\//i, 'https://'); }
	if (/^iiops:\/\//i.test(trimmed)) { return trimmed.replace(/^iiops:\/\//i, 'https://'); }
	if (/^t3:\/\//i.test(trimmed)) { return trimmed.replace(/^t3:\/\//i, 'http://'); }
	if (/^iiop:\/\//i.test(trimmed)) { return trimmed.replace(/^iiop:\/\//i, 'http://'); }
	return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
	return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function readStr(obj: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
	if (!obj) { return undefined; }
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === 'string' && v.trim().length > 0) { return v.trim(); }
	}
	return undefined;
}

function extractRestErrorMessage(data: unknown, rawText?: string, statusCode?: number): string {
	const rec = asRecord(data);
	const keys = ['wls:detail', 'detail', 'message', 'error', 'title'];
	const direct = readStr(rec, ...keys);
	const nested: string[] = [];
	const push = (v: string | undefined): void => {
		if (v && !nested.includes(v) && (!direct || !direct.includes(v))) { nested.push(v); }
	};
	push(readStr(asRecord(rec?.error), ...keys));
	if (rec && Array.isArray(rec['o:errorDetails'])) {
		for (const item of rec['o:errorDetails']) {
			const itemRec = asRecord(item);
			push(readStr(itemRec, ...keys));
			push(readStr(asRecord(itemRec?.['o:errorDetails']), ...keys));
		}
	}
	if (direct && nested.length > 0) { return `${direct} (${nested.join('; ')})`; }
	if (direct) { return direct; }
	if (nested.length > 0) { return nested.join('; '); }
	if (rawText?.trim()) {
		const line = rawText.trim().split(/\r?\n/)[0];
		return line.length > 220 ? `${line.slice(0, 217)}...` : line;
	}
	return statusCode ? `WebLogic REST HTTP ${statusCode}` : 'WebLogic REST request failed';
}

function resolveJobUrl(res: HttpJsonResponse, baseUrl: string): string | undefined {
	const rawLoc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
	if (rawLoc?.trim()) { return new URL(rawLoc.trim(), baseUrl).toString(); }
	const rec = asRecord(res.data);
	const href = readStr(rec, 'href');
	if (href) { return new URL(href, baseUrl).toString(); }
	if (rec && Array.isArray(rec.links)) {
		for (const link of rec.links) {
			const linkRec = asRecord(link);
			const rel = readStr(linkRec, 'rel')?.toLowerCase();
			const linkHref = readStr(linkRec, 'href');
			if (linkHref && (rel === 'self' || rel === 'job')) { return new URL(linkHref, baseUrl).toString(); }
		}
	}
	return undefined;
}

function classifyHttpError<T = void>(res: HttpJsonResponse): WebLogicRestResult<T> {
	if (res.statusCode === 401) {
		return { ok: false, statusCode: 401, isAuthError: true, fallbackToCli: false, message: extractRestErrorMessage(res.data, res.rawText, 401) };
	}
	return {
		ok: false,
		statusCode: res.statusCode,
		isAuthError: false,
		fallbackToCli: res.statusCode === undefined || FALLBACK_STATUSES.has(res.statusCode),
		message: res.errorMessage ?? extractRestErrorMessage(res.data, res.rawText, res.statusCode),
	};
}

export class WebLogicRestClient {
	private readonly baseUrl: string;
	private readonly authHeader: string;
	private readonly requestTimeoutMs: number;
	private readonly pollIntervalMs: number;
	private readonly jobTimeoutMs: number;
	private readonly rejectUnauthorized: boolean;

	constructor(options: WebLogicRestClientOptions) {
		this.baseUrl = mapAdminUrlToRestBaseUrl(options.adminUrl);
		this.authHeader = `Basic ${Buffer.from(`${options.username}:${options.password}`, 'utf8').toString('base64')}`;
		this.requestTimeoutMs = options.requestTimeoutMs ?? 8000;
		this.pollIntervalMs = options.pollIntervalMs ?? 250;
		this.jobTimeoutMs = options.jobTimeoutMs ?? 90_000;
		this.rejectUnauthorized = options.rejectUnauthorized === true;
	}

	async listAppDeployments(): Promise<WebLogicRestResult<WebLogicRestAppInfo[]>> {
		const [cfgRes, rtRes] = await Promise.all([
			this.requestJson('GET', '/management/weblogic/latest/domainConfig/appDeployments?links=none'),
			this.requestJson('GET', '/management/weblogic/latest/domainRuntime/deploymentManager/appDeploymentRuntimes?links=none'),
		]);
		if (cfgRes.statusCode === 401) { return classifyHttpError<WebLogicRestAppInfo[]>(cfgRes); }
		if (rtRes.statusCode === 401) { return classifyHttpError<WebLogicRestAppInfo[]>(rtRes); }
		if (!cfgRes.ok && !rtRes.ok) { return classifyHttpError<WebLogicRestAppInfo[]>(rtRes.statusCode ? rtRes : cfgRes); }

		const byKey = new Map<string, WebLogicRestAppInfo>();
		const collect = (res: HttpJsonResponse, isRuntime: boolean): void => {
			const items = asRecord(res.data)?.items;
			if (!Array.isArray(items)) { return; }
			for (const entry of items) {
				const raw = asRecord(entry);
				const rawName = readStr(raw, 'name');
				if (!raw || !rawName) { continue; }
				const parsed = parseVersionedAppReference(rawName);
				const appVersion = readStr(raw, 'applicationVersion', 'versionIdentifier') ?? parsed.appVersion;
				const key = `${parsed.name.toLowerCase()}#${(appVersion ?? '').toLowerCase()}`;
				const info = byKey.get(key) ?? { name: parsed.name, ...(appVersion ? { appVersion } : {}) };
				const targetState = Array.isArray(raw.targets) ? readStr(asRecord(raw.targets[0]), 'state') : undefined;
				const state = readStr(raw, 'deploymentState', 'state') ?? targetState;
				if (state) { info.state = state; }
				if (!isRuntime) {
					info.sourcePath = readStr(raw, 'sourcePath', 'absoluteSourcePath') ?? info.sourcePath;
					info.stagingMode = readStr(raw, 'stagingMode') ?? info.stagingMode;
					info.moduleType = readStr(raw, 'moduleType') ?? info.moduleType;
				}
				byKey.set(key, info);
			}
		};
		collect(cfgRes, false);
		collect(rtRes, true);
		return { ok: true, data: Array.from(byKey.values()), isAuthError: false, fallbackToCli: false };
	}

	async shutdownServer(serverName: string, force = false): Promise<WebLogicRestResult<void>> {
		const action = force ? 'forceShutdown' : 'shutdown';
		const endpoint = `/management/weblogic/latest/domainRuntime/serverLifeCycleRuntimes/${encodeURIComponent(serverName)}/${action}`;
		const payload: Record<string, unknown> = force ? {} : { ignoreSessions: true, timeout: 10 };

		let res = await this.requestJson('POST', endpoint, payload);
		let evaluated = this.evaluateShutdownResponse(res);
		if (evaluated) { return evaluated; }
		if (!force && res.statusCode === 400) {
			res = await this.requestJson('POST', endpoint, {});
			evaluated = this.evaluateShutdownResponse(res);
			if (evaluated) { return evaluated; }
		}
		return classifyHttpError<void>(res);
	}

	private evaluateShutdownResponse(res: HttpJsonResponse): WebLogicRestResult<void> | undefined {
		if (res.requestSent && (res.networkErrorCode === 'ECONNRESET' || /socket\s+hang\s+up|ECONNRESET/i.test(res.errorMessage ?? ''))) {
			return { ok: true, isAuthError: false, fallbackToCli: false, message: 'Shutdown accepted (server closed connection).' };
		}
		if (res.ok) { return { ok: true, statusCode: res.statusCode, isAuthError: false, fallbackToCli: false }; }
		const errMsg = extractRestErrorMessage(res.data, res.rawText, res.statusCode);
		const combinedText = `${errMsg}\n${res.rawText ?? ''}`;
		if (isServerAlreadyStoppingError(combinedText) || /\b(?:SUSPENDING|FORCE_SUSPENDING|SHUTTING_DOWN)\b/i.test(combinedText)) {
			return { ok: true, alreadyStopping: true, statusCode: res.statusCode, isAuthError: false, fallbackToCli: false, message: errMsg };
		}
		return undefined;
	}

	async deployApp(name: string, applicationPath: string, targetServer: string, nostage: boolean): Promise<WebLogicRestResult<void>> {
		const deploymentOptions: Record<string, string> = nostage ? { stageMode: 'nostage' } : {};
		const body: Record<string, unknown> = { name, applicationPath, targets: [targetServer], plan: null, deploymentOptions };
		return this.handleAsyncResult(await this.requestJson('POST', '/management/weblogic/latest/domainRuntime/deploymentManager/deploy', body));
	}

	async redeployApp(name: string, targetServer: string): Promise<WebLogicRestResult<void>> {
		const endpoint = `/management/weblogic/latest/domainRuntime/deploymentManager/appDeploymentRuntimes/${encodeURIComponent(name)}/redeploy`;
		let res = await this.requestJson('POST', endpoint, { targets: [targetServer], plan: null, deploymentOptions: {} });
		if (!res.ok && res.statusCode === 400) {
			res = await this.requestJson('POST', endpoint, {});
		}
		return this.handleAsyncResult(res);
	}

	async undeployApp(name: string, appVersion?: string): Promise<WebLogicRestResult<void>> {
		const fullId = appVersion?.trim() ? `${name}#${appVersion.trim()}` : name;
		const res = await this.requestJson('POST', `/management/weblogic/latest/domainRuntime/deploymentManager/appDeploymentRuntimes/${encodeURIComponent(fullId)}/undeploy`, {});
		if (!res.ok && appVersion?.trim() && (res.statusCode === 400 || res.statusCode === 404)) {
			return { ok: false, statusCode: res.statusCode, isAuthError: false, fallbackToCli: true, message: extractRestErrorMessage(res.data, res.rawText, res.statusCode) };
		}
		return this.handleAsyncResult(res);
	}

	private async handleAsyncResult(res: HttpJsonResponse): Promise<WebLogicRestResult<void>> {
		if (!res.ok) { return classifyHttpError<void>(res); }
		if (res.statusCode !== 202) { return { ok: true, statusCode: res.statusCode, isAuthError: false, fallbackToCli: false }; }
		const jobUrl = resolveJobUrl(res, this.baseUrl);
		if (!jobUrl) { return { ok: false, statusCode: 202, isAuthError: false, fallbackToCli: true, message: 'HTTP 202 response omitted deployment job URL.' }; }

		const deadline = Date.now() + this.jobTimeoutMs;
		while (Date.now() < deadline) {
			const jobRes = await this.requestJson('GET', jobUrl);
			if (!jobRes.ok) { return classifyHttpError<void>(jobRes); }
			const rec = asRecord(jobRes.data);
			const completed = rec?.completed === true;
			const progress = readStr(rec, 'progress')?.toLowerCase();
			const state = readStr(rec, 'state')?.toUpperCase();
			if (progress === 'failed' || state === 'STATE_FAILED' || (completed && rec?.error)) {
				return { ok: false, statusCode: jobRes.statusCode, isAuthError: false, fallbackToCli: false, message: extractRestErrorMessage(jobRes.data, jobRes.rawText, jobRes.statusCode) };
			}
			if (completed || progress === 'success' || state === 'STATE_COMPLETED') {
				return { ok: true, statusCode: jobRes.statusCode, isAuthError: false, fallbackToCli: false };
			}
			await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
		}
		return { ok: false, isAuthError: false, fallbackToCli: true, message: `Timed out waiting for WebLogic REST deployment job after ${this.jobTimeoutMs}ms.` };
	}

	private requestJson(method: 'GET' | 'POST', pathOrUrl: string, body?: Record<string, unknown>): Promise<HttpJsonResponse> {
		const url = new URL(/^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`);
		const isHttps = url.protocol === 'https:';
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		return new Promise<HttpJsonResponse>((resolve) => {
			let settled = false;
			let requestSent = false;
			const finish = (result: HttpJsonResponse): void => {
				if (!settled) { settled = true; resolve(result); }
			};
			const headers: Record<string, string> = {
				Authorization: this.authHeader,
				Accept: 'application/json',
				'X-Requested-By': 'vscode-jdeveloper',
				...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload, 'utf8')) } : {}),
			};
			const reqOpts: https.RequestOptions = {
				protocol: url.protocol, hostname: url.hostname, method, headers,
				port: url.port ? Number(url.port) : isHttps ? 443 : 80,
				path: `${url.pathname}${url.search}`, timeout: this.requestTimeoutMs,
				...(isHttps ? { rejectUnauthorized: this.rejectUnauthorized } : {}),
			};
			const req = (isHttps ? https : http).request(reqOpts, (res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					const rawText = Buffer.concat(chunks).toString('utf8');
					let data: unknown;
					if (rawText.trim()) { try { data = JSON.parse(rawText); } catch { data = undefined; } }
					const code = res.statusCode ?? 0;
					finish({ ok: code >= 200 && code < 300, statusCode: code, headers: res.headers, data, rawText, requestSent });
				});
			});
			req.on('timeout', () => req.destroy(new Error(`Request timed out after ${this.requestTimeoutMs}ms`)));
			req.on('error', (err: NodeJS.ErrnoException) => finish({ ok: false, headers: {}, networkErrorCode: err.code, requestSent, errorMessage: err.message }));
			if (payload !== undefined) { req.write(payload); }
			req.end(() => { requestSent = true; });
			requestSent = true;
		});
	}
}
