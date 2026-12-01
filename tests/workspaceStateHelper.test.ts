import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
	resolveNextActiveWorkspacePath,
	WorkspaceTrackingState,
} from '../src/core/workspace/workspaceStateHelper';

describe('workspaceStateHelper', () => {
	it('removes closed imported application from candidate paths and snapshot', () => {
		const appA = path.resolve('/work/AppA/AppA.jws');
		const appB = path.resolve('/work/AppB/AppB.jws');
		const state = new WorkspaceTrackingState({
			importedPaths: [appA, appB],
			dismissedPaths: [],
		});

		state.closeApplication(appA);
		assert.deepEqual(state.computeCandidatePaths([]), [appB]);
		const snap = state.toSnapshot();
		assert.deepEqual(snap.importedPaths, [appB]);
		assert.deepEqual(snap.dismissedPaths, [appA]);
	});

	it('dismisses auto-discovered workspace .jws across refreshes and restores on re-import', () => {
		const autoWs = path.resolve('/work/OpenWs/OpenWs.jws');
		const extraWs = path.resolve('/work/Extra/Extra.jws');
		const state = new WorkspaceTrackingState();

		assert.deepEqual(state.computeCandidatePaths([autoWs]), [autoWs]);

		state.closeApplication(autoWs);
		assert.equal(state.isDismissed(autoWs), true);
		assert.deepEqual(state.computeCandidatePaths([autoWs]), []);

		// Re-importing the dismissed .jws restores it and clears dismissed marker.
		state.addImported(autoWs);
		assert.equal(state.isDismissed(autoWs), false);
		assert.deepEqual(state.computeCandidatePaths([autoWs, extraWs]), [autoWs, extraWs]);
	});

	it('switches active workspace on close or clears to undefined when last app closes', () => {
		const appA = path.resolve('/work/AppA/AppA.jws');
		const appB = path.resolve('/work/AppB/AppB.jws');

		assert.equal(
			resolveNextActiveWorkspacePath([{ filePath: appB }], appA, appA),
			appB
		);
		assert.equal(
			resolveNextActiveWorkspacePath([{ filePath: appB }], appA, appB),
			appB
		);
		assert.equal(
			resolveNextActiveWorkspacePath([], appB, appB),
			undefined
		);
	});

	if (process.platform === 'win32') {
		it('matches Windows paths case-insensitively when dismissing and re-importing', () => {
			const upper = 'D:\\MyWork\\RPS\\AppRPS.jws';
			const lower = 'd:\\mywork\\rps\\apprps.jws';
			const state = new WorkspaceTrackingState({ importedPaths: [upper], dismissedPaths: [] });
			state.closeApplication(lower);
			assert.deepEqual(state.computeCandidatePaths([upper]), []);
			state.addImported(lower);
			assert.deepEqual(state.computeCandidatePaths([upper]), [path.resolve(upper)]);
			assert.deepEqual(state.computeCandidatePaths([]), [path.resolve(lower)]);
		});
	}
});
