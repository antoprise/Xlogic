import * as assert from 'assert';
import * as http from 'http';
import { afterEach, describe, it } from 'node:test';
import {
	buildWebLogicDeployerCommand,
	isEditLockError,
} from '../src/core/weblogic/weblogicCommandBuilder';
import {
	shouldSkipRedundantExplodedDeploy,
	tryReleaseStaleEditLock,
} from '../src/core/weblogic/weblogicEditLockHelper';

describe('weblogicEditLockHelper', () => {
	const servers: http.Server[] = [];

	afterEach(async () => {
		await Promise.all(
			servers.splice(0).map(
				(srv) =>
					new Promise<void>((resolve) => {
						srv.close(() => resolve());
					})
			)
		);
	});

	async function startMockServer(
		handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
	): Promise<string> {
		const server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (chunk: Buffer) => chunks.push(chunk));
			req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const addr = server.address();
		const port = typeof addr === 'object' && addr ? addr.port : 0;
		return `http://127.0.0.1:${port}`;
	}

	it('detects [Deployer:149163] edit lock contention and builds -usenonexclusivelock retry args', () => {
		assert.equal(
			isEditLockError(
				'[Deployer:149163]The domain edit lock is owned by another session in non-exclusive mode.'
			),
			true
		);
		assert.equal(isEditLockError('Authentication denied for user weblogic'), false);

		const normalSpec = buildWebLogicDeployerCommand({
			javaHome: 'C:\\Java\\jdk8',
			weblogicJarPath: 'C:\\Oracle\\wlserver\\server\\lib\\weblogic.jar',
			adminUrl: 't3://localhost:7101',
			username: 'weblogic',
			password: 'pw',
			action: 'redeploy',
			appName: 'CFS',
			targetServer: 'DefaultServer',
			platform: 'win32',
		});
		assert.equal(normalSpec.args.includes('-usenonexclusivelock'), false);

		const lockRetrySpec = buildWebLogicDeployerCommand({
			javaHome: 'C:\\Java\\jdk8',
			weblogicJarPath: 'C:\\Oracle\\wlserver\\server\\lib\\weblogic.jar',
			adminUrl: 't3://localhost:7101',
			username: 'weblogic',
			password: 'pw',
			action: 'redeploy',
			appName: 'CFS',
			targetServer: 'DefaultServer',
			useNonExclusiveLock: true,
			platform: 'win32',
		});
		assert.equal(lockRetrySpec.args.includes('-usenonexclusivelock'), true);
	});

	it('cancels stale same-owner edit lock only when hasChanges=false and preserves active edits or other owners', async () => {
		let cancelCalls = 0;
		const adminUrl = await startMockServer((req, res) => {
			if (req.method === 'GET' && req.url === '/management/weblogic/latest/edit/changeManager') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						locked: true,
						lockOwner: 'weblogic',
						exclusive: false,
						hasChanges: false,
					})
				);
				return;
			}
			if (req.method === 'POST' && req.url === '/management/weblogic/latest/edit/changeManager/cancelEdit') {
				cancelCalls++;
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{}');
				return;
			}
			res.writeHead(404).end();
		});

		const released = await tryReleaseStaleEditLock({
			adminUrl,
			username: 'weblogic',
			password: 'pw',
		});
		assert.equal(released.reachable, true);
		assert.equal(released.cancelled, true);
		assert.equal(cancelCalls, 1);

		let unsafeCancelCalls = 0;
		const dirtyUrl = await startMockServer((req, res) => {
			if (req.method === 'GET' && req.url === '/management/weblogic/latest/edit/changeManager') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ locked: true, lockOwner: 'weblogic', hasChanges: true }));
				return;
			}
			unsafeCancelCalls++;
			res.writeHead(200).end('{}');
		});
		const keptDirty = await tryReleaseStaleEditLock({
			adminUrl: dirtyUrl,
			username: 'weblogic',
			password: 'pw',
		});
		assert.equal(keptDirty.cancelled, false);
		assert.equal(unsafeCancelCalls, 0);

		const otherOwnerUrl = await startMockServer((req, res) => {
			if (req.method === 'GET' && req.url === '/management/weblogic/latest/edit/changeManager') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ locked: true, lockOwner: 'otherAdmin', hasChanges: false }));
				return;
			}
			unsafeCancelCalls++;
			res.writeHead(200).end('{}');
		});
		const keptOther = await tryReleaseStaleEditLock({
			adminUrl: otherOwnerUrl,
			username: 'weblogic',
			password: 'pw',
		});
		assert.equal(keptOther.cancelled, false);
		assert.equal(unsafeCancelCalls, 0);
	});

	it('skips redundant WebLogic deploy only when active unversioned -nostage app matches explodedDir', () => {
		const explodedDir = 'D:\\mywork\\CFS\\.jdev-vscode\\exploded\\CFS';
		const domainHome = 'C:\\Users\\admin\\xlogic_domains\\XlogicDomain';

		const skipViaConfig = shouldSkipRedundantExplodedDeploy({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS', sourcePath: explodedDir, stagingMode: 'nostage' }],
			liveApps: ['CFS'],
			domainHome,
			hasExistingMetadata: true,
			platform: 'win32',
		});
		assert.equal(skipViaConfig.skip, true);

		const skipViaLiveDetails = shouldSkipRedundantExplodedDeploy({
			appName: 'CFS',
			explodedDir,
			configApps: [],
			liveApps: ['CFS'],
			liveAppDetails: [
				{
					name: 'CFS',
					state: 'STATE_ACTIVE',
					sourcePath: explodedDir,
					stagingMode: 'nostage',
				},
			],
			domainHome,
			hasExistingMetadata: true,
			platform: 'win32',
		});
		assert.equal(skipViaLiveDetails.skip, true);
		assert.equal(skipViaLiveDetails.matchedViaLiveDetails, true);

		const noSkipInactive = shouldSkipRedundantExplodedDeploy({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS', sourcePath: explodedDir, stagingMode: 'nostage' }],
			liveApps: ['CFS'],
			liveAppDetails: [{ name: 'CFS', state: 'STATE_FAILED', sourcePath: explodedDir, stagingMode: 'nostage' }],
			domainHome,
			hasExistingMetadata: true,
			platform: 'win32',
		});
		assert.equal(noSkipInactive.skip, false);

		const noSkipPathMismatch = shouldSkipRedundantExplodedDeploy({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS', sourcePath: 'D:\\mywork\\CFS\\deploy\\CFS.ear', stagingMode: 'stage' }],
			liveApps: ['CFS'],
			domainHome,
			hasExistingMetadata: true,
			platform: 'win32',
		});
		assert.equal(noSkipPathMismatch.skip, false);
	});
});
