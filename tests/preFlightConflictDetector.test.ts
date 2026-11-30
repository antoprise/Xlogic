import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	detectSharedPortConflict,
	detectSiblingAppConflicts,
	isWebLogicSystemApp
} from '../src/core/weblogic/preFlightConflictDetector';

test('isWebLogicSystemApp identifies Oracle/WebLogic internal apps and paths', () => {
	assert.equal(isWebLogicSystemApp('dms'), true);
	assert.equal(isWebLogicSystemApp('oracle.wsm.policymanager'), true);
	assert.equal(isWebLogicSystemApp('adf.oracle.domain#1.0@12.2.1.4.0'), true);
	assert.equal(isWebLogicSystemApp('custom-internal', 'C:\\Oracle\\wlserver\\server\\lib\\consoleapp'), true);
	assert.equal(isWebLogicSystemApp('PMS'), false);
	assert.equal(isWebLogicSystemApp('CFSService'), false);
});

test('detectSiblingAppConflicts flags sibling and workspace apps while excluding same app versions and system apps', () => {
	const deployed = [
		{ name: 'dms', state: 'ACTIVE' },
		{ name: 'oracle.jrf.adfjndi', state: 'ACTIVE' },
		{ name: 'PMS#1.0', state: 'ACTIVE' },
		{ name: 'PMS [Version=2.0]', state: 'ACTIVE' },
		{ name: 'PMSService', state: 'ACTIVE' },
		{ name: 'LegacyOther', state: 'ACTIVE' }
	];

	const conflicts = detectSiblingAppConflicts('PMS', deployed, ['PMS', 'LegacyOther']);
	assert.deepEqual(
		conflicts.map((c) => c.deployedName),
		['PMSService', 'LegacyOther']
	);
});

test('detectSharedPortConflict detects when another WebLogic port is listening instead of expected port', () => {
	assert.equal(detectSharedPortConflict('DefaultDomain', 7101, [7101]), undefined);
	assert.equal(detectSharedPortConflict('DefaultDomain', 7101, []), undefined);

	const conflict = detectSharedPortConflict('DefaultDomain', 7101, [7001]);
	assert.ok(conflict);
	assert.equal(conflict.expectedPort, 7101);
	assert.equal(conflict.respondingPort, 7001);
});
