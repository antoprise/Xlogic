import * as vscode from 'vscode';

/**
 * Minimal TreeDataProvider for Phase 0 views.
 * Returns no items so VS Code displays each view's configured viewsWelcome empty state.
 */
export class JDeveloperTreeDataProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	constructor(private readonly viewId: string) {}

	refresh(): void {
		this._onDidChangeTreeData.fire();
	}

	getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(): vscode.ProviderResult<vscode.TreeItem[]> {
		return [];
	}

	getViewId(): string {
		return this.viewId;
	}

	dispose(): void {
		this._onDidChangeTreeData.dispose();
	}
}
