import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
	applyServerAliasUpdate,
	extractDefaultServerDisplayName,
	getServerAliases,
	getServerDisplayName,
	normalizeDomainAliasKey,
	SERVER_ALIASES_STATE_KEY,
	setServerAlias,
	StateStoreLike,
} from '../src/core/server/serverAliasHelper';

class MemoryStateStore implements StateStoreLike {
	private readonly data = new Map<string, unknown>();

	get<T>(key: string, defaultValue: T): T {
		if (!this.data.has(key)) {
			return defaultValue;
		}
		return this.data.get(key) as T;
	}

	async update(key: string, value: unknown): Promise<void> {
		this.data.set(key, value);
	}
}

describe('serverAliasHelper', () => {
	it('normalizes Windows and POSIX domain paths consistently for alias keys', () => {
		const winA = normalizeDomainAliasKey('C:/Users/admin/xlogic_domains/FastDomain/', 'win32');
		const winB = normalizeDomainAliasKey('c:\\Users\\ADMIN\\xlogic_domains\\FastDomain\\', 'win32');
		const winC = normalizeDomainAliasKey('C:\\Users\\admin\\xlogic_domains\\FastDomain', 'win32');
		assert.equal(winA, winB);
		assert.equal(winB, winC);

		const nixA = normalizeDomainAliasKey('/opt/oracle/domains/FastDomain/', 'linux');
		const nixB = normalizeDomainAliasKey('/opt/oracle/domains/FastDomain', 'linux');
		const nixC = normalizeDomainAliasKey('/opt/oracle/domains/fastdomain', 'linux');
		assert.equal(nixA, nixB);
		assert.notEqual(nixA, nixC);
	});

	it('extracts default server display name from domainName, parenthetical text, or folder basename', () => {
		assert.equal(
			extractDefaultServerDisplayName({
				domainName: 'FastDomain',
				displayName: 'FastDomain (12.2.1.4.0 · Fast)',
				domainHome: 'C:\\Users\\admin\\xlogic_domains\\FastDomain',
				adminServerName: 'DefaultServer',
			}),
			'FastDomain'
		);

		assert.equal(
			extractDefaultServerDisplayName({
				displayName: 'DefaultServer (DefaultDomain)',
				domainHome: 'C:\\Users\\admin\\AppData\\Roaming\\JDeveloper\\DefaultDomain',
				adminServerName: 'DefaultServer',
			}),
			'DefaultDomain'
		);

		assert.equal(
			extractDefaultServerDisplayName({
				domainHome: 'D:\\domains\\CustomBaseDomain',
				adminServerName: 'DefaultServer',
			}),
			'CustomBaseDomain'
		);

		assert.equal(
			extractDefaultServerDisplayName({
				adminServerName: 'DefaultServer',
			}),
			'DefaultServer'
		);
	});

	it('sets, updates, resolves, and clears aliases on empty or whitespace input', async () => {
		const store = new MemoryStateStore();
		const domainPath = 'C:\\Users\\admin\\xlogic_domains\\FastDomain';
		const slashVariant = 'c:/users/ADMIN/xlogic_domains/FastDomain/';

		assert.deepEqual(getServerAliases(store), {});
		assert.equal(getServerDisplayName(domainPath, 'FastDomain', {}, 'win32'), 'FastDomain');

		const afterSet = await setServerAlias(store, domainPath, '  Fast PMS 7101  ', 'win32');
		assert.equal(getServerDisplayName(slashVariant, 'FastDomain', afterSet, 'win32'), 'Fast PMS 7101');
		assert.equal(getServerDisplayName(slashVariant, 'FastDomain', getServerAliases(store), 'win32'), 'Fast PMS 7101');

		const afterUpdate = await setServerAlias(store, slashVariant, 'Fast RPS', 'win32');
		assert.equal(Object.keys(afterUpdate).length, 1);
		assert.equal(getServerDisplayName(domainPath, 'FastDomain', afterUpdate, 'win32'), 'Fast RPS');

		// Whitespace-only or empty clears the alias back to defaultDisplayName
		const afterClear = await setServerAlias(store, domainPath, '   ', 'win32');
		assert.deepEqual(afterClear, {});
		assert.deepEqual(store.get(SERVER_ALIASES_STATE_KEY, {}), {});
		assert.equal(getServerDisplayName(domainPath, 'FastDomain', afterClear, 'win32'), 'FastDomain');

		const removedUndef = applyServerAliasUpdate(afterUpdate, domainPath, undefined, 'win32');
		assert.deepEqual(removedUndef, {});
	});
});
