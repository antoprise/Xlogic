# Changelog

All notable changes to the **Xlogic** extension will be documented in this file.

## [1.0.0] - 2026-12-01

### Added
- Rebranded extension to **Xlogic** (`xlogic` v1.0.0) with new monochrome Activity Bar SVG (`resources/activity-icon.svg`) and 256x256 PNG extension icon (`resources/icon.png`).
- **Colorized WebLogic Log Terminal** (`Pseudoterminal` + `TerminalLinkProvider`) with 5,000-line ring buffer and clickable Java stack traces jumping directly to source lines.
- **Unified Status Bar Hub** (`Xlogic: Open Status Bar Command Hub`) consolidating WebLogic status, Live Web Sync, Live `.class` Sync, and JDWP debug state with a 9-action QuickPick menu.
- **Pre-Flight Conflict Guard** detecting sibling JNDI/context-root collisions and port mismatches prior to WebLogic deployment.
- **Environment Doctor** (`Xlogic: Environment Doctor`) performing read-only checks for `Oracle_Home`, `ojmake64`, `ojdeploy64`, `weblogic.jar`, JDK 8, domain dev mode, companion extensions, and `.classpath` readiness with QuickPick fixes.
- **Smart Transitive Import Un-Exclusion** (`jdeveloper.sourceExclusionMode`: `"smart"` | `"strict"` | `"off"`), cross-module dependency seed resolution, and built-in **Jersey 1.x** (`com.sun.jersey`) + demand-driven umbrella JAR mapping.
- **Xlogic Domain (`Xlogic: Create Xlogic Domain (Clone DataSources)`):** Core feature creating a 10–15s lightweight WebLogic Domain under `~/xlogic_domains/XlogicDomain` via Jython 2.2.1 offline WLST with `DERBY_FLAG=false` and read-only JDBC DataSource cloning + password re-encryption (`SerializedSystemIni`).
- **Domain Default Names & Zero-Touch Rename Server (`Xlogic: Rename Server`):** Displays domain names (`DefaultDomain`, `XlogicDomain`) cleanly without repeating `DefaultServer`, and persists optional custom aliases in `globalState`.
- **Zero-Touch Close Application (`Xlogic: Close Application`):** Cleanly unloads imported/discovered `.jws` workspaces without modifying files on disk.
- **WebLogic REST Fast-Path (`useWebLogicRestApi`):** Async exploded assembly (`DirectExplodedAssembler` with `jar:file:/.../!` URL normalization), Live `.class` Sync, opt-in WebLogic FastSwap, WLS 12.2.1.4 REST `deploy`/`redeploy` signature compliance, and graceful `SUSPENDING` shutdown escalation.

### Improved
- Polished Activity Bar `viewsWelcome`, decluttered `view/title` toolbars, added state-aware inline actions for stopped/running/busy servers and non-system deployments, and upgraded tree tooltips to Markdown.
