# Xlogic for VS Code

**Zero-Touch Fast Build, Live Sync & Server Runtime for Enterprise Java on VS Code**

Xlogic brings full-featured Oracle JDeveloper 12c (`.jws` / `.jpr`, JDK 8, EJB/WAR/EAR, WebLogic Server 12c) development to Visual Studio Code **without converting projects to Maven/Gradle or modifying legacy `.jws` / `.jpr` files**.

---

## Key Features

- **Zero-Touch Project Discovery & Java IntelliSense:** Parses `.jws` / `.jpr` read-only and configures `.project` / `.classpath` for `redhat.java` on JDK 8—including **Smart Transitive Import Un-Exclusion**, built-in **Jersey 1.x** / Oracle library resolution, and automatic `.git/info/exclude` protection.
- **Fast-Path Exploded Build & Direct Assembly:** Assembles multi-module EAR/WAR exploded layouts in-place under `.jdev-vscode/exploded/` (skipping ~80 MB `.ear` zip/unzip cycles via direct JAR/class diffing with automatic `ojdeploy64` fallback).
- **Live `.class` & Web Sync on Save:** Silently syncs `public_html/` assets (`<100ms`) and compiled `.jdev-vscode/bin/` `.class` families (pausing cleanly on Java errors), with Hot Code Replace (HCR) or opt-in WebLogic FastSwap.
- **WebLogic Lifecycle & REST Fast-Path:** Uses WebLogic 12c Management REST API (`shutdown`, `forceShutdown`, `deploy`, `redeploy`, `undeploy`, live state polling) with automatic `weblogic.Deployer` / `stopWebLogic.cmd` CLI fallback and fast JVM startup tuning.
- **Colorized WebLogic Log Terminal:** Streams server logs with ANSI severity/`<BEA-*>`/state highlighting and clickable Java stack traces (`at pkg.Class.method(File.java:142)`) that jump straight to the exact source line.
- **Unified Status Bar Hub (`Ctrl+Shift+P` → `Xlogic: Open Status Bar Command Hub`):** Consolidates WebLogic state, live web/class sync, and JDWP debug status into a single status bar item with a 9-action QuickPick menu.
- **Pre-Flight Conflict Guard & Environment Doctor:** Detects sibling JNDI/context-root collisions and port mismatches before deploy, and verifies `Oracle_Home`, `ojmake64`, `ojdeploy64`, `weblogic.jar`, JDK 8, domains, and companion extensions in one click.

---

## Prerequisites

1. **OS:** Windows (64-bit)
2. **Oracle JDeveloper 12c / WebLogic 12c:** Local `Oracle_Home` (e.g., `C:\Oracle\Middleware\Oracle_Home`)
3. **JDK 8:** Valid JDK 1.8 installation for `ojmake64`, `ojdeploy64`, `weblogic.Deployer`, and `redhat.java`
4. **Companion Extensions:** `redhat.java`, `vscjava.vscode-java-debug`, `vscjava.vscode-java-dependency`, `redhat.vscode-xml`

---

## 3-Step Quick Start

1. **Install & Open Workspace:** Install `xlogic-1.0.0.vsix` and open a folder containing a `.jws` workspace file (or click the **Xlogic** icon on the Activity Bar → **Import Application**).
2. **Verify Environment:** Click the **Run Environment Doctor** icon (`$(pulse)`) in the **Applications** or **Servers** view title bar to verify `Oracle_Home`, `JDK 8`, and discovered domains, or configure `jdeveloper.jdeveloperHome` / `jdeveloper.javaHome`.
3. **Sync & Run:** Click **Sync Java Project** on your application for full JDK 8 IntelliSense, then right-click any `.jsp` / `.html` file → **Run on WebLogic** or **Debug on WebLogic**.

---

## Key Commands

| Command | Purpose |
| --- | --- |
| `Xlogic: Sync Java Project` | Generate Eclipse JDT `.project`/`.classpath` on JDK 8 |
| `Xlogic: Run on WebLogic` / `Debug on WebLogic` | Exploded fast deploy, start server, attach JDWP & open URL |
| `Xlogic: Rebuild & Redeploy Exploded App` | Force full compile, exploded assembly & `-redeploy` |
| `Xlogic: Redeploy Synced Classes` | Fast `-redeploy -nostage` for pending `.class` changes |
| `Xlogic: Open Status Bar Command Hub` | Open unified 9-action QuickPick menu |
| `Xlogic: Open WebLogic Log Terminal` | Open colorized server terminal with clickable stack traces |
| `Xlogic: Environment Doctor` | Diagnose tooling, JDK 8, domain mode, and workspace sync state |

---

## Key Settings

| Setting | Default | Description |
| --- | --- | --- |
| `jdeveloper.jdeveloperHome` | `""` | Path to JDeveloper home or `Oracle_Home` |
| `jdeveloper.javaHome` | `""` | Path to JDK 8 installation |
| `jdeveloper.weblogicHome` | `""` | Optional path to `wlserver` (auto-detected from `Oracle_Home`) |
| `jdeveloper.fastDevMode` | `true` | Deploy exploded `-nostage` directory under `.jdev-vscode/exploded/` |
| `jdeveloper.sourceExclusionMode` | `"smart"` | `smart` (transitive un-exclude), `strict`, or `off` |
| `jdeveloper.useWebLogicRestApi` | `true` | Use WebLogic 12c REST API for fast deploy/stop/refresh |
| `jdeveloper.useColorizedLogTerminal` | `true` | Stream logs into colorized terminal with stack-trace links |
| `jdeveloper.enablePreFlightGuard` | `true` | Check sibling JNDI & port conflicts prior to deploy |
| `jdeveloper.fastServerStartup` | `true` | Apply tiered compilation C1 startup flags & default 1024m heap |
| `jdeveloper.disableDerbyOnStart` | `false` | Keep `false` for JDeveloper `DefaultDomain` (OPSS/MDS uses Derby) |

---

## Troubleshooting

- **`<File>.java` not on classpath / `cannot be resolved to a type`:** Keep `jdeveloper.sourceExclusionMode` on `"smart"` and re-run **Xlogic: Sync Java Project**; smart resolution un-excludes any `.jpr`-excluded class referenced by active sources across modules.
- **Slow first deploy or stale `config.xml` state:** Ensure `jdeveloper.fastDevMode` and `jdeveloper.useWebLogicRestApi` are `true`, and run **Xlogic: Environment Doctor** to check domain Development Mode and tool paths.
- **Stop Server `SUSPENDING` state:** Xlogic sends `{ ignoreSessions: true, timeout: 10 }` via REST and escalates cleanly to REST `forceShutdown` if the port stays open.
