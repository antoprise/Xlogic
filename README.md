# Xlogic for VS Code (`xlogic` v1.0.0)

**Xlogic Domain (10–15s WebLogic Runtime), Direct Exploded Build & Live Sync for Enterprise Java on VS Code**

Xlogic brings full-featured **Oracle JDeveloper 12c** (`.jws` / `.jpr`, JDK 8, EJB/WAR/EAR) and **Oracle WebLogic Server 12.2.1.4** workflows to Visual Studio Code—**without converting projects to Maven/Gradle and without modifying legacy `.jws`, `.jpr`, or source domain files**.

---

## Core Features

- **Xlogic Domain (One-Click 10–15s Lightweight WebLogic Runtime + Offline DataSource Cloner):**
  - Core flagship feature: **`Xlogic: Create Xlogic Domain (Clone DataSources)`** (`jdeveloper.createFastDomain`) provisions a stripped, ultra-fast Basic WebLogic Server Domain (no JRF/ADF/WSM-PM/DMS bloat — boots in **~10–15s** with automatic `DERBY_FLAG=false`) under `~/xlogic_domains/XlogicDomain`.
  - Automatically clones JDBC DataSources read-only from an existing JDeveloper `DefaultDomain` and re-encrypts `<password-encrypted>` in memory using offline WLST (`SerializedSystemIni` + `ClearOrEncryptedService`), leaving source domains untouched and storing zero plaintext credentials on disk.
- **Fast-Path Exploded Build & Live Sync:**
  - `DirectExplodedAssembler` builds and diff-syncs multi-module EAR/WAR layouts in-place under `.jdev-vscode/exploded/` (skipping ~80 MB `.ear` zip/unzip cycles, normalizing `jar:file:/.../!` archive URLs, and falling back to `ojdeploy64` only when needed).
  - Automatic `<100ms` **Live Web Sync** for `public_html/` assets and silent **Live `.class` Sync** from `.jdev-vscode/bin` (with Hot Code Replace / opt-in `<fast-swap>`).
  - **Zero-Touch Java IntelliSense (`redhat.java`):** Read-only `.jws` / `.jpr` parsing with **Smart Transitive Import Un-Exclusion** (`jdeveloper.sourceExclusionMode`), cross-module seed resolution, built-in **Jersey 1.x** / Oracle library resolution, and automatic `.git/info/exclude` protection.
- **Zero-Touch Server & Application Management:**
  - **Domain-Based Server Labels & Rename Server:** Displays distinct domain names (`DefaultDomain`, `XlogicDomain`) instead of repeated `DefaultServer` labels, and supports **Rename Server** (`jdeveloper.renameServer`) via `globalState` UI aliases (empty input resets to default) without touching disk or `config.xml`.
  - **Close Application:** **`Xlogic: Close Application`** (`jdeveloper.closeApplication`) unloads `.jws` workspaces cleanly from the Activity Bar without deleting or editing any workspace files.
  - **WebLogic REST Fast-Path:** Fast app listing, 5-arg WLS 12.2.1.4 REST `deploy`/`redeploy`/`undeploy`, live deployment status icons, and graceful `SUSPENDING` shutdown with automatic REST `forceShutdown` / CLI fallback.
- **Developer UX & Diagnostics:**
  - **Colorized WebLogic Log Terminal** (`Pseudoterminal` + `TerminalLinkProvider`) with clickable Java stack traces jumping directly to source lines.
  - **Unified Status Bar Hub** (`Ctrl+Shift+P` → `Xlogic: Open Status Bar Command Hub`) with a 9-action QuickPick menu.
  - **Pre-Flight Conflict Guard & Environment Doctor:** Checks sibling JNDI/context-root and port conflicts pre-deploy, and validates `Oracle_Home`, `JDK 8`, `ojmake64`, `ojdeploy64`, `weblogic.jar`, domains, and companion extensions.

---

## Prerequisites

1. **OS:** Windows (64-bit)
2. **Oracle JDeveloper 12c / WebLogic 12.2.1.4:** Local `Oracle_Home` (e.g., `C:\Oracle\Middleware\Oracle_Home`)
3. **JDK 8:** Valid JDK 1.8 installation for `ojmake64`, `ojdeploy64`, `weblogic.Deployer`, WLST, and `redhat.java`
4. **Companion Extensions:** `redhat.java` (required), `vscjava.vscode-java-debug`, `vscjava.vscode-java-dependency`, `redhat.vscode-xml`

---

## Quick Start

1. **Install the Extension (`.vsix`):**
   Download `xlogic-1.0.0.vsix` and install via **Extensions** view (`Ctrl+Shift+X` → `...` → **Install from VSIX...**), or run in the folder containing the `.vsix` file:
   ```powershell
   code --install-extension xlogic-1.0.0.vsix --force
   ```
2. **Configure & Import:** Open VS Code, click the **Xlogic** Activity Bar icon → **Environment Doctor** (`$(pulse)`) to verify `Oracle_Home` / `JDK 8`, and open a `.jws` folder (or run **Import Application**).
3. **Create an Xlogic Domain & Run:**
   - Click **Sync Java Project** on your application for JDK 8 IntelliSense.
   - Run **`Xlogic: Create Xlogic Domain (Clone DataSources)`** from the **Servers** `...` menu (or welcome link) to spin up a 10–15s WebLogic runtime with your DataSources cloned—or start `DefaultDomain` directly.
   - Right-click any `.jsp` / `.html` file → **Run on WebLogic** or **Debug on WebLogic**.

---

## Key Commands

| Command Title | Command ID | Purpose |
| --- | --- | --- |
| `Xlogic: Create Xlogic Domain (Clone DataSources)` | `jdeveloper.createFastDomain` | Create Xlogic Domain (~10–15s) & clone DataSources offline |
| `Xlogic: Rename Server` | `jdeveloper.renameServer` | Set/reset Zero-Touch server alias in `globalState` |
| `Xlogic: Import Application` / `Close Application` | `jdeveloper.importApplication` / `jdeveloper.closeApplication` | Load or unload `.jws` apps (Zero-Touch) |
| `Xlogic: Sync Java Project` | `jdeveloper.syncJavaProject` | Generate `.project`/`.classpath` on JDK 8 |
| `Xlogic: Start` / `Debug` / `Stop` / `Force Kill` | `jdeveloper.startWebLogic` / `startWebLogicDebug` / `stopWebLogic` / `forceKillWebLogic` | Manage WebLogic lifecycle & JDWP attach |
| `Xlogic: Run on WebLogic` / `Debug on WebLogic` | `jdeveloper.runFileOnWebLogic` / `jdeveloper.debugFileOnWebLogic` | Exploded fast deploy, start server & open URL |
| `Xlogic: Rebuild & Redeploy Exploded App` | `jdeveloper.rebuildExplodedApp` | Full compile, exploded assembly & `-redeploy` |
| `Xlogic: Redeploy Synced Classes` | `jdeveloper.redeploySyncedClasses` | Fast `-redeploy -nostage` for pending `.class` edits |
| `Xlogic: Open Status Bar Command Hub` | `jdeveloper.openStatusBarHub` | Open unified 9-action Status Bar QuickPick |
| `Xlogic: Open WebLogic Log Terminal` | `jdeveloper.openWebLogicLogTerminal` | Open colorized server terminal with stack-trace links |
| `Xlogic: Environment Doctor` | `jdeveloper.runEnvironmentDoctor` | Diagnose `Oracle_Home`, JDK 8, domains & sync state |

---

## Key Settings

| Setting Key | Default | Description |
| --- | --- | --- |
| `jdeveloper.jdeveloperHome` | `""` | Path to JDeveloper home or `Oracle_Home` |
| `jdeveloper.javaHome` | `""` | Path to JDK 8 installation |
| `jdeveloper.weblogicHome` | `""` | Optional `wlserver` path (auto-detected from `Oracle_Home`) |
| `jdeveloper.weblogicDomainHome` | `""` | Active domain path (empty = auto-detect primary `DefaultDomain`) |
| `jdeveloper.fastDevMode` | `true` | Deploy exploded `-nostage` directory under `.jdev-vscode/exploded/` |
| `jdeveloper.directExplodedAssembly` | `true` | Diff-update exploded EAR/WAR directly without `ojdeploy64` zip/unzip |
| `jdeveloper.liveWebSync` / `jdeveloper.liveClassSync` | `true` / `true` | Auto-sync saved web assets and `.jdev-vscode/bin` classes |
| `jdeveloper.sourceExclusionMode` | `"smart"` | `smart` (transitive un-exclude), `strict`, or `off` |
| `jdeveloper.useWebLogicRestApi` | `true` | Use WebLogic 12c REST API with automatic CLI fallback |
| `jdeveloper.useColorizedLogTerminal` | `true` | Stream server logs to colorized terminal with stack-trace links |
| `jdeveloper.enablePreFlightGuard` | `true` | Detect sibling JNDI & port conflicts prior to deploy |
| `jdeveloper.fastServerStartup` | `true` | Append tiered compilation C1 flags & default `1024m` ParallelGC heap |
| `jdeveloper.disableDerbyOnStart` | `false` | Keep `false` for `DefaultDomain`; auto-enabled on **Xlogic Domain** |
| `jdeveloper.weblogicFastSwap` | `false` | Opt-in `<fast-swap>` injection (keep `false` for EJB 2.x / JPA weaving) |

---

## Troubleshooting

- **Windows Defender slowness during build / exploded sync:** Add exclusions in Windows Security for your `.jws` workspace folders (`.jdev-vscode/`), `~/xlogic_domains`, and `Oracle_Home` to eliminate real-time AV scan stalls.
- **`DefaultDomain` vs `XlogicDomain`:** JDeveloper's `DefaultDomain` loads JRF/ADF/OPSS/MDS and requires Derby (`disableDerbyOnStart: false`, ~45–90s boot). An **Xlogic Domain** uses the lightweight Basic WebLogic Server Domain template with `DERBY_FLAG=false` (~10–15s boot) and clones your JDBC DataSources automatically—stop `DefaultDomain` first if both share port `7101`.
- **WLST Error `CFGFWK-60326` on domain creation:** Domain directory segments must contain only `[A-Za-z0-9_-]` (no `.` like `.xlogic` and no spaces). Always use paths such as `C:\Users\<user>\xlogic_domains\XlogicDomain`.
- **`<File>.java` not on classpath / `cannot be resolved to a type`:** Keep `jdeveloper.sourceExclusionMode` on `"smart"` and run **Xlogic: Sync Java Project**.
- **Stop Server `SUSPENDING` state:** Xlogic sends `{ ignoreSessions: true, timeout: 10 }` via REST and escalates to REST `forceShutdown` if needed.
