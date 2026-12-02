# `Xlogic` (`vscode-jdeveloper`)

## Goal
Build a VS Code extension acting as a non-invasive integration layer for **Oracle JDeveloper 12c** applications (Legacy Java EE, JDK 8, WebLogic 12.2.1.4) inside VS Code—without migrating projects to Maven/Gradle and without modifying legacy `.jws` or `.jpr` metadata files. (User-facing branding is **Xlogic** `xlogic` by `kasipan`, while internal command/config IDs retain the `jdeveloper.*` namespace for compatibility.)

## Current Status
- **Status:** **Xlogic v1.0.0 — Production-Ready & Packaged** (`xlogic-1.0.0.vsix` — 121.45 KB, 10 files; **`92/92` unit tests passing across `20` suites / 17 test files**)
- **Install:** `code --install-extension xlogic-1.0.0.vsix --force` (from the folder containing the `.vsix` package)

## Scope & Non-Goals
- **In-Scope:** Native Activity Bar views, `viewsWelcome`, commands, configuration, colorized `Pseudoterminal` + Output Channel, tasks, Status Bar Hub, offline WLST **Xlogic Domain** provisioning (with DataSource cloning), and WebLogic REST/CLI lifecycle & debugging.
- **Non-Goals:** No Maven/Gradle migration, no mutation of `.jws`/`.jpr`/source domains, no React/Webview UI, and zero runtime npm dependencies.

## Module & Architecture Map
Follow single-responsibility layering with strict acyclic dependencies (`src/core/` has zero `vscode` imports; new/focused helpers stay `<=300` LOC):
- `src/core/`:
  - `adapter/`: `eclipseProjectGenerator.ts`, `sourceRootHelper.ts`, `sourceImportResolver.ts` (multi-root `.classpath`, dot-folder precision, smart transitive import un-exclusion).
  - `build/` & `deploy/`: `ojmakeCommandBuilder.ts`, `ojmakeOutputParser.ts`, `ojdeployCommandBuilder.ts`.
  - `libraries/`, `models/`, `parsers/`, `xml/`, `zip/`: `oracleLibraryResolver.ts` (incl. Jersey 1.x + demand-driven umbrella resolution), `jdeveloperModel.ts`, `jwsParser.ts`, `jprParser.ts`, `jdevXmlHelper.ts`, `jarEntryReader.ts`.
  - `server/`: `fastDomainBuilder.ts`, `fastDomainScriptTemplate.ts` (strict Jython 2.2.1 WLST offline **Xlogic Domain** script + Error 60326 dot-free path validation), `fastDomainJdbcHelper.ts`, `serverAliasHelper.ts` (Zero-Touch `globalState` server aliases & domain-based default names).
  - `weblogic/`: `weblogicDomainInspector.ts`, `weblogicCommandBuilder.ts`, `weblogicOutputParser.ts`, `weblogicRestClient.ts` (WLS 12.2.1.4 REST deploy/redeploy/undeploy/shutdown), `explodedDeployBuilder.ts`, `directExplodedAssembler.ts`, `classSyncHelper.ts`, `weblogicAppXmlPatcher.ts`, `weblogicLogFormatter.ts`, `preFlightConflictDetector.ts`, `webRunTargetResolver.ts`.
  - `workspace/`: `workspaceStateHelper.ts` (Zero-Touch `importedJwsPaths` / `dismissedJwsPaths` tracking).
  - `xml/` & `zip/`: `jdevXmlHelper.ts`, `jdevUrlHelper.ts` (`jar:file:/.../!` archive URL normalization), `jarEntryReader.ts`.
- `src/services/`: `applicationDiscoveryService.ts`, `javaProjectAdapterService.ts`, `buildService.ts`, `deploymentService.ts`, `oracleCliSupport.ts`, `weblogicServerService.ts` (thin facade), `weblogicCredentialsService.ts`, `weblogicLifecycleService.ts`, `weblogicDeployerService.ts`, `fastDomainService.ts`, `fastDomainPrompts.ts`, `liveWebSyncService.ts`, `liveClassSyncService.ts`, `runDebugService.ts`, `preFlightGuardService.ts`, `environmentDoctorService.ts`.
- `src/commands/`: `projectCommands.ts`, `serverCommands.ts`, `runDebugCommands.ts`; `src/extension.ts` handles activation wiring only.
- `src/providers/` & `src/ui/`: `applicationsTreeDataProvider.ts`, `buildTasksTreeDataProvider.ts`, `deploymentProfilesTreeDataProvider.ts`, `serversTreeDataProvider.ts`, `jdeveloperTaskProvider.ts`, `statusBarHub.ts`, `weblogicLogTerminal.ts`.

## Reuse-First Architecture
- **VS Code Native APIs:** `viewsContainers`, `views`, `viewsWelcome`, `commands`, `configuration`, `TreeDataProvider`, `OutputChannel`, `TaskProvider`, `Pseudoterminal`, `TerminalLinkProvider`, `StatusBarItem`, `SecretStorage`, `QuickPick`.
- **Companion Extensions:** `redhat.java`, `vscjava.vscode-java-debug`, `vscjava.vscode-java-dependency`, `redhat.vscode-xml`.

## Completed Milestones (v1.0.0)
- **Phases 0–2 — Foundation, Metadata Discovery & Java Adapter (Completed):** Non-destructive `.jws`/`.jpr` parsing, Activity Bar views, JDK 8 `.project`/`.classpath` bridging, smart transitive import un-exclusion (`jdeveloper.sourceExclusionMode`), and Jersey 1.x library mapping.
- **Phases 3–6.5 — Build, Packaging, WebLogic Lifecycle, Debug & Live Sync (Completed):** `ojmake64`/Safe Clean tasks, `ojdeploy64` packaging, domain discovery & `SecretStorage` auth, `Run/Debug on WebLogic` + JDWP attach, exploded `-nostage` deploys, `<100ms` Live Web Sync, and incremental `.class` sync.
- **Phases 7.0–7B — Modular Refactor, Direct Assembly, REST Fast-Path & UX Polish (Completed):** Modularized WebLogic services & commands; added `DirectExplodedAssembler`, `LiveClassSyncService`, `weblogicRestClient` (incl. `SUSPENDING` `forceShutdown` escalation), `WebLogicLogTerminal` (colorized logs + clickable stack traces), `StatusBarHub`, `PreFlightGuardService`, and `EnvironmentDoctorService`.
- **Phase 7C — Xlogic Rebrand & VSIX Packaging (Completed):** Rebranded to **Xlogic** (`xlogic` v1.0.0), added monochrome SVG/PNG icons, polished `viewsWelcome`/menus/Markdown tooltips/system-app guard, and added Zero-Touch **Close Application** (`jdeveloper.closeApplication` + `workspaceStateHelper.ts`).
- **Post-7C v1.0.0 Core Additions (Completed & Verified):**
  - **Xlogic Domain (`jdeveloper.createFastDomain`):** Flagship offline WLST (`Jython 2.2.1`) lightweight WebLogic Domain under `~/xlogic_domains/XlogicDomain` (~10–15s boot, Error `60326` dot-free path validation, automatic `DERBY_FLAG=false`, encrypted `boot.properties`) + read-only DataSource cloning & in-memory `SerializedSystemIni` password re-encryption.
  - **Domain Default Names & Zero-Touch Rename Server (`jdeveloper.renameServer`):** Servers display domain names (`DefaultDomain`, `XlogicDomain`) cleanly across Tree/StatusBar/QuickPicks and support `globalState` aliases (`jdeveloper.serverAliases`) with empty-input reset.
  - **Exploded `jar:file:/.../!` URL Unblock & WLS 12.2.1.4 REST Signature Fix:** Added `jdevUrlHelper.ts` to normalize `jar:file:/.../!` library paths for `DirectExplodedAssembler` and updated REST `deploy`/`redeploy` payloads (`applicationPath`, `plan: ""`, string `deploymentOptions`).

## Future Backlog (v1.1+ — Planned)
- Optional Java EE / EJB 2.x–3.x creation & deployment descriptor helpers.
- Additional domain/deployment utilities (e.g., DataSource test/health probe, multi-domain workspace profile presets, Marketplace README screenshots).
