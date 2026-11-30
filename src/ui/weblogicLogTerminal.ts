import * as vscode from 'vscode';
import {
	formatWebLogicLogLine,
	JavaStackTraceLink,
	parseJavaStackTraceLinks,
	resolveStackTraceSourceFile
} from '../core/weblogic/weblogicLogFormatter';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';

const MAX_LOG_LINES = 5000;

interface WebLogicTerminalLink extends vscode.TerminalLink {
	target: JavaStackTraceLink;
}

/**
 * Pseudoterminal + scoped TerminalLinkProvider for colorized WebLogic Server output
 * and clickable Java stack-trace links.
 */
export class WebLogicLogTerminal implements vscode.Disposable {
	private readonly writeEmitter = new vscode.EventEmitter<string>();
	private readonly closeEmitter = new vscode.EventEmitter<void>();
	private readonly logLines: string[] = [];
	private terminal: vscode.Terminal | undefined;
	private isPtyOpen = false;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly discoveryService: ApplicationDiscoveryService) {
		const linkProvider = vscode.window.registerTerminalLinkProvider({
			provideTerminalLinks: (context) => this.provideLinks(context),
			handleTerminalLink: (link) => this.handleLink(link as WebLogicTerminalLink)
		});
		const closeWatcher = vscode.window.onDidCloseTerminal((closed) => {
			if (closed === this.terminal) {
				this.terminal = undefined;
				this.isPtyOpen = false;
			}
		});
		this.disposables.push(linkProvider, closeWatcher);
	}

	/**
	 * Opens (or focuses) the WebLogic Server terminal tab and replays buffered lines on reopen.
	 */
	show(preserveFocus = true): void {
		if (!this.terminal) {
			const pty: vscode.Pseudoterminal = {
				onDidWrite: this.writeEmitter.event,
				onDidClose: this.closeEmitter.event,
				open: () => {
					this.isPtyOpen = true;
					if (this.logLines.length > 0) {
						this.writeEmitter.fire(this.logLines.join(''));
					}
				},
				close: () => {
					this.isPtyOpen = false;
				},
				handleInput: () => {
					// Read-only log stream terminal.
				}
			};
			this.terminal = vscode.window.createTerminal({
				name: 'WebLogic Server',
				pty,
				iconPath: new vscode.ThemeIcon('server')
			});
		}
		this.terminal.show(preserveFocus);
	}

	/**
	 * Formats, buffers (up to 5,000 lines), and streams a single line to the terminal.
	 */
	appendLine(rawLine: string): void {
		const clean = rawLine.replace(/[\r\n]+$/, '');
		const formatted = `${formatWebLogicLogLine(clean)}\r\n`;
		this.logLines.push(formatted);
		if (this.logLines.length > MAX_LOG_LINES) {
			this.logLines.splice(0, this.logLines.length - MAX_LOG_LINES);
		}
		if (this.isPtyOpen) {
			this.writeEmitter.fire(formatted);
		}
	}

	/**
	 * Clears the buffered terminal log history and visible buffer when open.
	 */
	clear(): void {
		this.logLines.length = 0;
		if (this.isPtyOpen) {
			this.writeEmitter.fire('\x1b[2J\x1b[3J\x1b[H');
		}
	}

	private provideLinks(context: vscode.TerminalLinkContext): WebLogicTerminalLink[] {
		if (!this.terminal || context.terminal !== this.terminal) {
			return [];
		}
		return parseJavaStackTraceLinks(context.line).map((target) => ({
			startIndex: target.startIndex,
			length: target.length,
			tooltip: `Open ${target.fileName}:${target.lineNumber}`,
			target
		}));
	}

	private async handleLink(link: WebLogicTerminalLink): Promise<void> {
		if (!link.target) {
			return;
		}
		const sourceDirs = this.collectSourceDirs();
		const resolved = resolveStackTraceSourceFile(link.target, sourceDirs);
		if (!resolved) {
			vscode.window.showInformationMessage(
				`Could not locate "${link.target.fileName}" in loaded JDeveloper project sources.`
			);
			return;
		}

		const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
		const targetLine = Math.max(0, link.target.lineNumber - 1);
		const clampedLine = Math.min(targetLine, Math.max(0, doc.lineCount - 1));
		const pos = new vscode.Position(clampedLine, 0);
		await vscode.window.showTextDocument(doc, {
			selection: new vscode.Range(pos, pos),
			preview: true
		});
	}

	private collectSourceDirs(): string[] {
		const dirs: string[] = [];
		for (const ws of this.discoveryService.getWorkspaces()) {
			dirs.push(...ws.applicationSrcPaths);
			for (const proj of ws.projects) {
				dirs.push(...proj.sourcePaths);
			}
		}
		return dirs;
	}

	dispose(): void {
		this.isPtyOpen = false;
		this.terminal?.dispose();
		this.terminal = undefined;
		this.writeEmitter.dispose();
		this.closeEmitter.dispose();
		for (const item of this.disposables) {
			item.dispose();
		}
		this.disposables.length = 0;
	}
}
