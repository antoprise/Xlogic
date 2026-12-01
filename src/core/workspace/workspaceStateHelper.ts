import * as path from 'path';

export interface WorkspaceTrackingSnapshot {
	importedPaths: string[];
	dismissedPaths: string[];
}

function normalizePathKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Tracks manually imported and user-closed (dismissed) `.jws` paths without modifying disk files.
 */
export class WorkspaceTrackingState {
	private readonly imported = new Map<string, string>();
	private readonly dismissed = new Map<string, string>();

	constructor(snapshot?: Partial<WorkspaceTrackingSnapshot>) {
		for (const item of snapshot?.importedPaths ?? []) {
			const trimmed = item.trim();
			if (trimmed) {
				const resolved = path.resolve(trimmed);
				this.imported.set(normalizePathKey(resolved), resolved);
			}
		}
		for (const item of snapshot?.dismissedPaths ?? []) {
			const trimmed = item.trim();
			if (trimmed) {
				const resolved = path.resolve(trimmed);
				this.dismissed.set(normalizePathKey(resolved), resolved);
			}
		}
	}

	addImported(jwsPath: string): void {
		const resolved = path.resolve(jwsPath);
		const key = normalizePathKey(resolved);
		this.dismissed.delete(key);
		this.imported.set(key, resolved);
	}

	closeApplication(jwsPath: string): void {
		const resolved = path.resolve(jwsPath);
		const key = normalizePathKey(resolved);
		this.imported.delete(key);
		this.dismissed.set(key, resolved);
	}

	isDismissed(jwsPath: string): boolean {
		return this.dismissed.has(normalizePathKey(jwsPath));
	}

	computeCandidatePaths(discoveredPaths: readonly string[]): string[] {
		const candidates = new Map<string, string>();
		for (const rawPath of discoveredPaths) {
			const resolved = path.resolve(rawPath);
			const key = normalizePathKey(resolved);
			if (!this.dismissed.has(key) && !candidates.has(key)) {
				candidates.set(key, resolved);
			}
		}
		for (const [key, importedPath] of this.imported.entries()) {
			if (!candidates.has(key)) {
				candidates.set(key, importedPath);
			}
		}
		return Array.from(candidates.values());
	}

	toSnapshot(): WorkspaceTrackingSnapshot {
		return {
			importedPaths: Array.from(this.imported.values()),
			dismissedPaths: Array.from(this.dismissed.values()),
		};
	}
}

/**
 * Computes the next active workspace filePath after closing `closedPath`, or undefined if none remain.
 */
export function resolveNextActiveWorkspacePath(
	remainingWorkspaces: readonly { filePath: string }[],
	closedPath: string,
	currentActivePath?: string
): string | undefined {
	if (remainingWorkspaces.length === 0) {
		return undefined;
	}
	if (!currentActivePath) {
		return remainingWorkspaces[0].filePath;
	}
	const closedKey = normalizePathKey(closedPath);
	const currentKey = normalizePathKey(currentActivePath);
	if (closedKey === currentKey) {
		return remainingWorkspaces[0].filePath;
	}
	const stillPresent = remainingWorkspaces.find((w) => normalizePathKey(w.filePath) === currentKey);
	return stillPresent ? stillPresent.filePath : remainingWorkspaces[0].filePath;
}
