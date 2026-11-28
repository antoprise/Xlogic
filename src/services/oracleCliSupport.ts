import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type OracleCliOperationKind = 'build' | 'deploy' | 'clean';

export interface ActiveOracleCliOperation {
	kind: OracleCliOperationKind;
	label: string;
	cancel?: () => void;
}

/**
 * Coordinates exclusive access to Oracle JDeveloper CLI operations (`ojmake64`,
 * `ojdeploy64`, and Safe Clean) so they do not contend for the same workspace
 * output directories or JDeveloper user profile cache.
 */
export class OracleCliLock {
	private current: ActiveOracleCliOperation | undefined;

	isBusy(): boolean {
		return this.current !== undefined;
	}

	getActive(): ActiveOracleCliOperation | undefined {
		return this.current;
	}

	tryAcquire(operation: ActiveOracleCliOperation): boolean {
		if (this.current) {
			return false;
		}
		this.current = operation;
		return true;
	}

	release(operation: ActiveOracleCliOperation): void {
		if (this.current === operation) {
			this.current = undefined;
		}
	}

	cancelActive(): boolean {
		if (!this.current?.cancel) {
			return false;
		}
		this.current.cancel();
		return true;
	}
}

export function validateJava8Home(
	javaHome?: string
): { valid: boolean; path?: string; error?: string } {
	const trimmed = (javaHome ?? '').trim();
	if (trimmed.length === 0) {
		return {
			valid: false,
			error: 'Setting "jdeveloper.javaHome" is not configured.',
		};
	}

	const resolved = path.resolve(trimmed);
	const javacName = process.platform === 'win32' ? 'javac.exe' : 'javac';
	const javacPath = path.join(resolved, 'bin', javacName);
	if (!fs.existsSync(javacPath)) {
		return {
			valid: false,
			error: `Could not find "${javacName}" under "${path.join(resolved, 'bin')}". Set "jdeveloper.javaHome" to a valid JDK 8 directory.`,
		};
	}

	return { valid: true, path: resolved };
}

export function killProcessTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined) {
		return;
	}

	if (process.platform === 'win32') {
		try {
			const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
				shell: false,
				stdio: 'ignore',
			});
			killer.on('error', () => {
				try {
					child.kill();
				} catch {
					// Ignore already-exited child
				}
			});
			return;
		} catch {
			// Fall through to child.kill()
		}
	}

	try {
		child.kill('SIGTERM');
	} catch {
		// Ignore already-exited child
	}
}
