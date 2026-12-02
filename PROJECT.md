# `Xlogic` (`vscode-jdeveloper`)

## Goal
Build a VS Code extension acting as a non-invasive integration layer for **Oracle JDeveloper 12c** applications (Legacy Java EE, JDK 8, WebLogic) inside VS Code—without migrating projects to Maven/Gradle and without modifying legacy `.jws` or `.jpr` metadata files. (Internal command and configuration IDs retain the `jdeveloper.*` namespace for compatibility.)

## Current Status
- **Status:** Xlogic v1.0.0 Packaged & Verified (`81/81` unit tests passing across `18` suites; `xlogic-1.0.0.vsix` — 113.1 KB, 10 files)
- **Next Step:** Optional manual `F5` / `.vsix` smoke test against real JDeveloper workspaces & WebLogic domains, or plan post-v1.0 enhancements.

## Scope & Non-Goals
- **In-Scope:**
  - Native VS Code Activity Bar container, Tree Views, `viewsWelcome` empty states, commands, settings, Output Channel, and tasks.
  - Read-only discovery of JDeveloper workspaces (`.jws`), projects (`.jpr`), and deployment profiles.
  - Bridging project metadata (JDK 8 classpath/source roots) to existing VS Code Java/XML/Debug tooling.
  - Integrating Oracle JDeveloper / WebLogic build, packaging, deployment, and debugging workflows.
- **Non-Goals:**
  - No migration to Maven or Gradle.
  - No mutation of `.jws`, `.jpr`, or external reference application files.
  - No React or Webview UI; use native VS Code UI primitives only.
  - No reimplementation of Java language server, debugger, or XML tooling.

## Code Modularity Rules
- Keep source files focused and readable (~300–400 lines target per module; avoid monoliths >600 lines and avoid tiny micro-files).
- Follow single-responsibility layering with strict acyclic dependencies:
  - `src/core/`: Pure Node/domain logic (XML parsers, command builders, output parsers, exploded layout builders, `src/core/adapter/` (`sourceRootHelper.ts`, `sourceImportResolver.ts`), and `src/core/workspace/` (`workspaceStateHelper.ts`)) — zero `vscode` API imports.
  - `src/services/`: Stateful VS Code integrations (process execution, SecretStorage credentials, server lifecycle, deployer wrapper, file watchers). Keep large facades thin (`weblogicServerService.ts`).
  - `src/commands/`: Grouped command registrations (`projectCommands.ts`, `serverCommands.ts`, `runDebugCommands.ts`); keep `extension.ts` limited to wiring `activate()` / `deactivate()`.
  - `src/providers/` & `src/ui/`: Native `TreeDataProvider`, `TaskProvider` views, `statusBarHub.ts`, and `weblogicLogTerminal.ts` (UI presentation only).

## Reuse-First Architecture
- **VS Code Native APIs:** `viewsContainers`, `views`, `viewsWelcome`, `commands`, `configuration`, `TreeDataProvider`, `OutputChannel`, `TaskProvider`, `Pseudoterminal`, `TerminalLinkProvider`, `StatusBarItem`, `SecretStorage`, `QuickPick`.
- **Companion Extensions:**
  - `redhat.java` (`extensionDependencies`): Java language support, IntelliSense, navigation.
  - `vscjava.vscode-java-debug` (`extensionPack`): Remote/local Java debugging.
  - `vscjava.vscode-java-dependency` (`extensionPack`): Project/dependency exploration.
  - `redhat.vscode-xml` (`extensionPack`): XML editing and validation for Java EE descriptors.

## Roadmap (Phase 0–7)
- **Phase 0 — Project Foundation (Completed & Verified):** Scaffold verification, context docs, Activity Bar icon/container, 4 Tree Views with `viewsWelcome` empty states, 3 placeholder/utility commands, 3 environment settings, Output Channel.
- **Phase 1 — Read-Only Metadata Discovery & Parser (Verified):** Non-destructive `.jws` / `.jpr` parsing and workspace/project tree rendering.
- **Phase 2 — Java Project Adapter (Verified):** Bridge JDK 8 source paths and library classpaths to `redhat.java` without altering `.jws` / `.jpr`.
- **Phase 3 — Build & Compile Tasks (Implemented — Pending F5 Verification):** Integrate JDeveloper / Oracle build tools (`ojmake` + Safe Clean) into VS Code Tasks and `Build Tasks` View.
- **Phase 4 — Deployment Profiles & Packaging (Implemented — Pending F5 Verification):** Discover `.jws`/`.jpr` deployment profiles in `Deployment Profiles` View and run EAR/WAR/EJB JAR packaging via `ojdeploy64`.
- **Phase 5 — WebLogic Server Integration (Implemented — Pending F5 Verification):** Auto-detect local domains, inspect `config.xml`, start/stop/force-kill WebLogic, stream logs to `WebLogic Server` channel, store credentials in `SecretStorage`, and deploy/redeploy/undeploy/list apps via `weblogic.Deployer` in `Servers` View.
- **Phase 6 — Debugging & Java EE Workflow (Implemented — Pending F5 Verification):** One-click `Run on WebLogic` / `Run (No Compile)` / `Debug on WebLogic` from JSP/HTML context menus, persistent default run profile selection, automatic browser launch, and remote JDWP Java attach via `vscjava.vscode-java-debug`.
- **Phase 6.5 — Fast Dev Mode & Live Web Sync (Implemented — Pending F5 Verification):** Exploded `-nostage` EAR/WAR deployment under `.jdev-vscode/exploded/`, XSD-safe `weblogic.xml` dev reload patching, automatic `<100ms` Live Web Sync on save via Status Bar, incremental Java recompile sync, and `Rebuild & Redeploy Exploded App`.
- **Phase 7.0 — Modular Refactoring (Completed & Verified):** Extracted `weblogicOutputParser.ts` from `weblogicCommandBuilder.ts`; decomposed `weblogicServerService.ts` into `weblogicCredentialsService.ts`, `weblogicLifecycleService.ts`, `weblogicDeployerService.ts`, and a thin facade; moved command handlers from `extension.ts` into `src/commands/` (`projectCommands.ts`, `serverCommands.ts`, `runDebugCommands.ts`).
- **Phase 7A — Performance Leap (Implemented — Pending F5 Verification):** Extracted `weblogicAppXmlPatcher.ts`, added `classSyncHelper.ts` + `LiveClassSyncService` (silent `.jdev-vscode/bin` sync & smart `ojmake64` skip), `DirectExplodedAssembler` (in-place diff assembly skipping 80 MB `.ear` zip/unzip with `ojdeploy64` fallback), and opt-in `weblogicFastSwap`.
- **Phase 7A.5 — WLS REST Fast-Path, Auto-Refresh, Fast Startup & Async Copy (Implemented — Pending F5 Verification):** Added pure-Node `weblogicRestClient.ts` (`listAppDeployments`, `shutdownServer` with `SUSPENDING` graceful/`forceShutdown` escalation, `deployApp`, `redeployApp`, `undeployApp` with HTTP `202` polling & automatic CLI fallback), live deployment state icons + automatic `Deployments` refresh, `disableDerbyOnStart` (default `false`) + Fast Debug JDWP (`debugFlag=false`) + `fastServerStartup` (default `true`), event-driven `waitForServerRunning()`, and bounded-concurrency async parallel copy.
- **Phase 7B — Superior UX, Conflict Guard & Environment Doctor (Implemented — Pending F5 Verification):** Added colorized `WebLogicLogTerminal` (`Pseudoterminal` + clickable Java stack traces via `weblogicLogFormatter.ts`), unified `StatusBarHub` with 9-action QuickPick, `PreFlightGuardService` + `preFlightConflictDetector.ts` (sibling JNDI & port mismatch guard), and read-only `EnvironmentDoctorService`.
- **Phase 7C — Xlogic Rebrand, UX Polish & VSIX Packaging (Completed):** Rebranded to **Xlogic** (`xlogic` v1.0.0), added monochrome SVG & RGBA PNG icons, polished `viewsWelcome`/menus/Markdown tooltips/system-app undeploy guard, added Zero-Touch `Close Application` (`jdeveloper.closeApplication`) with `workspaceState` persistence (`workspaceStateHelper.ts`), added generic transitive import un-exclusion (`jdeveloper.sourceExclusionMode`) + built-in Jersey 1.x mapping, updated docs/packaging rules, and built `xlogic-1.0.0.vsix` (113.1 KB).
- **Phase 7 — Hardening & Packaging (Completed & Verified):** `81/81` unit tests passing across `18` test suites and production `.vsix` packaging ready for real-world usage.

## MVP Criteria
- Open and inspect `.jws`/`.jpr` workspaces read-only without changing legacy metadata.
- Provide working JDK 8 Java IntelliSense and navigation via `redhat.java`.
- Support building, packaging, deploying to WebLogic, and debugging in VS Code.
