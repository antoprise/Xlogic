import * as path from 'path';
import * as vscode from 'vscode';
import {
	buildOjmakeCommand,
	OjmakeAction,
	resolveOjmakeExecutable,
} from '../core/build/ojmakeCommandBuilder';
import { JDeveloperProject, JDeveloperWorkspace } from '../core/models/jdeveloperModel';
import { ApplicationDiscoveryService } from '../services/applicationDiscoveryService';

export const JDEVELOPER_TASK_TYPE = 'jdeveloper';

export interface JDeveloperTaskDefinition extends vscode.TaskDefinition {
	type: typeof JDEVELOPER_TASK_TYPE;
	action: OjmakeAction;
	workspacePath: string;
	projectPath?: string;
}

function normalizePathKey(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export class JDeveloperTaskProvider implements vscode.TaskProvider {
	constructor(private readonly discoveryService: ApplicationDiscoveryService) {}

	provideTasks(): vscode.Task[] {
		const workspaces = this.discoveryService.getWorkspaces();
		if (workspaces.length === 0) {
			return [];
		}

		const config = vscode.workspace.getConfiguration('jdeveloper');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const javaHome = config.get<string>('javaHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');

		const exeCheck = resolveOjmakeExecutable(jdeveloperHome, weblogicHome);
		if (!exeCheck.valid || !exeCheck.executablePath) {
			return [];
		}

		const tasks: vscode.Task[] = [];
		for (const workspace of workspaces) {
			tasks.push(
				this.createTask(exeCheck.executablePath, javaHome, workspace, undefined, 'make'),
				this.createTask(exeCheck.executablePath, javaHome, workspace, undefined, 'rebuild')
			);
			for (const project of workspace.projects) {
				tasks.push(
					this.createTask(exeCheck.executablePath, javaHome, workspace, project, 'make'),
					this.createTask(exeCheck.executablePath, javaHome, workspace, project, 'rebuild')
				);
			}
		}
		return tasks;
	}

	resolveTask(task: vscode.Task): vscode.Task | undefined {
		const def = task.definition as Partial<JDeveloperTaskDefinition>;
		if (def.type !== JDEVELOPER_TASK_TYPE || !def.workspacePath) {
			return undefined;
		}

		const action: OjmakeAction = def.action === 'rebuild' ? 'rebuild' : 'make';
		const config = vscode.workspace.getConfiguration('jdeveloper');
		const jdeveloperHome = config.get<string>('jdeveloperHome', '');
		const javaHome = config.get<string>('javaHome', '');
		const weblogicHome = config.get<string>('weblogicHome', '');

		const exeCheck = resolveOjmakeExecutable(jdeveloperHome, weblogicHome);
		if (!exeCheck.valid || !exeCheck.executablePath) {
			return undefined;
		}

		const wsKey = normalizePathKey(def.workspacePath);
		const workspace =
			this.discoveryService
				.getWorkspaces()
				.find((ws) => normalizePathKey(ws.filePath) === wsKey) ??
			({
				name: path.basename(def.workspacePath, path.extname(def.workspacePath)),
				filePath: path.resolve(def.workspacePath),
				rootDir: path.dirname(path.resolve(def.workspacePath)),
				applicationSrcPaths: [],
				projects: [],
				deploymentProfiles: [],
				warnings: [],
			} satisfies JDeveloperWorkspace);

		let project: JDeveloperProject | undefined;
		if (def.projectPath) {
			const projKey = normalizePathKey(def.projectPath);
			project =
				workspace.projects.find((p) => normalizePathKey(p.filePath) === projKey) ??
				({
					name: path.basename(def.projectPath, path.extname(def.projectPath)),
					filePath: path.resolve(def.projectPath),
					rootDir: path.dirname(path.resolve(def.projectPath)),
					technologyScope: [],
					sourcePaths: [],
					sourcePatternFilters: [],
					webContentPaths: [],
					libraries: [],
					projectDependencies: [],
					deploymentProfiles: [],
					warnings: [],
				} satisfies JDeveloperProject);
		}

		const spec = buildOjmakeCommand({
			executablePath: exeCheck.executablePath,
			workspace,
			project,
			action,
			javaHome,
		});

		const execution = new vscode.ProcessExecution(spec.executablePath, spec.args, {
			cwd: spec.cwd,
			env: spec.env,
		});
		const resolvedTask = new vscode.Task(
			task.definition,
			task.scope ?? vscode.TaskScope.Workspace,
			task.name || spec.label,
			'JDeveloper',
			execution
		);
		resolvedTask.group =
			action === 'rebuild' ? vscode.TaskGroup.Rebuild : vscode.TaskGroup.Build;
		return resolvedTask;
	}

	private createTask(
		executablePath: string,
		javaHome: string,
		workspace: JDeveloperWorkspace,
		project: JDeveloperProject | undefined,
		action: OjmakeAction
	): vscode.Task {
		const spec = buildOjmakeCommand({
			executablePath,
			workspace,
			project,
			action,
			javaHome,
		});

		const definition: JDeveloperTaskDefinition = {
			type: JDEVELOPER_TASK_TYPE,
			action,
			workspacePath: workspace.filePath,
		};
		if (project) {
			definition.projectPath = project.filePath;
		}

		const scope =
			vscode.workspace.getWorkspaceFolder(vscode.Uri.file(workspace.filePath)) ??
			vscode.TaskScope.Workspace;
		const execution = new vscode.ProcessExecution(spec.executablePath, spec.args, {
			cwd: spec.cwd,
			env: spec.env,
		});
		const task = new vscode.Task(definition, scope, spec.label, 'JDeveloper', execution);
		task.group = action === 'rebuild' ? vscode.TaskGroup.Rebuild : vscode.TaskGroup.Build;
		return task;
	}
}
