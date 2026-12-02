import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import {
	mapAdminUrlToRestBaseUrl,
	WebLogicRestClient,
} from '../src/core/weblogic/weblogicRestClient';

const servers: http.Server[] = [];

async function startMockServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<string> {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			handler(req, res, Buffer.concat(chunks).toString('utf8'));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return `t3://127.0.0.1:${port}`;
}

after(async () => {
	await Promise.all(
		servers.map(
			(s) =>
				new Promise<void>((resolve) => {
					s.close(() => resolve());
				})
		)
	);
});

describe('weblogicRestClient', () => {
	it('maps t3/t3s/iiop/iiops admin URLs to http/https REST base URLs', () => {
		assert.equal(mapAdminUrlToRestBaseUrl('t3://127.0.0.1:7101/'), 'http://127.0.0.1:7101');
		assert.equal(mapAdminUrlToRestBaseUrl('t3s://localhost:7102'), 'https://localhost:7102');
		assert.equal(mapAdminUrlToRestBaseUrl('iiop://10.0.0.5:7001'), 'http://10.0.0.5:7001');
		assert.equal(mapAdminUrlToRestBaseUrl('iiops://host:7002'), 'https://host:7002');
		assert.equal(mapAdminUrlToRestBaseUrl('127.0.0.1:7101'), 'http://127.0.0.1:7101');
	});

	it('sends Basic Auth + X-Requested-By headers and merges appDeployments + runtime states', async () => {
		const capturedHeaders: http.IncomingHttpHeaders[] = [];
		const adminUrl = await startMockServer((req, res) => {
			capturedHeaders.push(req.headers);
			if (req.url === '/management/weblogic/latest/domainConfig/appDeployments?links=none') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						items: [
							{
								name: 'CFS',
								sourcePath: 'D:\\mywork\\CFS\\.jdev-vscode\\exploded\\CFS',
								stagingMode: 'nostage',
								moduleType: 'ear',
							},
							{
								name: 'LegacyApp#1.2',
								sourcePath: 'D:\\mywork\\Legacy.ear',
								stagingMode: 'stage',
								moduleType: 'ear',
							},
						],
					})
				);
				return;
			}
			if (
				req.url ===
				'/management/weblogic/latest/domainRuntime/deploymentManager/appDeploymentRuntimes?links=none'
			) {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						items: [
							{ name: 'CFS', state: 'STATE_ACTIVE' },
							{
								name: 'LegacyApp',
								applicationVersion: '1.2',
								targets: [{ state: 'STATE_FAILED' }],
							},
						],
					})
				);
				return;
			}
			res.writeHead(404).end();
		});

		const client = new WebLogicRestClient({
			adminUrl,
			username: 'weblogic',
			password: 'SecretPassword',
		});
		const result = await client.listAppDeployments();
		assert.equal(result.ok, true);
		assert.equal(result.isAuthError, false);
		assert.equal(result.fallbackToCli, false);
		assert.equal(result.data?.length, 2);

		assert.deepEqual(result.data?.[0], {
			name: 'CFS',
			state: 'STATE_ACTIVE',
			sourcePath: 'D:\\mywork\\CFS\\.jdev-vscode\\exploded\\CFS',
			stagingMode: 'nostage',
			moduleType: 'ear',
		});
		assert.deepEqual(result.data?.[1], {
			name: 'LegacyApp',
			appVersion: '1.2',
			state: 'STATE_FAILED',
			sourcePath: 'D:\\mywork\\Legacy.ear',
			stagingMode: 'stage',
			moduleType: 'ear',
		});

		for (const h of capturedHeaders) {
			assert.equal(h['x-requested-by'], 'vscode-jdeveloper');
			assert.equal(
				h.authorization,
				`Basic ${Buffer.from('weblogic:SecretPassword', 'utf8').toString('base64')}`
			);
		}
	});

	it('accepts shutdown HTTP 200 and ECONNRESET / socket hang up after request send', async () => {
		let capturedShutdownBody = '';
		const url200 = await startMockServer((req, res, body) => {
			if (
				req.method === 'POST' &&
				req.url ===
					'/management/weblogic/latest/domainRuntime/serverLifeCycleRuntimes/DefaultServer/shutdown'
			) {
				capturedShutdownBody = body;
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{}');
				return;
			}
			res.writeHead(404).end();
		});

		const client200 = new WebLogicRestClient({
			adminUrl: url200,
			username: 'weblogic',
			password: 'pw',
		});
		const res200 = await client200.shutdownServer('DefaultServer', false);
		assert.equal(res200.ok, true);
		assert.deepEqual(JSON.parse(capturedShutdownBody), {
			ignoreSessions: true,
			timeout: 10,
		});

		const urlReset = await startMockServer((req) => {
			req.socket.destroy();
		});
		const clientReset = new WebLogicRestClient({
			adminUrl: urlReset,
			username: 'weblogic',
			password: 'pw',
		});
		const resReset = await clientReset.shutdownServer('DefaultServer', false);
		assert.equal(resReset.ok, true);
		assert.equal(resReset.fallbackToCli, false);
	});

	it('retries shutdown with empty body on HTTP 400, recognizes SUSPENDING states, and supports forceShutdown', async () => {
		const bodies: Array<{ url: string; body: unknown }> = [];
		let attempt = 0;
		const adminUrl = await startMockServer((req, res, body) => {
			bodies.push({ url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
			if (
				req.url ===
				'/management/weblogic/latest/domainRuntime/serverLifeCycleRuntimes/DefaultServer/shutdown'
			) {
				attempt++;
				if (attempt === 1) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ detail: 'Unknown parameters' }));
					return;
				}
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{}');
				return;
			}
			if (
				req.url ===
				'/management/weblogic/latest/domainRuntime/serverLifeCycleRuntimes/DefaultServer/forceShutdown'
			) {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{}');
				return;
			}
			res.writeHead(404).end();
		});

		const client = new WebLogicRestClient({ adminUrl, username: 'weblogic', password: 'pw' });
		const retryRes = await client.shutdownServer('DefaultServer', false);
		assert.equal(retryRes.ok, true);
		assert.equal(bodies.length, 2);
		assert.deepEqual(bodies[0].body, { ignoreSessions: true, timeout: 10 });
		assert.deepEqual(bodies[1].body, {});

		const forceRes = await client.shutdownServer('DefaultServer', true);
		assert.equal(forceRes.ok, true);
		assert.match(bodies[2].url, /\/forceShutdown$/);
		assert.deepEqual(bodies[2].body, {});

		const suspendingUrl = await startMockServer((_req, res) => {
			res.writeHead(500, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					detail: 'java.lang.IllegalStateException: trying to set illegal state, present state SUSPENDING',
				})
			);
		});
		const suspClient = new WebLogicRestClient({ adminUrl: suspendingUrl, username: 'weblogic', password: 'pw' });
		const suspRes = await suspClient.shutdownServer('DefaultServer', false);
		assert.equal(suspRes.ok, true);
		assert.equal(suspRes.alreadyStopping, true);
		assert.equal(suspRes.fallbackToCli, false);
	});

	it('polls HTTP 202 deployment jobs until completed and sends exact WLS 12.2.1.4 deploy/redeploy signatures', async () => {
		let pollCount = 0;
		const deployBodies: Array<Record<string, unknown>> = [];
		const redeployBodies: Array<Record<string, unknown>> = [];
		const adminUrl = await startMockServer((req, res, body) => {
			if (
				req.method === 'POST' &&
				req.url === '/management/weblogic/latest/domainRuntime/deploymentManager/deploy'
			) {
				deployBodies.push(JSON.parse(body) as Record<string, unknown>);
				res.writeHead(202, {
					'Content-Type': 'application/json',
					Location: '/management/weblogic/latest/domainRuntime/deploymentManager/jobs/job-1',
				});
				res.end('{}');
				return;
			}
			if (
				req.method === 'GET' &&
				req.url === '/management/weblogic/latest/domainRuntime/deploymentManager/jobs/job-1'
			) {
				pollCount++;
				res.writeHead(200, { 'Content-Type': 'application/json' });
				if (pollCount % 2 === 1) {
					res.end(JSON.stringify({ completed: false, state: 'STATE_RUNNING' }));
				} else {
					res.end(JSON.stringify({ completed: true, progress: 'success', state: 'STATE_COMPLETED' }));
				}
				return;
			}
			if (
				req.method === 'POST' &&
				req.url ===
					'/management/weblogic/latest/domainRuntime/deploymentManager/appDeploymentRuntimes/CFS/redeploy'
			) {
				redeployBodies.push(JSON.parse(body) as Record<string, unknown>);
				res.writeHead(202, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						links: [{ rel: 'self', href: '/management/weblogic/latest/jobs/fail-1' }],
					})
				);
				return;
			}
			if (
				req.method === 'POST' &&
				req.url ===
					'/management/weblogic/latest/domainRuntime/deploymentManager/appDeploymentRuntimes/RETRYAPP/redeploy'
			) {
				redeployBodies.push(JSON.parse(body) as Record<string, unknown>);
				if (redeployBodies.length === 2) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ detail: 'Parameter mismatch' }));
					return;
				}
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{}');
				return;
			}
			if (req.method === 'GET' && req.url === '/management/weblogic/latest/jobs/fail-1') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						completed: true,
						progress: 'failed',
						state: 'STATE_FAILED',
						detail: '[Deployer:149080]Cannot change staging mode',
					})
				);
				return;
			}
			res.writeHead(404).end();
		});

		const client = new WebLogicRestClient({
			adminUrl,
			username: 'weblogic',
			password: 'pw',
			pollIntervalMs: 10,
			jobTimeoutMs: 2000,
		});

		const deployOk = await client.deployApp('CFS', 'D:\\mywork\\exploded\\CFS', 'DefaultServer', true);
		assert.equal(deployOk.ok, true);
		assert.equal(pollCount, 2);
		assert.deepEqual(deployBodies[0], {
			name: 'CFS',
			applicationPath: 'D:\\mywork\\exploded\\CFS',
			targets: ['DefaultServer'],
			plan: null,
			deploymentOptions: { stageMode: 'nostage' },
		});

		const deployStageOk = await client.deployApp('CFS', 'D:\\mywork\\CFS.ear', 'DefaultServer', false);
		assert.equal(deployStageOk.ok, true);
		assert.deepEqual(deployBodies[1], {
			name: 'CFS',
			applicationPath: 'D:\\mywork\\CFS.ear',
			targets: ['DefaultServer'],
			plan: null,
			deploymentOptions: {},
		});

		const redeployFail = await client.redeployApp('CFS', 'DefaultServer');
		assert.equal(redeployFail.ok, false);
		assert.equal(redeployFail.fallbackToCli, false);
		assert.ok(redeployFail.message?.includes('149080'));
		assert.deepEqual(redeployBodies[0], {
			targets: ['DefaultServer'],
			plan: null,
			deploymentOptions: {},
		});

		const redeployRetryOk = await client.redeployApp('RETRYAPP', 'DefaultServer');
		assert.equal(redeployRetryOk.ok, true);
		assert.deepEqual(redeployBodies[1], {
			targets: ['DefaultServer'],
			plan: null,
			deploymentOptions: {},
		});
		assert.deepEqual(redeployBodies[2], {});
	});

	it('polls HTTP 200 incomplete deployment jobs (rel=status) until terminal completed state', async () => {
		let statusPolls = 0;
		const adminUrl = await startMockServer((req, res) => {
			if (
				req.method === 'POST' &&
				req.url === '/management/weblogic/latest/domainRuntime/deploymentManager/deploy'
			) {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						completed: false,
						state: 'STATE_RUNNING',
						links: [
							{
								rel: 'status',
								href: '/management/weblogic/latest/domainRuntime/deploymentManager/jobs/async-200',
							},
						],
					})
				);
				return;
			}
			if (
				req.method === 'GET' &&
				req.url === '/management/weblogic/latest/domainRuntime/deploymentManager/jobs/async-200'
			) {
				statusPolls++;
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					statusPolls < 2
						? JSON.stringify({ completed: false, progress: 'processing', state: 'STATE_RUNNING' })
						: JSON.stringify({ completed: true, progress: 'success', state: 'STATE_COMPLETED' })
				);
				return;
			}
			res.writeHead(404).end();
		});

		const client = new WebLogicRestClient({
			adminUrl,
			username: 'weblogic',
			password: 'pw',
			pollIntervalMs: 10,
			jobTimeoutMs: 2000,
		});
		const res = await client.deployApp('CFS', 'D:\\mywork\\exploded\\CFS', 'DefaultServer', true);
		assert.equal(res.ok, true);
		assert.equal(statusPolls, 2);
	});

	it('extracts nested o:errorDetails and wls:detail alongside top-level REST detail', async () => {
		const url = await startMockServer((_req, res) => {
			res.writeHead(500, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					detail: 'java.lang.RuntimeException:',
					'o:errorDetails': [
						{ 'wls:detail': 'Deployment plan file not readable' },
					],
				})
			);
		});
		const client = new WebLogicRestClient({ adminUrl: url, username: 'weblogic', password: 'pw' });
		const res = await client.deployApp('RPS', 'D:\\mywork\\exploded\\RPS', 'DefaultServer', true);
		assert.equal(res.ok, false);
		assert.equal(res.fallbackToCli, false);
		assert.ok(res.message?.includes('java.lang.RuntimeException:'));
		assert.ok(res.message?.includes('Deployment plan file not readable'));
	});

	it('classifies HTTP 401 as auth error without CLI fallback and 404/415 as CLI fallback', async () => {
		const url401 = await startMockServer((_req, res) => {
			res.writeHead(401, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ detail: 'Invalid credentials' }));
		});
		const c401 = new WebLogicRestClient({ adminUrl: url401, username: 'weblogic', password: 'bad' });
		const r401 = await c401.listAppDeployments();
		assert.equal(r401.ok, false);
		assert.equal(r401.isAuthError, true);
		assert.equal(r401.fallbackToCli, false);

		const url415 = await startMockServer((_req, res) => {
			res.writeHead(415, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ detail: 'Unsupported Media Type' }));
		});
		const c415 = new WebLogicRestClient({ adminUrl: url415, username: 'weblogic', password: 'pw' });
		const r415 = await c415.undeployApp('CFS', '20261105_v1');
		assert.equal(r415.ok, false);
		assert.equal(r415.isAuthError, false);
		assert.equal(r415.fallbackToCli, true);

		const url404 = await startMockServer((_req, res) => {
			res.writeHead(404).end();
		});
		const c404 = new WebLogicRestClient({ adminUrl: url404, username: 'weblogic', password: 'pw' });
		const r404 = await c404.redeployApp('CFS', 'DefaultServer');
		assert.equal(r404.ok, false);
		assert.equal(r404.isAuthError, false);
		assert.equal(r404.fallbackToCli, true);
	});
});
