export interface JDeveloperWorkspace {
	name: string;
	filePath: string;
	rootDir: string;
	applicationSrcPaths: string[];
	serverBinding?: string;
	projects: JDeveloperProject[];
	deploymentProfiles: JDeveloperDeploymentProfile[];
	warnings: string[];
}

export interface JDeveloperProject {
	name: string;
	filePath: string;
	rootDir: string;
	technologyScope: string[];
	sourcePaths: string[];
	sourcePatternFilters: string[];
	webContentPaths: string[];
	webAppName?: string;
	webContextRoot?: string;
	outputPath?: string;
	encoding?: string;
	jdkReference?: {
		idPath?: string;
		version?: string;
	};
	libraries: JDeveloperLibraryRef[];
	projectDependencies: JDeveloperProjectDependency[];
	deploymentProfiles: JDeveloperDeploymentProfile[];
	warnings: string[];
}

export interface JDeveloperLibraryRef {
	id: string;
	kind: 'internal' | 'named';
	exported: boolean;
	deployedByDefault?: boolean;
	classPaths: string[];
}

export interface JDeveloperProjectDependency {
	sourceOwnerPath?: string;
	projectPath: string;
	recognizerId?: string;
}

export interface JDeveloperDeploymentProfileDependency {
	ownerProjectPath: string;
	profileName: string;
}

export interface JDeveloperDeploymentProfile {
	name: string;
	scope: 'application' | 'project';
	ownerProject?: string;
	profileType: 'ear' | 'war' | 'ejb' | 'jar' | 'unknown';
	profileClass: string;
	archivePath?: string;
	enterpriseAppName?: string;
	contextRoot?: string;
	hasCustomDeployFilters?: boolean;
	dependencies?: JDeveloperDeploymentProfileDependency[];
}
