import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveExpectedArchivePath } from '../core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../core/models/jdeveloperModel';
import { isWebLogicSystemApp } from '../core/weblogic/preFlightConflictDetector';
import { WebLogicDomainProfile } from '../core/weblogic/weblogicDomainInspector';
import { WebLogicRestAppInfo } from '../core/weblogic/weblogicRestClient';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';
import {
	WebLogicServerService,
	WebLogicServerStatusInfo,
} from '../services/weblogicServerService';

export class ServerTreeItem extends vscode.TreeItem {
	constructor(
		label: string,
		collapsibleState: vscode.TreeItemCollapsibleState,
		readonly children: ServerTreeItem[] = [],
		readonly domain?: WebLogicDomainProfile,
		readonly appName?: string,
		readonly workspace?: JDeveloperWorkspace,
		readonly project?: JDeveloperProject,
		readonly profile?: JDeveloperDeploymentProfile
	) {
		super(label, collapsibleState);
	}
}

function formatStatusPresentation(
	domain: WebLogicDomainProfile,
	status: WebLogicServerStatusInfo,
	isActive: boolean
): {
	description: string;
	icon: vscode.ThemeIcon;
	contextValue: string;
} {
	const activePrefix = isActive ? '★ ' : '';
	const endpoint = `${domain.connectHost}:${domain.listenPort}`;
	const xlogicTag = domain.isFastBasicDomain ? ' · Xlogic' : '';

	switch (status.state) {
		case 'running': {
			const debugTag = status.debugMode ? ` [Debug :${status.debugPort ?? 8453}]` : '';
			return {
				description: `${activePrefix}Running${debugTag} • ${domain.adminServerName}${xlogicTag} • ${endpoint}`,
				icon: new vscode.ThemeIcon('server-process', new vscode.ThemeColor('testing.iconPassed')),
				contextValue: 'jdeveloper.weblogicServer.running',
			};
		}
		case 'runningExternal':
			return {
				description: `${activePrefix}Running (External) • ${domain.adminServerName}${xlogicTag} • ${endpoint}`,
				icon: new vscode.ThemeIcon('server-process', new vscode.ThemeColor('testing.iconPassed')),
				contextValue: 'jdeveloper.weblogicServer.runningExternal',
			};
		case 'starting':
			return {
				description: `${activePrefix}Starting... • ${domain.adminServerName}${xlogicTag} • ${endpoint}`,
				icon: new vscode.ThemeIcon('sync~spin'),
				contextValue: 'jdeveloper.weblogicServer.busy',
			};
		case 'stopping':
			return {
				description: `${activePrefix}Stopping... • ${domain.adminServerName}${xlogicTag} • ${endpoint}`,
				icon: new vscode.ThemeIcon('sync~spin'),
				contextValue: 'jdeveloper.weblogicServer.busy',
			};
		case 'portInUse':
			return {
				description: `${activePrefix}Stopped (Port ${domain.listenPort} in use) • ${domain.adminServerName}`,
				icon: new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground')),
				contextValue: 'jdeveloper.weblogicServer.portInUse',
			};
		case 'stopped':
		default:
			return {
				description: `${activePrefix}Stopped • ${domain.adminServerName}${xlogicTag} • ${endpoint}`,
				icon: new vscode.ThemeIcon('server'),
				contextValue: 'jdeveloper.weblogicServer.stopped',
			};
	}
}

function formatLiveAppState(rawState?: string): {
	label: string;
	icon: vscode.ThemeIcon;
} {
	const upper = (rawState ?? '').trim().toUpperCase();
	if (upper.includes('ACTIVE')) {
		return {
			label: 'Active',
			icon: new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed')),
		};
	}
	if (upper.includes('FAILED')) {
		return {
			label: 'Failed',
			icon: new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed')),
		};
	}
	if (upper.includes('PREPARED') || upper.includes('ADMIN') || upper.includes('NEW')) {
		const pretty = upper.replace(/^STATE_/, '');
		return {
			label: pretty.charAt(0) + pretty.slice(1).toLowerCase(),
			icon: new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground')),
		};
	}
	return {
		label: rawState ? rawState.replace(/^STATE_/i, '') : 'deployed (live)',
		icon: new vscode.ThemeIcon('layers'),
	};
}

function buildMarkdownTooltip(lines: ReadonlyArray<string | undefined>): vscode.MarkdownString {
	return new vscode.MarkdownString(lines.filter((line): line is string => line !== undefined).join('  \n'));
}

function buildDeploymentsGroup(
	domain: WebLogicDomainProfile,
	liveApps: readonly string[] | undefined,
	liveDetails?: readonly WebLogicRestAppInfo[]
): ServerTreeItem {
	const items: ServerTreeItem[] = [];

	if (liveDetails !== undefined) {
		for (const detail of liveDetails) {
			const appIdentifier = detail.appVersion
				? `${detail.name}#${detail.appVersion}`
				: detail.name;
			const stateInfo = formatLiveAppState(detail.state);
			const fallbackConfig = domain.apps.find(
				(a) => a.name.toLowerCase() === appIdentifier.toLowerCase() || a.name.toLowerCase() === detail.name.toLowerCase()
			);
			const sourcePath = detail.sourcePath ?? fallbackConfig?.sourcePath;
			const isSystem = isWebLogicSystemApp(detail.name, sourcePath);
			const leaf = new ServerTreeItem(
				detail.appVersion ? `${detail.name} [Version=${detail.appVersion}]` : detail.name,
				vscode.TreeItemCollapsibleState.None,
				[],
				domain,
				appIdentifier
			);
			leaf.description = detail.moduleType
				? `${detail.moduleType} • ${stateInfo.label}${isSystem ? ' (system)' : ''}`
				: `${stateInfo.label}${isSystem ? ' (system)' : ''}`;
			leaf.tooltip = buildMarkdownTooltip([
				`**Application:** \`${detail.name}\``,
				detail.appVersion ? `**Version:** \`${detail.appVersion}\`` : undefined,
				`**State:** ${detail.state ?? stateInfo.label}`,
				detail.moduleType ? `**Module Type:** ${detail.moduleType}` : undefined,
				detail.stagingMode ? `**Staging Mode:** \`${detail.stagingMode}\`` : undefined,
				`**Target:** ${domain.adminServerName}`,
				sourcePath ? `**Source:** \`${sourcePath}\`` : undefined,
			]);
			leaf.iconPath = stateInfo.icon;
			leaf.contextValue = isSystem ? 'jdeveloper.weblogicSystemApp' : 'jdeveloper.weblogicDeployedApp';
			items.push(leaf);
		}
	} else if (liveApps !== undefined) {
		for (const appName of liveApps) {
			const isSystem = isWebLogicSystemApp(appName);
			const leaf = new ServerTreeItem(
				appName,
				vscode.TreeItemCollapsibleState.None,
				[],
				domain,
				appName
			);
			leaf.description = isSystem ? 'deployed (system)' : 'deployed (live)';
			leaf.tooltip = buildMarkdownTooltip([
				`**Application:** \`${appName}\``,
				`**Target:** ${domain.adminServerName}`,
				'**Source:** `weblogic.Deployer -listapps`',
			]);
			leaf.iconPath = new vscode.ThemeIcon('layers');
			leaf.contextValue = isSystem ? 'jdeveloper.weblogicSystemApp' : 'jdeveloper.weblogicDeployedApp';
			items.push(leaf);
		}
	} else {
		for (const app of domain.apps) {
			const isSystem = isWebLogicSystemApp(app.name, app.sourcePath);
			const leaf = new ServerTreeItem(
				app.name,
				vscode.TreeItemCollapsibleState.None,
				[],
				domain,
				app.name
			);
			leaf.description = app.moduleType ? `${app.moduleType} (config.xml)` : 'config.xml';
			leaf.tooltip = buildMarkdownTooltip([
				`**Application:** \`${app.name}\``,
				app.moduleType ? `**Module Type:** ${app.moduleType}` : undefined,
				app.target ? `**Target:** ${app.target}` : undefined,
				app.stagingMode ? `**Staging Mode:** \`${app.stagingMode}\`` : undefined,
				app.sourcePath ? `**Source:** \`${app.sourcePath}\`` : undefined,
			]);
			leaf.iconPath = new vscode.ThemeIcon('layers');
			leaf.contextValue = isSystem ? 'jdeveloper.weblogicSystemApp' : 'jdeveloper.weblogicDeployedApp';
			items.push(leaf);
		}
	}

	const group = new ServerTreeItem(
		`Deployments (${items.length})`,
		items.length > 0
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None,
		items,
		domain
	);
	group.description = liveDetails !== undefined || liveApps !== undefined ? 'live' : 'config.xml';
	group.iconPath = new vscode.ThemeIcon('cloud-upload');
	group.contextValue = 'jdeveloper.weblogicDeploymentsGroup';
	return group;
}

function buildQuickDeployGroup(
	domain: WebLogicDomainProfile,
	workspaces: readonly JDeveloperWorkspace[]
): ServerTreeItem | undefined {
	const items: ServerTreeItem[] = [];

	for (const workspace of workspaces) {
		for (const profile of workspace.deploymentProfiles) {
			if (profile.profileType !== 'ear' && profile.profileType !== 'war') {
				continue;
			}
			const expectedPath = resolveExpectedArchivePath(workspace, profile);
			const exists = expectedPath !== undefined && fs.existsSync(expectedPath);
			const leaf = new ServerTreeItem(
				profile.name,
				vscode.TreeItemCollapsibleState.None,
				[],
				domain,
				profile.enterpriseAppName || profile.name,
				workspace,
				undefined,
				profile
			);
			const fileLabel = profile.archivePath ? path.basename(profile.archivePath) : profile.name;
			leaf.description = `${profile.profileType.toUpperCase()} • ${fileLabel}${exists ? ' (ready)' : ''}`;
			leaf.tooltip = [
				`Quick Deploy: ${profile.name} → ${domain.adminServerName}`,
				`Application: ${workspace.name}`,
				expectedPath ? `Archive: ${expectedPath}` : undefined,
				`Status: ${exists ? 'Archive exists on disk' : 'Will package via ojdeploy64 first'}`,
			]
				.filter((line): line is string => line !== undefined)
				.join('\n');
			leaf.iconPath = new vscode.ThemeIcon('rocket');
			leaf.contextValue = 'jdeveloper.weblogicQuickDeployItem';
			items.push(leaf);
		}

		for (const project of workspace.projects) {
			for (const profile of project.deploymentProfiles) {
				if (profile.profileType !== 'ear' && profile.profileType !== 'war') {
					continue;
				}
				const expectedPath = resolveExpectedArchivePath(workspace, profile, project);
				const exists = expectedPath !== undefined && fs.existsSync(expectedPath);
				const leaf = new ServerTreeItem(
					profile.name,
					vscode.TreeItemCollapsibleState.None,
					[],
					domain,
					profile.enterpriseAppName || profile.name,
					workspace,
					project,
					profile
				);
				const fileLabel = profile.archivePath
					? path.basename(profile.archivePath)
					: profile.name;
				leaf.description = `${profile.profileType.toUpperCase()} • ${fileLabel}${exists ? ' (ready)' : ''}`;
				leaf.tooltip = [
					`Quick Deploy: ${profile.name} [${project.name}] → ${domain.adminServerName}`,
					expectedPath ? `Archive: ${expectedPath}` : undefined,
					`Status: ${exists ? 'Archive exists on disk' : 'Will package via ojdeploy64 first'}`,
				]
					.filter((line): line is string => line !== undefined)
					.join('\n');
				leaf.iconPath = new vscode.ThemeIcon('rocket');
				leaf.contextValue = 'jdeveloper.weblogicQuickDeployItem';
				items.push(leaf);
			}
		}
	}

	if (items.length === 0) {
		return undefined;
	}

	const group = new ServerTreeItem(
		`Workspace Archives (${items.length})`,
		vscode.TreeItemCollapsibleState.Collapsed,
		items,
		domain
	);
	group.description = 'Quick Deploy';
	group.iconPath = new vscode.ThemeIcon('file-zip');
	group.contextValue = 'jdeveloper.weblogicQuickDeployGroup';
	return group;
}

function buildDataSourcesGroup(domain: WebLogicDomainProfile): ServerTreeItem {
	const items = domain.dataSources.map((ds) => {
		const leaf = new ServerTreeItem(
			ds.name,
			vscode.TreeItemCollapsibleState.None,
			[],
			domain
		);
		if (ds.target) {
			leaf.description = ds.target;
		}
		leaf.tooltip = `JDBC Data Source: ${ds.name}${ds.target ? `\nTarget: ${ds.target}` : ''}`;
		leaf.iconPath = new vscode.ThemeIcon('database');
		leaf.contextValue = 'jdeveloper.weblogicDataSource';
		return leaf;
	});

	const group = new ServerTreeItem(
		`Data Sources (${items.length})`,
		items.length > 0
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None,
		items,
		domain
	);
	group.iconPath = new vscode.ThemeIcon('database');
	group.contextValue = 'jdeveloper.weblogicDataSourcesGroup';
	return group;
}

export class ServersTreeDataProvider
	implements vscode.TreeDataProvider<ServerTreeItem>, vscode.Disposable
{
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<
		ServerTreeItem | undefined | void
	>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	private readonly weblogicListener: vscode.Disposable;
	private readonly discoveryListener: vscode.Disposable;

	constructor(
		private readonly weblogicService: WebLogicServerService,
		private readonly discoveryService: ApplicationDiscoveryService
	) {
		this.weblogicListener = this.weblogicService.onDidChange(() => {
			this._onDidChangeTreeData.fire();
		});
		this.discoveryListener = this.discoveryService.onDidChange(() => {
			this._onDidChangeTreeData.fire();
		});
	}

	refresh(): void {
		this.weblogicService.refreshDomains(true);
		this._onDidChangeTreeData.fire();
	}

	getTreeItem(element: ServerTreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(element?: ServerTreeItem): vscode.ProviderResult<ServerTreeItem[]> {
		if (element) {
			return element.children;
		}

		const domains = this.weblogicService.getDomains();
		if (domains.length === 0) {
			return [];
		}

		const workspaces = this.discoveryService.getWorkspaces();
		return domains.map((domain, index) => {
			const status = this.weblogicService.getServerStatus(domain);
			const isActive = this.weblogicService.isActiveDomain(domain);
			const presentation = formatStatusPresentation(domain, status, isActive);

			const children: ServerTreeItem[] = [
				buildDeploymentsGroup(
					domain,
					this.weblogicService.getLiveDeployedApps(domain.id),
					this.weblogicService.getLiveDeployedAppDetails(domain.id)
				),
			];

			const quickDeploy = buildQuickDeployGroup(domain, workspaces);
			if (quickDeploy) {
				children.push(quickDeploy);
			}

			children.push(buildDataSourcesGroup(domain));

			const displayName = this.weblogicService.getDomainDisplayName(domain);
			const defaultDisplayName = this.weblogicService.getDefaultDomainDisplayName(domain);

			const node = new ServerTreeItem(
				displayName,
				index === 0 || isActive
					? vscode.TreeItemCollapsibleState.Expanded
					: vscode.TreeItemCollapsibleState.Collapsed,
				children,
				domain
			);
			node.description = presentation.description;
			node.iconPath = presentation.icon;
			node.contextValue = presentation.contextValue;
			node.tooltip = buildMarkdownTooltip([
				`**Display Name:** \`${displayName}\`${displayName !== defaultDisplayName ? ` _(default: ${defaultDisplayName})_` : ''}`,
				`**WebLogic Server:** \`${domain.adminServerName}\` (${presentation.description})`,
				`**Domain:** \`${domain.domainName}\`${domain.domainVersion ? ` (${domain.domainVersion})` : ''}${domain.isFastBasicDomain ? ' · Xlogic Domain' : ''}`,
				status.state === 'running'
					? `**Run Mode:** ${status.debugMode ? `Debug (JDWP :${status.debugPort ?? 8453})` : 'Standard Run'}`
					: `**Run Mode:** ${status.state}`,
				`**Home:** \`${domain.domainHome}\``,
				`**Admin URL:** ${this.weblogicService.getEffectiveAdminUrl(domain)}`,
				`**Console:** ${domain.consoleUrl}`,
				`**SSL:** ${domain.sslEnabled ? `enabled (${domain.sslListenPort ?? 7002})` : 'disabled'}`,
				`**boot.properties:** ${domain.hasBootProperties ? 'present (headless start ready)' : 'not found'}`,
				`**Data Sources:** ${domain.dataSources.length}`,
				isActive ? '**Role:** ★ Active Domain' : '_Right-click to "Set as Active WebLogic Domain"_',
			]);
			return node;
		});
	}

	dispose(): void {
		this.weblogicListener.dispose();
		this.discoveryListener.dispose();
		this._onDidChangeTreeData.dispose();
	}
}
