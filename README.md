# JDeveloper Tools for VS Code

VS Code Extension สำหรับพัฒนา **Oracle JDeveloper 12c** (Legacy Java EE / JDK 8 / WebLogic) บน Visual Studio Code ได้แบบครบวงจร **โดยไม่ต้องแปลงโปรเจกต์เป็น Maven/Gradle และไม่แก้ไขไฟล์ `.jws` / `.jpr` เดิม**

### Key Features

- **Non-Invasive Project Discovery:** อ่านไฟล์ `.jws` / `.jpr` แบบ Read-only และเชื่อม Classpath / Source Roots ให้ Java Language Server (`redhat.java`) รองรับ IntelliSense และ Go to Definition บน JDK 8 ผ่าน `Sync Java Project`
- **Native Build & Clean (`ojmake`):** สั่ง Make, Rebuild และ Safe Clean ทั้งระดับ Application และ Project ผ่าน **Build Tasks** View หรือ VS Code Tasks
- **Archive Packaging (`ojdeploy64`):** ค้นหา Deployment Profiles (`.ear`, `.war`, `.jar`) ใน **Deployment Profiles** View เพื่อแพ็กไฟล์ Archive หรือสั่ง `Package & Deploy to WebLogic`
- **WebLogic Lifecycle Manager (`Servers` View):** ตรวจจับ Local Domain อัตโนมัติ สตาร์ต/สต็อป/รีสตาร์ต WebLogic ดู Log แบบ Real-time และจัดการ Deployed Applications พร้อมเก็บ Credentials อย่างปลอดภัยใน VS Code `SecretStorage`
- **One-Click Run & Remote Debugging:** คลิกขวาที่ไฟล์ `.jsp`, `.jspx`, `.html`, `.xhtml` เพื่อสั่ง Build → Deploy → เปิดเบราว์เซอร์อัตโนมัติ พร้อม Remote JDWP Debugging และ Hot Code Replace (HCR)
- **Fast Dev Mode (`Exploded -nostage`) & Live Web Sync on Save:** แก้ไฟล์เว็บแล้วกด `Ctrl+S` ระบบซิงก์เข้า Exploded Directory ทันทีภายในเสี้ยววินาที สลับไปกด Refresh บนเบราว์เซอร์ได้ทันทีโดยไม่ต้อง Redeploy ใหม่ทั้ง `.ear`

---

## ข้อกำหนดเบื้องต้น (Prerequisites)

1. **ระบบปฏิบัติการ:** Windows (64-bit)
2. **Oracle JDeveloper 12c:** ติดตั้งในเครื่องพร้อมโครงสร้าง `Oracle_Home` (เช่น `C:\Oracle\Middleware\Oracle_Home` ที่มีโฟลเดอร์ `\jdeveloper` และ `\wlserver`)
3. **JDK 8:** เช่น `C:\Program Files\Java\jdk1.8.0_xxx` สำหรับรัน `ojmake`, `ojdeploy`, `weblogic.Deployer` และให้ `redhat.java` ใช้อ้างอิง
4. **WebLogic Domain (Development Mode):**
   - Integrated `DefaultDomain` ใต้ `%APPDATA%\JDeveloper\<system-dir>\DefaultDomain` (ตรวจจับให้อัตโนมัติ) หรือ
   - Standalone Domain ที่มี `config\config.xml` และ `bin\startWebLogic.cmd` (ตั้งค่าผ่าน `jdeveloper.weblogicDomainHome`)
5. **Companion Extensions:**
   - **ติดตั้งให้พร้อม Extension:** `Language Support for Java(TM) by Red Hat` (`redhat.java`), `Debugger for Java` (`vscjava.vscode-java-debug`), `Project Manager for Java` (`vscjava.vscode-java-dependency`) และ `XML` (`redhat.vscode-xml`)
   - **แนะนำเพิ่มเติม:** `Extension Pack for Java` (`vscjava.vscode-java-pack`) เพื่อการใช้งาน Java และ Debugging ที่สมบูรณ์ที่สุด

---

## การติดตั้ง (Installation)

### วิธีที่ 1 — ติดตั้งผ่าน VS Code UI
1. เปิด **Extensions** View (`Ctrl+Shift+X`)
2. คลิกปุ่ม **`...`** (Views and More Actions) ที่มุมขวาบนของแถบ Extensions
3. เลือก **Install from VSIX...**
4. เลือกไฟล์ `vscode-jdeveloper-0.0.1.vsix` แล้วกด **Reload** เมื่อติดตั้งเสร็จ

### วิธีที่ 2 — ติดตั้งผ่าน Terminal (CLI)
```powershell
code --install-extension vscode-jdeveloper-0.0.1.vsix
```

---

## เริ่มต้นใช้งานเร็ว (Quick Start)

1. **เปิดโปรเจกต์:** เปิดโฟลเดอร์ที่มีไฟล์ `.jws` (เช่น `MyApp.jws`) ใน VS Code (หรือคลิกไอคอน **JDeveloper Tools** บน Activity Bar แล้วกด **`Import Application`**)
2. **ตั้งค่า Paths:** คลิกไอคอนรูปเฟือง (**Open Settings**) ใน view หรือเปิดคำสั่ง `JDeveloper: Open Settings` แล้วระบุ:
   - `jdeveloper.jdeveloperHome`: เช่น `C:\Oracle\Middleware\Oracle_Home\jdeveloper`
   - `jdeveloper.javaHome`: เช่น `C:\Program Files\Java\jdk1.8.0_xxx`
   - `jdeveloper.weblogicHome`: เช่น `C:\Oracle\Middleware\Oracle_Home\wlserver` *(เว้นว่างได้หากอยู่ใน `Oracle_Home` เดียวกัน ระบบจะหาให้อัตโนมัติ)*
3. **เชื่อม Java IntelliSense (ทำครั้งแรก):** ใน **Applications** View คลิกไอคอน Sync (**`Sync Java Project`**) บน Application เพื่อให้ VS Code โหลด Source Roots และ Libraries ของ JDK 8 ได้ถูกต้อง
4. **ตั้งค่า WebLogic Domain & Credentials:**
   - เปิด **Servers** View ตรวจดู Domain (ระบบตรวจจับ `DefaultDomain` ให้อัตโนมัติ หรือคลิกขวาเลือก **`Set as Active WebLogic Domain`**)
   - คลิกขวาที่ Domain → เลือก **`Set WebLogic Credentials`** เพื่อกรอก Username / Password ที่ใช้เข้า WebLogic Admin Console (บันทึกลง VS Code `SecretStorage`)
5. **Run ครั้งแรก:** คลิกขวาที่ไฟล์หน้าเว็บ เช่น `View/public_html/index.jsp` → เลือก **`Run on WebLogic`** ระบบจะ Start Server (หากยังไม่รัน) → แพ็กและ Deploy แบบ Fast Dev Mode → เปิดหน้าเว็บให้บนเบราว์เซอร์อัตโนมัติ

---

## การใช้งานประจำวัน (Daily Workflows)

### 1. One-Click Run & Remote Debugging (`.jsp` / `.jspx` / `.html` / `.xhtml`)
- คลิกขวาที่ไฟล์เว็บใน **Explorer** หรือภายในหน้า Editor ที่เปิดอยู่ แล้วเลือก:
  - **`Run on WebLogic`**: คอมไพล์/ซิงก์การเปลี่ยนแปลงและเปิด URL บนเบราว์เซอร์
  - **`Run on WebLogic (No Compile)`**: ข้ามขั้นตอนคอมไพล์ Java เพื่อเปิด/Deploy อย่างรวดเร็ว
  - **`Debug on WebLogic`**: สตาร์ต WebLogic ด้วย JDWP Debug Port (`8453` ตามค่า `jdeveloper.weblogicDebugPort`) และ **Attach Java Debugger** ให้อัตโนมัติ
- หากโปรเจกต์มีหลาย Deployment Profiles ใช้คำสั่ง **`JDeveloper: Select Default Run Profile`** เพื่อบันทึก Profile หลักไว้ใช้ประจำ
- **Breakpoints & Hot Code Replace (HCR):** ขณะดีบักด้วย `Debug on WebLogic` (หรือสั่ง **`Attach Java Debugger to WebLogic`** เมื่อเซิร์ฟเวอร์เปิดใน Debug Mode อยู่แล้ว) สามารถวาง Breakpoint ในโค้ด Java (Servlet, EJB, Managed Bean) และใช้ HCR ของ Debugger for Java ได้ตามปกติ

### 2. Fast Dev Mode (`Exploded -nostage`) & Live Web Sync on Save
เมื่อเปิด `jdeveloper.fastDevMode` (ค่าเริ่มต้น `true`):
- **First Run:** ระบบจะแตก Archive ลงใน `.jdev-vscode/exploded/<ProfileName>/`, อัปเดต `WEB-INF/weblogic.xml` เฉพาะในสำเนา Exploded (`page-check-seconds = 1`, `resource-reload-check-secs = 1`) และ Deploy ด้วย `-nostage`
- **Live Web Sync on Save (`jdeveloper.liveWebSync = true`):**
  - แถบ Status Bar ด้านล่างซ้ายจะแสดง **`$(zap) Live Sync: <AppName>`** (คลิกเพื่อ Pause/Resume ชั่วคราวได้)
  - เมื่อแก้ไขไฟล์ `.jsp`, `.jspx`, `.html`, `.js`, `.css` หรือ static assets ใต้ `public_html/` แล้วกด **Save (`Ctrl+S`)** ระบบจะซิงก์ไฟล์เข้า Exploded Directory ทันที → **สลับไปกด Refresh บนเบราว์เซอร์เพื่อดูผลลัพธ์ได้ทันทีโดยไม่ต้อง Redeploy**
- **Descriptor Guard:** หากแก้ไขไฟล์ deployment descriptor (เช่น `web.xml`, `weblogic.xml`, `struts-config*.xml`, `faces-config*.xml`, `application.xml`, `weblogic-application.xml`, `ejb-jar.xml`, `persistence.xml`) ระบบจะซิงก์ให้พร้อมแจ้งเตือนปุ่ม **`Redeploy Now`** เพื่อสั่ง `-redeploy -nostage` ได้ในคลิกเดียว
- **การแก้ไฟล์ Java (`.java`):** กด **`Run on WebLogic`** หรือ **`Debug on WebLogic`** ซ้ำ ระบบจะตรวจจับไฟล์ที่เปลี่ยน รัน `ojmake` แบบ incremental และทำ fast `-redeploy -nostage` เฉพาะ Exploded Directory ให้อัตโนมัติ
- **เมื่อไหร่ต้องใช้ `JDeveloper: Rebuild & Redeploy Exploded App`:**
  - เมื่อมีการเพิ่ม/ลบ JAR dependency ใหม่ใน `.jpr`
  - เมื่อเปลี่ยนโครงสร้างโมดูลหลักใน `application.xml` / Deployment Profile
  - เมื่อไฟล์ใน `.jdev-vscode/exploded/` ไม่ตรงกับ Archive ต้นทางและต้องการสร้าง Exploded Deployment ใหม่ทั้งหมด

### 3. การจัดการ WebLogic Server (`Servers` View)
- **Server Lifecycle:** คลิกขวาหรือกดปุ่ม inline บน Domain เพื่อสั่ง **`Start WebLogic Server`**, **`Start WebLogic Server (Debug Mode)`**, **`Stop WebLogic Server`**, หรือ **`Force Kill WebLogic Server`** (เฉพาะโปรเซสที่สตาร์ตจาก VS Code)
- **Logs:** ดู Log การทำงานของ WebLogic Server แบบ real-time ได้ที่ Output Channel **`WebLogic Server`** (ส่วน Log ของ Build / Deploy อยู่ที่ **`JDeveloper Tools`**)
- **Deployed Apps:** ขยายกลุ่ม `Deployments` เพื่อดูรายการแอป กด **`Refresh Deployed Applications`**, **`Redeploy Application`** หรือ **`Undeploy Application`** (รองรับทั้งแอปปกติและแอปที่มี version เช่น `MyApp#1.0` / `-appversion`)
- **Credentials & Console:** เปิดหน้าจัดการผ่าน **`Open WebLogic Admin Console`** หรือตั้งค่า/ล้างรหัสผ่านด้วย **`Set WebLogic Credentials`** และ **`Clear WebLogic Credentials`**

### 4. การแพ็กไฟล์ Archive (`Deployment Profiles` View)
- **`Package Archive Only (.ear/.war/.jar)`** / **`Package Archive Only (No Compile)`** / **`Clean & Package Archive Only`**: ใช้ `ojdeploy64` แพ็กไฟล์ Archive ลงโฟลเดอร์ output โดยยังไม่ Deploy (สามารถกด **`Reveal Archive in File Explorer`** เพื่อเปิดดูไฟล์ได้)
- **`Package & Deploy to WebLogic`**: แพ็กไฟล์ `.ear`/`.war` แบบเต็มรูปแบบแล้วสั่ง Deploy ขึ้น WebLogic ด้วย `weblogic.Deployer` เหมาะสำหรับทดสอบไฟล์ Archive จริงก่อนส่งมอบ

---

## การตั้งค่า (Configuration)

กำหนดค่าผ่าน VS Code Settings (ค้นหา `jdeveloper` หรือใช้คำสั่ง `JDeveloper: Open Settings`):

| Setting Key | Default | คำอธิบาย |
| :--- | :---: | :--- |
| `jdeveloper.jdeveloperHome` | `""` | Path ไปยังโฟลเดอร์ติดตั้ง Oracle JDeveloper 12c (เช่น `C:\Oracle\Middleware\Oracle_Home\jdeveloper`) |
| `jdeveloper.javaHome` | `""` | Path ไปยัง JDK 8 ที่ใช้คอมไพล์และรันโปรเจกต์ (เช่น `C:\Program Files\Java\jdk1.8.0_xxx`) |
| `jdeveloper.weblogicHome` | `""` | Path ไปยัง WebLogic Server (เช่น `C:\Oracle\Middleware\Oracle_Home\wlserver`) — หาให้อัตโนมัติจาก parent `Oracle_Home` หากเว้นว่าง |
| `jdeveloper.weblogicDomainHome` | `""` | Path ของ Active WebLogic Domain (เว้นว่างเพื่อให้ตรวจจับ `DefaultDomain` ในเครื่องอัตโนมัติ) |
| `jdeveloper.weblogicAdminUrl` | `""` | URL ของ WebLogic Admin Server แบบกำหนดเอง (เช่น `t3://127.0.0.1:7101`) — ดึงจาก `config.xml` เมื่อเว้นว่าง |
| `jdeveloper.weblogicUsername` | `"weblogic"` | ชื่อผู้ใช้ Admin สำหรับ `weblogic.Deployer` และ Graceful Shutdown (รหัสผ่านเก็บใน VS Code `SecretStorage`) |
| `jdeveloper.weblogicDebugPort` | `8453` | พอร์ต JDWP Remote Debug เมื่อสตาร์ต WebLogic ใน Debug Mode |
| `jdeveloper.fastDevMode` | `true` | ใช้ Exploded `-nostage` deployment ใต้ `.jdev-vscode/exploded/` สำหรับ Run/Debug ที่รวดเร็วและ Live Web Sync |
| `jdeveloper.liveWebSync` | `true` | ซิงก์ไฟล์ JSP, HTML, JS, CSS และ static web assets เข้าสู่ Exploded Deployment อัตโนมัติทุกครั้งที่ Save |

---

## คำสั่งหลัก (Commands Overview)

เรียกใช้ผ่าน Command Palette (`Ctrl+Shift+P`) หรือเมนูคลิกขวาใน Tree View / Explorer:

| Command Title | Command ID | คำอธิบาย |
| :--- | :--- | :--- |
| `JDeveloper: Import Application` | `jdeveloper.importApplication` | เลือกไฟล์ `.jws` เพื่อนำเข้า Workspace |
| `JDeveloper: Sync Java Project` | `jdeveloper.syncJavaProject` | สร้าง/อัปเดต Java adapter files ให้ `redhat.java` บน JDK 8 |
| `JDeveloper: Make Application` | `jdeveloper.makeApplication` | คอมไพล์ทั้ง Application ด้วย `ojmake` |
| `JDeveloper: Rebuild Application` | `jdeveloper.rebuildApplication` | ล้างและคอมไพล์ทั้ง Application ใหม่ทั้งหมด |
| `JDeveloper: Clean Application` | `jdeveloper.cleanApplication` | ลบ output files ของทุก Project อย่างปลอดภัย |
| `JDeveloper: Run on WebLogic` | `jdeveloper.runFileOnWebLogic` | Build, Deploy (Fast Dev Mode) และเปิดไฟล์เว็บในเบราว์เซอร์ |
| `JDeveloper: Run on WebLogic (No Compile)` | `jdeveloper.runFileOnWebLogicNoCompile` | Run/Deploy โดยข้ามขั้นตอนคอมไพล์ Java |
| `JDeveloper: Debug on WebLogic` | `jdeveloper.debugFileOnWebLogic` | Run พร้อมเปิด Debug Mode และ Attach Java Debugger |
| `JDeveloper: Attach Java Debugger to WebLogic` | `jdeveloper.attachWebLogicDebugger` | Attach Java Debugger เข้ากับ WebLogic ที่เปิด Debug Port อยู่ |
| `JDeveloper: Select Default Run Profile` | `jdeveloper.selectDefaultRunProfile` | กำหนด Deployment Profile หลักสำหรับปุ่ม Run/Debug |
| `JDeveloper: Toggle Live Web Sync` | `jdeveloper.toggleLiveWebSync` | เปิดหรือพักการทำงานของ Live Web Sync on Save |
| `JDeveloper: Rebuild & Redeploy Exploded App` | `jdeveloper.rebuildExplodedApp` | ล้างและสร้าง Exploded `-nostage` deployment ใหม่ทั้งหมด |
| `JDeveloper: Package Archive Only (.ear/.war/.jar)` | `jdeveloper.deployProfile` | แพ็กไฟล์ Archive ด้วย `ojdeploy64` โดยยังไม่ Deploy |
| `JDeveloper: Package & Deploy to WebLogic` | `jdeveloper.packageAndDeployToWebLogic` | แพ็กไฟล์ Archive เต็มรูปแบบแล้ว Deploy ขึ้น WebLogic |
| `JDeveloper: Start WebLogic Server` | `jdeveloper.startWebLogic` | สตาร์ต Active WebLogic Domain (Normal Mode) |
| `JDeveloper: Start WebLogic Server (Debug Mode)` | `jdeveloper.startWebLogicDebug` | สตาร์ต Active WebLogic Domain พร้อมเปิด JDWP Debug Port |
| `JDeveloper: Stop WebLogic Server` | `jdeveloper.stopWebLogic` | ปิด WebLogic Server แบบ Graceful Shutdown |
| `JDeveloper: Force Kill WebLogic Server` | `jdeveloper.forceKillWebLogic` | บังคับปิดโปรเซส WebLogic ที่สตาร์ตจาก VS Code |
| `JDeveloper: Set WebLogic Credentials` | `jdeveloper.setWebLogicCredentials` | ตั้งค่า Username และ Password ของ Domain ลง `SecretStorage` |
| `JDeveloper: Clear WebLogic Credentials` | `jdeveloper.clearWebLogicCredentials` | ลบรหัสผ่านที่บันทึกไว้ของ Domain ออกจาก `SecretStorage` |
| `JDeveloper: Refresh Deployed Applications` | `jdeveloper.refreshWebLogicApps` | ดึงรายชื่อแอปที่กำลัง Deploy อยู่จริงบน WebLogic |
| `JDeveloper: Undeploy Application` | `jdeveloper.undeployWebLogicApp` | ถอนแอปที่เลือกออกจาก WebLogic (รองรับแอปแบบมี Version) |
| `JDeveloper: Open Settings` | `jdeveloper.openSettings` | เปิดหน้า Settings ของ JDeveloper Tools |

---

## การแก้ปัญหาที่พบบ่อย (Troubleshooting / FAQ)

- **EJB JNDI ชนกันระหว่างโปรไฟล์ หรือ Deployment Conflict บน WebLogic:**
  หากเคย Deploy อีกโปรไฟล์หรือแอปเวอร์ชันอื่นที่มี EJB JNDI Name ซ้ำกันค้างอยู่บน WebLogic ให้เปิด **Servers** View → กด **`Refresh Deployed Applications`** → คลิกขวา **`Undeploy Application`** ตัวเดิมออกก่อน แล้วจึงสั่ง Run/Deploy โปรไฟล์ที่ต้องการ (และใช้ `Select Default Run Profile` เพื่อล็อกโปรไฟล์หลักให้ถูกต้อง)
  *หมายเหตุ: กรณีแอปเดิมเคย Deploy แบบมี Version แล้วชน `[Deployer:149082]` ระหว่างใช้ Fast Dev Mode ระบบจะช่วยถอน Version เดิมด้วย `-appversion` และ Deploy ใหม่ให้อัตโนมัติ*
- **แก้ไฟล์ `.js` หรือ `.css` แล้วกด Refresh บนเบราว์เซอร์แต่ยังเห็นของเดิม:**
  เกิดจาก Browser Cache ให้กด Hard Reload (**`Ctrl+F5`**) หรือเปิด DevTools (`F12`) → แท็บ Network → ติ๊ก **Disable cache**
- **ติด Windows File Lock (`EBUSY` / `EPERM`) ตอนรัน `Rebuild & Redeploy Exploded App`:**
  เกิดจาก WebLogic JVM ยังถือ Handle ของไฟล์ `.jar` ภายใน `.jdev-vscode/exploded/` อยู่ ให้กด **`Stop WebLogic Server`** รอจนหยุดสนิท แล้วจึงสั่ง **`Rebuild & Redeploy Exploded App`** อีกครั้ง
- **วาง Breakpoint แล้วไม่หยุด (ขึ้นวงกลมสีเทา / Unverified Breakpoint):**
  ตรวจสอบ 3 ข้อ:
  1. WebLogic ถูกสตาร์ตด้วย **`Start WebLogic Server (Debug Mode)`** หรือ **`Debug on WebLogic`** แล้ว (เช็กจาก Status ใน **Servers** View ว่าขึ้น `[Debug :8453]`)
  2. เคยรัน **`Sync Java Project`** แล้ว เพื่อให้ `redhat.java` รู้จัก Source Roots ของโปรเจกต์
  3. คลาสบน WebLogic ตรงกับ Source ปัจจุบัน (หากเพิ่งแก้ `.java` ให้กด **`Debug on WebLogic`** หรือ **`Make Application`** ใหม่)
- **ต้องการเปลี่ยนหรือล้าง WebLogic Credentials:**
  ใช้คำสั่ง **`JDeveloper: Set WebLogic Credentials`** เพื่อแก้ Username/Password ใหม่ หรือ **`JDeveloper: Clear WebLogic Credentials`** เพื่อลบรหัสผ่านของ Domain นั้นออกจาก VS Code `SecretStorage` (หาก WebLogic ตอบปฏิเสธการยืนยันตัวตนจริง ระบบจะล้างรหัสที่แคชไว้ให้อัตโนมัติเพื่อลดความเสี่ยง Account Lockout)
- **โฟลเดอร์ `.jdev-vscode/` จะติดเข้าไปใน Git Repository หรือไม่?**
  **ไม่ติดครับ** Extension จะเพิ่ม `.jdev-vscode/` (รวมถึงไฟล์ชั่วคราวของ Java Adapter เช่น `.project`, `.classpath`, `.settings/`) ลงใน `.git/info/exclude` ให้อัตโนมัติ โดยไม่แตะต้อง `.gitignore` หรือไฟล์โปรเจกต์ของทีม

---

## สำหรับผู้พัฒนาต่อยอด (Development)

```powershell
npm run compile          # ตรวจสอบ TypeScript, ESLint และ bundle ด้วย esbuild
npm run test:unit        # รัน unit tests
npx @vscode/vsce package # สร้างไฟล์ .vsix สำหรับติดตั้งหรือแจกจ่าย
```
