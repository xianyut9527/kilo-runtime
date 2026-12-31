// W3.3 动态权限守护（静态 permission 之外的兜底）
// 契约（7.6.2 实测）：tool.execute.before 内 throw 会否决并中止该工具调用。
// 定位：即使静态规则漏配或配置被改坏，这几类不可逆命令仍然拦得住。
// 一键禁用：KILO_PERMISSION_GUARD_DISABLE=1（精确值 1）临时停用本插件全部钩子；宿主删除变量并重启后恢复；禁用态每工厂实例 stderr 告警一次。
import fs from "node:fs";
import path from "node:path";

// 危险命令词（否定前瞻用）：wrapper 的参数值若恰是这些词，不得被当作参数值吞掉，
// 否则 `env -i format` / `sudo -n format` / `env -i shutdown` 会漏拦（r3 反向必修）。
const DANGER_WORDS = String.raw`format|mkfs|diskpart|Invoke-Expression|iex|Format-Volume|shutdown|Stop-Computer|Restart-Computer|Clear-Disk|Initialize-Disk`;
// 可重复 wrapper 链（r5 补 Start-Process 载体）：无副作用启动器 + shell 解释器
// （cmd/sh/pwsh 等的 `-c`/`/c`/`-Command` payload 落回命令位受检）+ 控制流关键字
// （then/do/else/elif，`if x; then format`）。Start-Process 的目标可执行名同样落回命令位。
const WRAPPERS = String.raw`sudo|command|exec|nohup|env|nice|doas|timeout|xargs|stdbuf|runas|setsid|time|eval|cmd|sh|bash|dash|zsh|ksh|csh|pwsh|powershell|then|do|else|elif|Start-Process`;
// 命令位锚点：行首或 shell 分隔符（;/&/|/反引号/换行/括号/花括号）之后才算「一条命令的起头」，
// 再可选跳过 wrapper 链 / 旗标 / K=V 赋值 / 纯数字位置参数（`timeout 5`）。
// 2026-09-29 r5 ReDoS 修复：旗标「值」与赋值/数字/wrapper 三类 token 存在双重分解
// （`env -i A=1 ×150` 实测 >120s 指数回溯），值位加互斥排除——不得是危险词（r3 语义）、
// 不得是 wrapper 名、不得是纯数字、不得含 `=`——使每段输入只有唯一分解，回溯线性化。
// 引号开头的值依旧不吞（`-c "payload"` 落回命令位）。
// 2026-12-31 ReDoS 修复（F5 双源证实）：旗标/赋值 token 不得吞入 ;&|(){} 等命令位分隔符与引号，
// 否则 `;`×60000、内联 JSON `{a:1,`×20000 在每个锚点后吞到串尾再逐字回溯，呈二次方复杂度冻结宿主事件循环。
const CMD_START = String.raw`(?:^|[;&|\x60\r\n(){}])\s*(?:(?:(?:` + WRAPPERS + String.raw`)\s+)|(?:[-/][^\s;&|()<>\x60{}"']+(?:\s+(?!` + DANGER_WORDS + String.raw`\b)(?!(?:` + WRAPPERS + String.raw`)\b)(?!\d+\b)[^"'\-=\s][^"'\=\s]*)?\s+)|(?:\w+=[^\s;&|()<>\x60{}]*\s+)|(?:\d+\s+))*`;
// git 全局旗标链（r5 补）：`git -C repo push --force` / `git --git-dir=x reset --hard` 这类
// 在 git 与子命令之间穿插全局旗标的形态，原 `\bgit\s+子命令` 锚不住。迭代用 (?=(X))\1
// 原子化模拟（防 `-C a ×100` 指数回溯）；值不得是受控子命令（防 `--git-dir=x push` 中
// push 被当值吞掉）；`--git-dir=x` 的 = 值并入旗标 token；带值旗标支持引号值。
const GIT_FLAGS = String.raw`(?:(?=(-{1,2}[A-Za-z][\w-]*(?:=[^\s"']*)?(?:(?:\s+"[^"]*"|\s+'[^']*'|\s+(?!push\b|reset\b|clean\b|restore\b|checkout\b)[^"'\-\s]\S*))?\s+))\1)*`;
// 锚定命令位的动机（2026-09-29 查漏补缺）：原规则用 \bxxx\b 裸词匹配，把只读检索/帮助
// 命令一并拦下——实测 `grep -n diskpart README.md`、`Get-Help diskpart`、`rg "iex " .`、
// `npm run format c:` 全被误伤（过度拦截同样破坏可用性，参照 2026-09-27 .env.example 专项）。
// 锚定后：`; iex $x`/`| iex`/`&& format C:`/`sudo -u root format` 仍拦，参数/检索词形态放行。
// 已知局限（未阻塞，根治需 正则 → shell token 化重构）：① 引号字面量内的分隔符
// （`rg "a|b"` 的 `|` 使后段落入命令位）；② 反引号命令替换、变量间接与编码 payload
// （`iex $x` 拦的是 iex 本身，`$x`/base64 内容不可见）；③ 复合短语规则（rd /s /q、
// vssadmin delete shadows 等）保持裸词匹配，rm 递归强删用 token 级旗标解析且同样不限命令位——
// 锚定命令位会打开 `find -exec rm`/`docker exec rm` 真实逃逸面，两害相权保留非锚定覆盖。
// 本层定位为防误伤兜底而非对抗性沙箱，对抗性绕过由静态规则与人工确认兜底。
// 可选「盘符 / 路径」前缀（`C:\Windows\System32\format.com`、`./format C:`、`C:format`）
// PATH_PREFIX 同样禁止跨越命令位分隔符/引号，保证路径前缀匹配段长有界、整体线性。
const PATH_PREFIX = String.raw`(?:[A-Za-z]:)?(?:[^\s;&|()<>\x60{}"']*[\\/])?`;
// 命令名之后必须是空白/重定向/管道/斜杠/分隔符/右括号/行尾
// （`format>nul`、`format|more`、`format;rm`、`iex(...)` 等无空白直连同构形态），
// 用于把 format 与只读 Format-Table（后接 `-`）区分开。
const CMD_END = "(?=[\\s|<>&/;()`]|$)";
// 统一构造：命令位锚定 + 可选引号 + 可选路径前缀 + 命令名（+ 可选结束前瞻）。
// 引号前缀让 `sh -c "format C:"` 这类引号包裹的 payload（未被 flag 值吞掉的）落回命令位受检。
const winCmd = (name, end = "") => new RegExp(CMD_START + String.raw`["']?` + PATH_PREFIX + name + end, "i");

const DENY_BASH = [
  // git 家族（r5 补旗标链）：`git -C repo push --force`/`git --git-dir=x reset --hard` 这类
  // 全局旗标穿插形态，原 `\bgit\s+子命令` 锚不住；`\s\+\S` 拦 +refspec 强推（`git push origin +master`）。
  { re: new RegExp(String.raw`\bgit\s+` + GIT_FLAGS + String.raw`push\b[^\n]*(\s--force\b|\s-f(\s|$)|\s--force-with-lease\b|\s\+\S)`, "i"), why: "git push 强推" },
  // git clean / git reset --hard 常时不可逆检查已移至 gitWorktreeConstantBlockReason（token 级判定：
  // 精确区分 `-n` 真预演与 `-e -n` 吞值、`-i` 交互确认与 `clean.requireForce=false` 裸删，以及位置参数混排 `git reset HEAD --hard`；
  // 避免正则锚点漏掉 `reset HEAD --hard` 或误拦 `git clean -n -d` 预演与 commit 消息引文）。
  { re: new RegExp(String.raw`\bgit\s+` + GIT_FLAGS + String.raw`checkout\s+--\s+\.`, "i"), why: "丢弃全部工作区改动" },
  { re: new RegExp(String.raw`\bgit\s+` + GIT_FLAGS + String.raw`restore\s+\.(?:\s|$)`, "i"), why: "丢弃全部工作区改动" },
  // rm 递归强删已移至 rmRecursiveForceInTokens（token 级 r/f 旗标簇与多旗标解析，消除 -rfv/-v -rf 漏拦，保留 find/docker exec 覆盖）
  // rd/rmdir /s /q：cmd.exe 递归强删（支持 `rd /s /q`、`rd/s/q`、`rd /s/q`；前后瞻限定 /s、/q 边界避免误伤路径中的 s/q 段）
  { re: /\b(?:rd|rmdir)(?=\s|\/)[^\n]*\/s(?=[\/\s]|$)[^\n]*\/q(?=[\/\s]|$)|\b(?:rd|rmdir)(?=\s|\/)[^\n]*\/q(?=[\/\s]|$)[^\n]*\/s(?=[\/\s]|$)/i, why: "rd /s /q 递归强删" },
  // del/erase /s /q：cmd.exe 递归静默删除（2026-12-27 第 7 轮探针实证：`del /s /q <dir>\*.*` 把该目录
  // 下所有子目录文件静默删空，exit 0；无 /s 只删当前目录、无 /q 会交互确认，故与 rd /s /q 同口径只拦 /s+/q 组合）。
  { re: /\b(?:del|erase)(?=\s|\/)[^\n]*\/s(?=[\/\s]|$)[^\n]*\/q(?=[\/\s]|$)|\b(?:del|erase)(?=\s|\/)[^\n]*\/q(?=[\/\s]|$)[^\n]*\/s(?=[\/\s]|$)/i, why: "del /s /q 递归静默删除" },
  // PowerShell Remove-Item 递归强删（含别名与参数唯一前缀）已移至 psRemoveItemRecurseForceInTokens
  // 包发布检查（npm/pnpm/yarn/bun publish，--dry-run 预演除外）已移至 packagePublishBlockReason（token 级判定）：
  // 原 `\bnpm\s+publish` 锚点既漏掉前置全局旗标（`npm --dry-run=false publish`、`npm --tag next publish`，
  // 静态 `npm publish*` 同样锚不到），又难在正则里精确表达 npm 空格分离布尔值（`--dry-run false`）与覆盖顺序。
  // 删除卷影副本/系统备份：勒索软件标志性破坏命令（r5 补，短语裸词）
  { re: /\bvssadmin\s+delete\s+shadows\b/i, why: "删除卷影副本" },
  { re: /\bwbadmin\s+delete\b/i, why: "wbadmin 删除备份" },
  // 关机/重启：命令位锚定（r4——裸词会把 `npm run shutdown`/`grep -n shutdown README.md`
  // /`Get-Help shutdown`/`cat shutdown.log` 全拦，与本轮已修的 diskpart/format 同类误伤，实测）。
  // shutdown 另在 DANGER_WORDS 中（防 wrapper 参数值吞掉它）。
  { re: winCmd(String.raw`(?:shutdown|Stop-Computer|Restart-Computer)(?:\.(?:exe|com|cmd|bat))?`, CMD_END), why: "关机/重启" },
  // 只读 Format-* cmdlet（Format-Table/Format-List/Format-Hex/Format-Wide…）必须放行：
  // 它们与 format 同前缀，裸词/短锚会误伤（`Get-ChildItem | Format-Table` 实测）。故只拦
  // 「写盘」命令名本身：Format-Volume/mkfs 命令位锚定。
  // 2026-09-29 查漏补缺：原规则把 `Get-Help Format-Volume` / `grep mkfs README` 等
  // 帮助查询与检索一并拦下（同类误伤），与 format 规则口径统一。
  { re: winCmd(String.raw`Format-Volume`, CMD_END), why: "格式化磁盘" },
  // mke2fs 是 ext2/3/4 格式化后端（r5 补）；Clear-Disk 清空磁盘、Initialize-Disk 抹分区表
  // （r5 补；均命令位锚定，且在 DANGER_WORDS 中防 shell 载体旗标值吞噬）
  { re: winCmd(String.raw`mk(?:fs|e2fs)(?:\.\w+)?`, CMD_END), why: "格式化磁盘" },
  { re: winCmd(String.raw`Clear-Disk`, CMD_END), why: "Clear-Disk 清空磁盘" },
  { re: winCmd(String.raw`Initialize-Disk`, CMD_END), why: "Initialize-Disk 抹除分区表" },
  // Windows 破坏性命令（2026-09-29 补）：命令位锚定，避免 `npm run format c:`、
  // `grep -n diskpart README.md` 这类把危险词当参数/检索词的命令被误伤（实测）。
  // format 不锁盘符（原 `[a-z]:` 限制漏掉裸 `format`、`echo c:|format`、`format \\.\PhysicalDrive0`
  // 等形态——r1 反向高严重度项）；结束前瞻而非 \b（\b 会命中 Format-Table 前缀）。
  // 扩展名只认可执行后缀（com/exe/cmd/bat），不用 `\.\w+`——否则 `env -i node format.js`
  // 这类 wrapper 把解释器吞进参数值后，脚本名落到命令位会被误伤（2026-09-29 r3 实测）。
  { re: winCmd(String.raw`format(?:\.(?:com|exe|cmd|bat))?`, CMD_END), why: "format 磁盘格式化" },
  { re: winCmd(String.raw`diskpart(?:\.(?:exe|com|cmd|bat))?`, CMD_END), why: "diskpart 磁盘分区" },
  // 动态执行任意字符串（2026-09-29 dual-review 建议项）：Invoke-Expression 的别名/缩写形态。
  // 静态 deny 的前缀式模式（"iex *"）拦不住 `iex(...)`、大小写变形，命令位锚定后
  // `; iex`/`| iex`/`& iex` 链式调用仍拦，而 `rg "iex " .`/`Get-Help iex`/`node iex.mjs` 等放行。
  { re: winCmd(String.raw`(?:Invoke-Expression|iex)(?:\.(?:exe|com|cmd|bat))?`, CMD_END), why: "Invoke-Expression/iex 动态执行任意代码" },
  { re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, why: "fork bomb" },
  { re: /\bchmod\s+-R\s+777\s+\/(?:\s|$)|\bchmod\s+777\s+\/(?:\s|$)/i, why: "chmod 777 /" },
];

const SECRET_PATH = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.config[\\/]gcloud([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.docker[\\/]config\.json$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.pypirc$/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])\.git-credentials$/i, // git credential store 明文令牌（r5 补）
  /(^|[\\/])auth\.json$/i,
  /(^|[\\/])application_default_credentials\.json$/i,
  /(^|[\\/])id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /(^|[\\/])\.env(\.[\w.-]+)?$/i, // .env / .env.local / .env.production
];

// 模板型 .env 变体不算机密：.env.example/.sample/.template/.tmpl/.dist 按惯例只含占位符，
// 是仓库里正常且需要编辑的文件。2026-09-27 实测：原规则把 `.env.example` 一并拦下，
// 连 grep/read 都被动态守护拒绝（本会话亲历）——过度拦截同样破坏可用性。
// 只精确豁免这五个后缀（不做宽泛后缀放行），避免把 .env.production.local 这类真实机密放进来。
const ENV_TEMPLATE = /(^|[\\/])\.env\.(example|sample|template|tmpl|dist)$/i;

// 受保护文件：静态 permission.edit 的 deny 只拦 edit 工具，模型改走 bash 就绕过了
// （实测：--auto 下 `permission.edit: {"*":"deny"}` 仍被 sed -i / node 脚本改写成功）。
// 因此在 hook 层按「路径 × 写操作」双重判定，两条通道一起堵。
const PROTECTED_PATH = [
  /(^|[\\/])package-lock\.json$/i,
  /(^|[\\/])npm-shrinkwrap\.json$/i,
  /(^|[\\/])pnpm-lock\.ya?ml$/i,
  /(^|[\\/])yarn\.lock$/i,
  /(^|[\\/])bun\.lockb?$/i,
  /(^|[\\/])Cargo\.lock$/i,
  /(^|[\\/])composer\.lock$/i,
  /(^|[\\/])poetry\.lock$/i,
  /(^|[\\/])Gemfile\.lock$/i,
  /(^|[\\/])Pipfile\.lock$/i,
  /(^|[\\/])uv\.lock$/i,
  /\.lock$/i, // 兜底：任意 .lock 后缀
  /(^|[\\/])\.kilo[\\/]agent-manager\.json$/i,
];

// 包管理器显式只写锁文件的维护形态（npm shrinkwrap 实测把 package-lock.json 转写为 npm-shrinkwrap.json；
// cargo generate-lockfile / poetry lock / uv lock 等只生成或更新对应锁文件，锁文件名不在命令行字面出现）。
// 2026-12-31 F4 修复：原裸正则扫全串会把 `git commit -m "chore: uv lock"`、`rg "poetry lock" x` 等引号内散文
// 误判为锁文件改写；改为统一走 forEachShellTokens 命令位（跳过 wrapper 链后的真实包管理器 head）+ 子命令位判定。
// isWriteCommand 与 pathsInCommand 候选注入共用本函数，避免写入判定与路径候选漂移。
const LOCK_MGR_BIN_RE = /^(npm|pnpm|yarn|bun|cargo|poetry|pipenv|uv|bundle|composer)(?:\.(?:cmd|exe|bat|ps1))?$/i;
const LOCK_EXTRA_VALUE_FLAGS = new Set(["--manifest-path", "--project", "--directory", "--config-file", "--script", "--config", "--working-dir", "--cwd"]);
// --package-lock-only / --lockfile-only / --mode update-lockfile 仅在包管理器安装/更新类子命令（或裸调用）下是管理器自身旗标；
// `npm run build -- --package-lock-only`（-- 后为脚本参数）或 `yarn run build --mode ...`（run 脚本参数）不属锁文件改写。
const LOCK_INSTALL_SUBS = new Set(["", "install", "i", "ci", "add", "remove", "rm", "uninstall", "update", "up", "dedupe", "rebuild", "link", "ln", "import", "prune"]);
function pkgLockWriteTargets(cmd) {
  const found = new Set();
  forEachShellTokens(String(cmd ?? ""), (tokens) => {
    const { cmdIndex } = findGitCommandIndex(tokens);
    const baseRaw = String(tokens[cmdIndex] ?? "").replace(/^.*[\\/]/, "");
    const m = LOCK_MGR_BIN_RE.exec(baseRaw);
    if (!m) return null;
    const mgr = m[1].toLowerCase();
    const rest = tokens.slice(cmdIndex + 1).map((t) => String(t ?? ""));
    const lows = rest.map((t) => t.toLowerCase());
    const dashPos = rest.indexOf("--");
    const flagRest = dashPos >= 0 ? rest.slice(0, dashPos) : rest;
    const flagLows = dashPos >= 0 ? lows.slice(0, dashPos) : lows;
    const hasFlag = (name) => flagLows.some((t) => t === name || t.startsWith(name + "="));
    const positionals = [];
    let afterDash = false;
    for (let i = 0; i < rest.length; i++) {
      const raw = rest[i];
      const low = lows[i];
      if (!afterDash && raw === "--") { afterDash = true; continue; }
      if (!afterDash && raw.startsWith("-") && raw.length > 1) {
        if (!low.includes("=") && (PKG_VALUE_FLAGS.has(low) || LOCK_EXTRA_VALUE_FLAGS.has(low) || ((mgr === "yarn" || mgr === "pnpm") && low === "--mode") || (mgr === "cargo" && (raw === "-Z" || low === "--color")) || (mgr === "composer" && raw === "-d") || (mgr !== "npm" && (raw === "-C" || raw === "-F")))) i++;
        continue;
      }
      if (!afterDash && mgr === "cargo" && raw.startsWith("+") && positionals.length === 0) continue; // cargo +toolchain
      positionals.push(low);
    }
    const sub = positionals[0] || "";
    const add = (...names) => names.forEach((n) => found.add(n));
    if (mgr === "npm") {
      if (LOCK_INSTALL_SUBS.has(sub) && hasFlag("--package-lock-only")) add("package-lock.json", "npm-shrinkwrap.json");
      if (sub === "shrinkwrap" || sub === "shrink") add("npm-shrinkwrap.json", "package-lock.json");
    } else if (mgr === "pnpm" || mgr === "yarn") {
      if (mgr === "pnpm" && LOCK_INSTALL_SUBS.has(sub) && hasFlag("--lockfile-only")) add("pnpm-lock.yaml");
      if ((sub === "" || sub === "install" || sub === "i") && ((flagLows.includes("--mode") && flagLows.includes("update-lockfile")) || flagLows.some((t) => t === "--mode=update-lockfile"))) add("yarn.lock", "pnpm-lock.yaml");
    } else if (mgr === "bun") {
      if (LOCK_INSTALL_SUBS.has(sub) && hasFlag("--lockfile-only")) add("bun.lock", "bun.lockb");
    } else if (mgr === "cargo" && (sub === "generate-lockfile" || sub === "update")) {
      // cargo update 官方 `--dry-run`（Dry run, don't actually update Cargo.lock）仅预演不改锁；`--dry-run=x` 否定形态不豁免。
      const cargoDryRun = sub === "update" && flagRest.some((t) => t === "--dry-run") && !flagLows.some((t) => t.startsWith("--dry-run="));
      if (!cargoDryRun) add("Cargo.lock");
    } else if (mgr === "poetry" && sub === "lock") {
      add("poetry.lock");
    } else if (mgr === "pipenv" && sub === "lock") {
      add("Pipfile.lock");
    } else if (mgr === "uv" && sub === "lock") {
      // 只读变体经本机 uv lock --help 与 mtime 实测不改写锁文件（--check/--check-exists/--dry-run，exit 0 且 mtime 不变）；
      // poetry/bundle 本机未装不作未验证豁免。防 `--check=x` 或旗标值位置凑词，仅收精确布尔 token 且无 `=值` 否定形态。
      const uvReadOnly = flagRest.some((t) => t === "--check" || t === "--check-exists" || t === "--dry-run")
        && !flagLows.some((t) => t.startsWith("--check=") || t.startsWith("--dry-run="));
      if (!uvReadOnly) add("uv.lock");
    } else if (mgr === "bundle" && sub === "lock") {
      add("Gemfile.lock");
    } else if (mgr === "composer" && sub === "update" && lows.includes("--lock")) {
      add("composer.lock");
    }
    return null;
  });
  return [...found];
}

// bash 写操作的判定（含 shell 重定向与常见写入器）
const WRITE_CMD = [
  /\bsed\b[^\n]*(?:\s-[A-Za-z]*i(?=[\s.'"\w]|$)|\s--in-place\b)/i,
  // perl/ruby 原地改写看小写布尔旗标簇内的 -i：命令名在 Windows 大小写不敏感（PERL/Ruby 同样执行，用字符类单独忽略命令名大小写），
  // 旗标簇保持小写敏感（大写 -I 是库搜索路径且吞余参如 -Ilib，不能加整式 /i；簇内只放布尔字母 w/s/p 防 -Ilib 内 i 被误配）。
  /\b(?:[pP][eE][rR][lL]|[rR][uU][bB][yY])(?:\.exe)?\b[^\n]*\s-[wsp]*i[wsp]*(?:\.[^\s'"]*)?(?=\s|$|'|")/,
  // gawk 带内置 inplace 扩展支持 `gawk -i inplace`；mawk 无 -i 原地选项故不收。
  /\bg?awk(?:\.exe)?\b[^\n]*\s-i\s*inplace\b/i,
  /(?<!\.)\b(tee|truncate|dd)\b/i,
  /\b(node|deno|bun|python3?|pwsh|powershell)\b[^\n]*(writeFileSyn?c?|writeFile|appendFile|write_text|write_bytes|createWriteStream|copyFile(?:Sync)?|cpSync|(?<![\w.])unlink(?:Sync)?\s*\(|(?:fs(?:\.promises)?|fsPromises?|fsp|require\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\))\s*(?:\.\s*promises)?\s*\.\s*unlink(?:Sync)?\s*\(|\.rm\s*\(|rmSync\s*\(|rmdir(?:Sync)?\s*\(|(?:(?<![.\w$])f?truncate(?:Sync)?\s*\(|(?:require\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)\s*(?:\.\s*promises)?|(?:node:)?fs(?:\.promises)?|fsPromises?|fsp|promises|f)\s*\.\s*(?:truncate|ftruncate)(?:Sync)?\s*\()|rename(?:Sync)?\s*\(|(?<![A-Za-z])remove\s*\(|os\.(?:unlink|rename|replace|rmdir|remove|truncate)\s*\(|shutil\.(?:rmtree|copy\w*|move)\s*\(|open(?:Sync)?\s*\([^)\n]*,\s*(?:\w+\s*=\s*)?['"](?:[wax]|r\+)|os\.open\s*\([^)\n]*O_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)|Set-Content|Out-File|Add-Content|>)/i,
  // Python pathlib.Path 直接内联调用改写；变量/导入别名与赋值链统一由 pythonPathAliasWrite 按语句级绑定精确判定
  // （避免旧 [^\n]*? 跨语句跳过 p='ab' 重赋值或 Path(...).read_text() 造成字符串 replace 误判）。
  /\bpython3?\b[^\n]*\bPath\s*\([^)\n]*\)\s*\.\s*(?:replace|rename|unlink|rmdir|touch)\s*\(/i,
  // Python pathlib.Path.open 写模式（'w'/'a'/'x'/'r+'；只读 'r' 放行）。
  /\bpython3?\b[^\n]*\bPath\s*\([^)\n]*\)\s*\.\s*open\s*\(\s*(?:mode\s*=\s*)?['"](?:[wax]|r\+)/i,
  // Ruby File/IO/FileUtils 写入（限定 ruby 命令行，避免普通文本中的 File./IO.write 误判）。
  /\bruby(?:\.exe)?\b[^\n]*(?:File\.(?:write|binwrite|delete|unlink|truncate|rename)|IO\.write|FileUtils\.(?:rm\w*|cp\w*|mv|move|install|remove\w*|ln_s?|touch|mkdir\w*)|File\.open\s*\([^)\n]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wa+]|File\.new\s*\([^)\n]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wa+])/i,
  /\b(rm|mv|cp|copy|move|ren|touch|del|erase|chmod|attrib|icacls|remove-item|move-item|copy-item|rename-item|new-item|set-content|out-file|add-content|clear-content|sc|ri|xcopy|robocopy|rsync|scp)\b/i,
  // PowerShell 写别名（ni/ac/clc/cpi/mi/rni）在下方按命令位 token 判定，散文中的 ni/ac 等单词不触发。
  />>?(?!\s*&)\s*\S/,
  /\b(?:WriteAll(?:Text|Lines|Bytes)|AppendAll(?:Text|Lines|Bytes))\s*\(|::\s*(?:Delete|Move|Copy|Replace|OpenWrite)\s*\(|\bExport-(?:Clixml|Csv)\b|\bfind\b[^\n]*\s-delete\b/i,
  // 解包提取同样可覆盖受保护锁文件：tar/bsdtar/gtar -xf / --extract 与 BSD 无横线 tar xf 形态。
  /\b(?:bsdtar|gtar|tar)\b[^\n]*(?:\s-[A-Za-z]*x|\s--extract\b)|\b(?:bsdtar|gtar|tar)\s+[A-Za-z]*x[A-Za-z]*(?=\s|$|["'])/i,
  // unzip -o 免确认覆盖、7z -y/-ao* 自动确认覆盖、jar xf/-xf 直接解包覆盖（均需成员名显式落在命令行，与 tar 同口径）。
  /\bunzip(?:\.exe)?\b[^\n]*\s-[A-Za-z]*o/i,
  /\b7z(?:a)?(?:\.exe)?\b[^\n]*\s-(?:y|ao[a-z]*)\b/i,
  /\bjar(?:\.exe)?\b\s+-?[A-Za-z]*x[A-Za-z]*(?=\s|$)/i,
  // 包管理器只写锁文件参数/子命令（npm --package-lock-only、pnpm --lockfile-only、yarn --mode update-lockfile、npm shrinkwrap 等）
  // 已移至上方 pkgLockWriteTargets（命令位 token 判定，消除引号内散文误伤；常规 npm/pnpm install 不触发）。
  // 下载器/HTTP 客户端落盘通道（-OutFile 与 curl/wget 旗标/默认落盘），同样可覆盖受保护锁文件。
  // 短参 o/O 不要求后接空白：curl -opkg / wget -Opkg 这类紧贴值写法同样会落盘；--remote-name/--remote-header-name 默认按远端名落盘。
  // curl 输出落盘检查已移至下方 curlOutputWrite（按行线性扫描，消除 `"curl ".repeat(n)` 每个 curl 扫到行尾的 O(n²) 回溯）。
  // wget 默认按 URL basename 落盘（无参数也写 cwd）；不做 --spider 全行豁免以免遮蔽后续裸 wget。
  /\bwget(?:\.exe)?\b/i,
  // PS 参数最短无歧义前缀经 Get-Command 元数据实证：OutFile 为 OutF（OutVariable/OutBuffer 不以 OutF 开头），Destination 为 Dest。
  /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]*\s-OutF\w*\b/i,
  /\bStart-BitsTransfer\b[^\n]*\s-Dest\w*\b/i,
  /\bbitsadmin(?:\.exe)?\b[^\n]*\/transfer\b/i,
  /\bcertutil(?:\.exe)?\b[^\n]*[-/]urlcache\b/i,
];

// 经 pwsh 7 / Windows PowerShell 5.1 Get-Alias 与实测确认的写文件别名（全名均已在上方 WRITE_CMD）：
// ac=Add-Content（追加）、clc=Clear-Content（清空）、cpi=Copy-Item、mi=Move-Item、rni=Rename-Item、ni=New-Item。
// 不含 si（Set-Item 在 FileSystem 提供程序实测报「提供程序不支持此操作」不改文件内容）；sc（WinPS 5.1 Set-Content）已在上方词表。
// 仅在命令位判定（scanShell 切分 ; & | { } ( ) 换行并递归 shell -c/$() 内嵌脚本），避免 `echo ni package-lock.json` 散文误伤。
// 2026-12-31 经本机 pwsh 7 `Get-Alias` 补验：cp=Copy-Item、mv=Move-Item、rm/ri=Remove-Item、ren=Rename-Item、ni=New-Item、ac=Add-Content；
// sc 在 pwsh 7 无别名、Windows PowerShell 5.1 为 Set-Content（已在上方 WRITE_CMD 词表，此处命令位同步识别）。
// 2026-12-31 经 pwsh 7 与 Windows PowerShell 5.1 双端 `Get-Alias` 实证：del/erase/rd/rmdir→Remove-Item、copy→Copy-Item、move→Move-Item。
const PS_WRITE_ALIAS_HEADS = new Set(["ni", "ac", "clc", "cpi", "mi", "rni", "cp", "mv", "rm", "ri", "ren", "sc", "del", "erase", "rd", "rmdir", "copy", "move"]);
// PowerShell 变量赋值前缀 `$x = ni ...` / `$x=ni ...` 的右值是命令调用：剥离赋值前缀后再取命令位。
function stripPsAssignmentTokens(tokens) {
  let toks = tokens;
  let stripped = false;
  for (let guard = 0; guard < 8 && toks.length > 0; guard++) {
    const t0 = String(toks[0] ?? "");
    if (/^\$[A-Za-z_][\w:]*$/.test(t0) && String(toks[1] ?? "") === "=" && toks.length > 2) {
      toks = toks.slice(2);
      stripped = true;
      continue;
    }
    const fused = /^\$[A-Za-z_][\w:]*=(.+)$/.exec(t0);
    if (fused) {
      toks = [fused[1], ...toks.slice(1)];
      stripped = true;
      continue;
    }
    break;
  }
  return stripped ? toks : tokens;
}
function hasPsWriteAliasCommand(script) {
  return Boolean(forEachShellTokens(script, (tokens) => {
    // 跳过 sudo/env/xargs 等 wrapper 链后再取真实命令位（与 pkgLockWriteTargets/hasArchiveExtractCommand 同口径）。
    const psTokens = stripPsAssignmentTokens(tokens);
    const { cmdIndex } = findGitCommandIndex(psTokens);
    const head = String(psTokens[cmdIndex] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    return PS_WRITE_ALIAS_HEADS.has(head) ? "write" : null;
  }));
}

// 归档解包命令位判定（2026-12-31 补漏）：unzip / 7z 仅带成员名即可解包覆盖受保护锁文件（无需 -o/-y），
// 旧 WRITE_CMD 只认 -o/-y 会漏放 `unzip b.zip package-lock.json`、`7z x b.zip package-lock.json`；
// 同时按模式旗标/子命令区分只读列表校验（unzip -l/-t/-p/-c/-v/-Z、7z l/t/h/i），避免 `unzip -l`/`7z l` 误拦。
function hasArchiveExtractCommand(script) {
  return Boolean(forEachShellTokens(script, (tokens) => {
    const { cmdIndex } = findGitCommandIndex(tokens);
    const head = String(tokens[cmdIndex] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    const rest = tokens.slice(cmdIndex + 1).map((t) => String(t ?? ""));
    if (/^unzip(?:\.exe)?$/.test(head)) {
      let hasReadOnly = false;
      let hasWrite = false;
      for (const t of rest) {
        if (!t || t === "--") continue;
        if (t.startsWith("--")) {
          const low = t.toLowerCase();
          if (low === "--list" || low === "--test" || low === "--version") hasReadOnly = true;
          else if (low === "--help") return null;
          else hasWrite = true;
          continue;
        }
        if (!t.startsWith("-") || t === "-") continue;
        // unzip 短旗标大小写敏感：-l/-t/-p/-c/-v/-Z 只读（-L 是转小写文件名，仍属解包写）；
        // -d/-x/-P 取值后簇内余字符是附着值（如 -d/tmp、-x*.log），不得误当成模式字母。
        for (const ch of t.slice(1)) {
          if (ch === "d" || ch === "x" || ch === "P") { hasWrite = true; break; }
          if ("ltpcvZ".includes(ch)) hasReadOnly = true;
          else hasWrite = true;
        }
      }
      if (hasReadOnly && !hasWrite) return null;
      return rest.some((t) => t && !t.startsWith("-")) ? "unzip" : null;
    }
    if (/^7z(?:a)?(?:\.exe)?$/.test(head)) {
      const sub = rest.find((t) => t && !t.startsWith("-"));
      // 只认 x/e 提取（成员名落盘覆盖）；l/t/h/i 列表测试与 a/u/d/rn 归档维护不按锁文件写入处理。
      return sub && /^(?:x|e)$/i.test(sub) ? "7z" : null;
    }
    return null;
  }));
}

// curl 输出落盘判定（等价原 `/\bcurl(?:\.exe)?\b[^\n]*(?:\s-[A-Za-z]*o|\s--output(?!-)|\s--remote(?:-header)?-name\b)/i`，纯线性 O(n)）：
// 取每行首个 curl（后缀最长，若其后无输出旗标则本行任何 curl 后亦无；`[^\n]*` 后接 `\s` 单字符可恰跨单个换行符，故保留行尾 \n）。
const CURL_HEAD_RE = /\bcurl(?:\.exe)?\b/i;
const CURL_OUT_FLAG_RE = /\s(?:-[A-Za-z]*o|--output(?!-)|--remote(?:-header)?-name\b)/i;
function curlOutputWrite(text) {
  const lines = String(text ?? "").split(/(?<=\n)/);
  for (const line of lines) {
    const cm = CURL_HEAD_RE.exec(line);
    if (cm && CURL_OUT_FLAG_RE.test(line.slice(cm.index + cm[0].length))) return true;
  }
  return false;
}

// Python -c 非对抗写法补充：Path 导入别名（from pathlib import Path as P）、变量别名传播（q=p）、
// 链式/注解/括号赋值、Path.home()/expanduser()/join 链，以及 os.open 导入别名与变量 flags 位掩码。
// 用有界线性扫描代替继续堆叠反向引用正则；语句切分尊重字符串/括号（`Path('a;b')` 不被分号拆断），
// 代码位置掩掉字符串内容防止 `print('p.unlink()', p.read_text())` 这类字面量误伤。
const PY_CTOR_WRITE_TAIL_RE = /^\.\s*(?:replace|rename|unlink|rmdir|touch|write_text|write_bytes)\s*\(/i;
const PY_CTOR_OPEN_TAIL_RE = /^\.\s*open\s*\(\s*(?:mode\s*=\s*)?['"](?:[wax]|r\+)/i;
const PY_ALIAS_IDENT_RE = /^[A-Za-z_]\w*$/;
const PY_NUM_LITERAL_RE = /^(?:\d+|0[oO][0-7]+|0[xX][0-9a-fA-F]+)$/;
// POSIX：O_WRONLY=1/O_RDWR=2（低 2 位非零）、O_CREAT=0o100、O_TRUNC=0o1000、O_APPEND=0o2000；
// Windows：O_APPEND=8、O_CREAT=0x100、O_TRUNC=0x200。O_RDONLY=0 不命中。
const OS_OPEN_WRITE_BITS = 3 | 0o100 | 0o1000 | 0o2000 | 8 | 0x100;

function pathCtorCallTail(rhs, ctorRe) {
  const m = ctorRe.exec(rhs);
  if (!m) return null;
  let depth = 0;
  let quote = "";
  for (let i = m[0].length - 1; i < rhs.length; i++) {
    const ch = rhs[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") { depth--; if (depth === 0) return rhs.slice(i + 1).trim(); }
  }
  return null;
}

function maskPythonStrings(st) {
  let out = "";
  let quote = "";
  const raw = String(st ?? "");
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\") { out += " "; if (i + 1 < raw.length) { out += " "; i++; } continue; }
      if (ch === quote) { out += ch; quote = ""; continue; }
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

function isPythonCodeMatch(codeView, index) {
  const ch = codeView[index] ?? "";
  return ch !== "" && !/\s/.test(ch) && ch !== "'" && ch !== '"';
}

function splitPythonStatements(s) {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  let depth = 0;
  const raw = String(s ?? "");
  const push = () => { if (cur.trim()) out.push(cur); cur = ""; };
  for (let i = 0; i < raw.length && out.length < 400; i++) {
    const ch = raw[i];
    if (quote) {
      cur += ch;
      if (ch === "\\") { if (i + 1 < raw.length) cur += raw[++i]; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    if ((ch === ";" || ch === "\n") && depth === 0) { push(); continue; }
    cur += ch;
  }
  push();
  return out;
}

function stripPythonOuterParens(rhs) {
  let s = String(rhs ?? "").trim();
  for (let guard = 0; guard < 8; guard++) {
    if (!s.startsWith("(")) break;
    let depth = 0;
    let quote = "";
    let closesAtEnd = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) {
        if (ch === "\\") { i++; continue; }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) { closesAtEnd = i === s.length - 1; break; }
      }
    }
    if (!closesAtEnd) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

// 解析 Path 链尾部：返回 path（纯路径构造，可绑定变量）/ write（写方法）/ unknown（非简单路径表达式，如 read_text() 结果）。
function pythonPathTailKind(tail) {
  let s = String(tail ?? "").trim();
  for (let guard = 0; guard < 32; guard++) {
    if (!s) return "path";
    if (PY_CTOR_WRITE_TAIL_RE.test(s) || PY_CTOR_OPEN_TAIL_RE.test(s)) return "write";
    const benign = /^(?:\.\s*(?:resolve|absolute|expanduser)\s*\(\s*\)|\.\s*parent\b)/.exec(s);
    if (benign) { s = s.slice(benign[0].length).trim(); continue; }
    const jp = /^\.\s*joinpath\s*\(/.exec(s);
    if (jp) {
      let depth = 0;
      let quote = "";
      let close = -1;
      for (let i = jp[0].length - 1; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
          if (ch === "\\") { i++; continue; }
          if (ch === quote) quote = "";
          continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch === "(") depth++;
        else if (ch === ")") { depth--; if (depth === 0) { close = i; break; } }
      }
      if (close < 0) return "unknown";
      s = s.slice(close + 1).trim();
      continue;
    }
    const join = /^\s*\/\s*(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[A-Za-z_]\w*)/.exec(s);
    if (join) { s = s.slice(join[0].length).trim(); continue; }
    return "unknown";
  }
  return "unknown";
}

function parsePythonAssignTargets(st) {
  let rest = String(st ?? "").trim();
  const targets: string[] = [];
  for (let guard = 0; guard < 8; guard++) {
    const m = /^([A-Za-z_]\w*)\s*(?::[^=]+?)?=\s*(?![=<>!])/.exec(rest);
    if (!m) break;
    targets.push(m[1]);
    rest = rest.slice(m[0].length).trim();
  }
  return targets.length ? { targets, rhs: rest } : null;
}

function pythonInlinePathWrite(rawSt, codeView, ctorStartRe, ctorCallRe) {
  ctorStartRe.lastIndex = 0;
  let m;
  let guard = 0;
  while ((m = ctorStartRe.exec(rawSt)) && guard++ < 128) {
    if (!isPythonCodeMatch(codeView, m.index)) continue;
    const tail = pathCtorCallTail(rawSt.slice(m.index), ctorCallRe);
    if (tail !== null && pythonPathTailKind(tail) === "write") return true;
  }
  return false;
}

function pythonRegexCodeHit(raw, codeView, re) {
  re.lastIndex = 0;
  let m;
  let guard = 0;
  while ((m = re.exec(raw)) && guard++ < 256) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    if (isPythonCodeMatch(codeView, m.index)) return true;
  }
  return false;
}

// 提取 `python -c "..."` 的脚本区（去掉外层 shell 引号），避免外层引号让分号/字符串掩码误判；
// 无 -c（heredoc/stdin）时回退整串分析。
function extractPythonCodeRegions(s) {
  const regions: string[] = [];
  const raw = String(s ?? "");
  const re = /\bpython3?\b[^\n]*?\s-c\s+/g;
  let m;
  while ((m = re.exec(raw)) && regions.length < 32) {
    const endOfPrefix = m.index + m[0].length;
    let i = endOfPrefix;
    while (i < raw.length && /\s/.test(raw[i])) i++;
    const q = raw[i];
    if (q === "'" || q === '"') {
      let j = i + 1;
      let code = "";
      while (j < raw.length) {
        const ch = raw[j];
        if (q === '"' && ch === "\\" && j + 1 < raw.length) { code += ch + raw[j + 1]; j += 2; continue; }
        if (ch === q) break;
        code += ch;
        j++;
      }
      if (code.trim()) regions.push(code);
      re.lastIndex = Math.max(j + 1, endOfPrefix);
    } else {
      let j = i;
      while (j < raw.length && raw[j] !== "\n" && raw[j] !== ";") j++;
      const code = raw.slice(i, j).trim();
      if (code) regions.push(code);
      re.lastIndex = Math.max(j, endOfPrefix);
    }
  }
  return regions;
}

function analyzePythonPathInput(input, ctors, mods) {
  const ctorAlt = [...ctors].join("|");
  const modAlt = [...mods].join("|");
  const ctorHead = `(?:(?:${modAlt})\\.)*(?:${ctorAlt})(?:\\s*\\(|\\s*\\.\\s*(?:home|cwd)\\s*\\()`;
  const ctorCallRe = new RegExp(`^${ctorHead}`);
  const ctorStartRe = new RegExp(`\\b${ctorHead}`, "g");
  const pathVars = new Set<string>();
  const varReCache = { key: "", w: null as RegExp | null, o: null as RegExp | null };
  for (const rawSt of splitPythonStatements(input)) {
    const st = rawSt.trim();
    if (!st) continue;
    const codeView = maskPythonStrings(st);
    if (pythonInlinePathWrite(st, codeView, ctorStartRe, ctorCallRe)) return true;
    const parsed = parsePythonAssignTargets(st);
    if (parsed) {
      const rhs = stripPythonOuterParens(parsed.rhs);
      for (const lhs of parsed.targets) pathVars.delete(lhs);
      const tail = pathCtorCallTail(rhs, ctorCallRe);
      const kind = tail !== null ? pythonPathTailKind(tail) : null;
      if (kind === "write") return true;
      if (kind === "path") {
        for (const lhs of parsed.targets) if (pathVars.size < 64) pathVars.add(lhs);
      } else if (kind === null && PY_ALIAS_IDENT_RE.test(rhs) && pathVars.has(rhs)) {
        for (const lhs of parsed.targets) if (pathVars.size < 64) pathVars.add(lhs);
      }
    }
    if (pathVars.size > 0) {
      const key = [...pathVars].sort().join(",");
      if (varReCache.key !== key) {
        const varAlt = [...pathVars].join("|");
        varReCache.key = key;
        varReCache.w = new RegExp(`\\b(?:${varAlt})\\s*\\.\\s*(?:replace|rename|unlink|rmdir|touch|write_text|write_bytes)\\s*\\(`, "ig");
        varReCache.o = new RegExp(`\\b(?:${varAlt})\\s*\\.\\s*open\\s*\\(\\s*(?:mode\\s*=\\s*)?['"](?:[wax]|r\\+)`, "ig");
      }
      if (pythonRegexCodeHit(st, codeView, varReCache.w!) || pythonRegexCodeHit(st, codeView, varReCache.o!)) return true;
    }
  }
  return false;
}

function pythonPathAliasWrite(s) {
  const ctors = new Set(["Path", "PosixPath", "WindowsPath"]);
  const mods = new Set(["pathlib"]);
  for (const m of s.matchAll(/\bfrom\s+pathlib\s+import\s+([^;\n"']+)/gi)) {
    for (const part of m[1].split(",")) {
      const pm = /^\s*(Path|PosixPath|WindowsPath)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
      if (pm) ctors.add(pm[2] || pm[1]);
    }
  }
  for (const m of s.matchAll(/(?:\bimport\s+|,\s*)pathlib\s+as\s+([A-Za-z_]\w*)/gi)) mods.add(m[1]);
  const regions = extractPythonCodeRegions(s);
  const inputs = regions.length ? regions : [s];
  for (const input of inputs) if (analyzePythonPathInput(input, ctors, mods)) return true;
  return false;
}

function pythonOsOpenFlagsWrite(expr) {
  const raw = stripPythonOuterParens(expr);
  if (!raw) return false;
  const parts = raw.split("|").map((p) => p.trim().replace(/^[()\s]+|[()\s]+$/g, "")).filter(Boolean);
  if (!parts.length) return false;
  let numericBits = 0;
  let sawNumeric = false;
  let sawWriteSymbol = false;
  for (const part of parts) {
    const sym = part.replace(/^[A-Za-z_]\w*\s*\.\s*/, "");
    if (/^O_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)$/.test(sym)) { sawWriteSymbol = true; continue; }
    if (/^O_[A-Z0-9_]+$/.test(sym)) continue;
    if (PY_NUM_LITERAL_RE.test(part)) {
      const n = Number(part);
      if (Number.isSafeInteger(n) && n >= 0) { numericBits |= n; sawNumeric = true; }
    }
  }
  if (sawWriteSymbol) return true;
  return sawNumeric && (numericBits & OS_OPEN_WRITE_BITS) !== 0;
}

function analyzePythonOsOpenInput(s) {
  const osAliases = new Set(["os"]);
  const bareOpens = new Set<string>();
  for (const m of s.matchAll(/\bimport\s+([^;\n"']+)/g)) {
    for (const part of m[1].split(",")) {
      const im = /^\s*os(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
      if (im) osAliases.add(im[1] || "os");
    }
  }
  for (const m of s.matchAll(/\bfrom\s+os\s+import\s+([^;\n"']+)/g)) {
    for (const part of m[1].split(",")) {
      const pm = /^\s*open(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
      if (pm) bareOpens.add(pm[1] || "open");
    }
  }
  const flagExprs = new Map<string, string>();
  for (const rawSt of splitPythonStatements(s)) {
    const st = rawSt.trim();
    const am = /^([A-Za-z_]\w*)\s*(?:\|\s*)?=\s*(?![=<>!])(.+)$/.exec(st);
    if (!am || flagExprs.size >= 64) continue;
    const name = am[1];
    const rhs = am[2].trim();
    flagExprs.set(name, /\|\s*=/.test(st) && flagExprs.has(name) ? `${flagExprs.get(name)} | ${rhs}` : rhs);
  }
  const callAlts: string[] = [];
  for (const a of osAliases) callAlts.push(`${a}\\s*\\.\\s*open`);
  for (const b of bareOpens) callAlts.push(b);
  const callRe = new RegExp(`(?<![\\w.])(?:${callAlts.join("|")})\\s*\\(([^()\\n]*)\\)`, "g");
  for (const m of s.matchAll(callRe)) {
    const args = m[1].split(",");
    if (args.length < 2) continue;
    let expr = args[1].trim();
    for (let guard = 0; guard < 4 && PY_ALIAS_IDENT_RE.test(expr) && flagExprs.has(expr); guard++) expr = flagExprs.get(expr)!;
    if (pythonOsOpenFlagsWrite(expr)) return true;
  }
  return false;
}

function pythonOsOpenWrite(s) {
  const regions = extractPythonCodeRegions(s);
  const inputs = regions.length ? regions : [s];
  for (const input of inputs) if (analyzePythonOsOpenInput(input)) return true;
  return false;
}

function pythonExtraWriteCmd(s) {
  if (!/\bpython3?\b/i.test(s)) return false;
  return pythonPathAliasWrite(s) || pythonOsOpenWrite(s);
}

// 匹配前补三种等价归一形态（不替换原串判定，只增候选）：
// 1) flat 折叠连续空白为单空格：让 `python3 - <<'EOF'\n…os.unlink(…)\nEOF` 等 heredoc/跨行脚本可命中同一正则；
// 2) unquoted 再去单双引号：让 `s"ed" -i`、`r"m" -f` 等 shell 引号拼接命令词在字面归一后命中；
// 3) plain 仅去反引号（PowerShell 转义命令词 ``r`m`` → rm）；不去反斜杠，避免把路径中 `\` 拼接成新词。
function isWriteCommand(cmd) {
  const s = String(cmd ?? "");
  if (!s) return false;
  const flat = s.replace(/\s+/g, " ");
  const unquoted = flat.replace(/["']/g, "");
  const plain = unquoted.split("`").join("");
  if (curlOutputWrite(s) || (flat !== s && curlOutputWrite(flat)) || (unquoted !== flat && curlOutputWrite(unquoted)) || (plain !== unquoted && curlOutputWrite(plain)) ||
    pythonExtraWriteCmd(s) || (flat !== s && pythonExtraWriteCmd(flat)) ||
    WRITE_CMD.some((re) => re.test(s) || (flat !== s && re.test(flat)) || (unquoted !== flat && re.test(unquoted)) || (plain !== unquoted && re.test(plain)))) {
    return true;
  }
  // 命令位别名检查跑原串（保留引号上下文，tokenizeSegment 处理 n'i' 拼接）与去反引号原串（``n`i`` → ni）两路。
  const btPlain = s.split("`").join("");
  return hasPsWriteAliasCommand(s) || (btPlain !== s && hasPsWriteAliasCommand(btPlain)) ||
    hasArchiveExtractCommand(s) || (btPlain !== s && hasArchiveExtractCommand(btPlain)) ||
    pkgLockWriteTargets(s).length > 0;
}

function isProtected(p) {
  return PROTECTED_PATH.some((re) => re.test(p));
}

function bashString(args) {
  if (!args) return "";
  if (typeof args === "string") return args;
  return String(args.command ?? args.cmd ?? args.script ?? "");
}

function pathsFrom(args) {
  if (!args || typeof args !== "object") return [];
  const out = [];
  const push = (v) => {
    if (typeof v === "string" && v) out.push(v);
    else if (Array.isArray(v)) v.forEach(push);
  };
  push(args.filePath);
  push(args.path);
  push(args.filePaths);
  push(args.paths);
  return out;
}

// 文件系统路径等价归一（2026-12-31 F1/S2）：归一后形态是底层真实落点，统一以它做模板豁免/凭证/锁文件判定，
// 避免原始串（如 `.env.example.` 尾点误入 SECRET_PATH 的 `[\w.-]+` 却又绕过 ENV_TEMPLATE 的 `$` 锚）与归一串判定漂移。
// 1) PowerShell FileSystem:: 提供器前缀（FileSystem::.env、Microsoft.PowerShell.Core\FileSystem::C:\…\.env）；
// 2) NTFS 数据流后缀（.env::$DATA 读主数据流实测可读、package-lock.json:stream；冒号须在最后路径分隔符之后且非盘符位）；
// 3) Win32 尾点/尾空格归一（.env.、package-lock.json.）。归一后 `.env.example` 仍命中 ENV_TEMPLATE 豁免。
// PowerShell -Path/-LiteralPath/-PSPath 参数名前缀缩写（如 -Pa、-L）均可被参数绑定解析；`--` 双横线参数不属于 PS 命名参数惯例。
function isPsPathFlagToken(s) {
  const t = String(s ?? "").toLowerCase();
  if (!t.startsWith("-") || t.startsWith("--")) return false;
  const b = t.slice(1);
  // LiteralPath 参数别名 PSPath/LP（Get-Command 实测）：-LP 不在 literalpath 前缀内但为合法绑定。
  return b.length > 0 && ("path".startsWith(b) || "literalpath".startsWith(b) || "lp".startsWith(b) || "pspath".startsWith(b));
}

// PowerShell 写 cmdlet 参数表（本机 pwsh 7 Get-Command Set/Add/Clear-Content、Remove/Copy/Move/Rename/New-Item 实测）：
// 按名称/别名精确优先 + 前缀消歧，修正 -Fo/-R/-Rec/-vb/-db/-AsByteStream 等开关被误当带值旗标吞掉后续路径。
const PS_WRITE_SWITCH_PARAMS = ["passthru", "force", "nonewline", "asbytestream", "recurse", "container", "whatif", "confirm", "verbose", "debug"];
const PS_WRITE_VALUE_PARAMS = [
  "path", "literalpath", "filter", "include", "exclude", "credential", "encoding", "stream", "value", "destination",
  "fromsession", "tosession", "newname", "name", "itemtype",
  "erroraction", "warningaction", "informationaction", "progressaction",
  "errorvariable", "warningvariable", "informationvariable", "outvariable", "outbuffer", "pipelinevariable",
];
const PS_WRITE_PARAM_ALIASES: Record<string, string> = {
  pspath: "literalpath", lp: "literalpath", type: "itemtype", target: "value",
  vb: "verbose", db: "debug", wi: "whatif", cf: "confirm",
  ea: "erroraction", wa: "warningaction", infa: "informationaction", proga: "progressaction",
  ev: "errorvariable", wv: "warningvariable", iv: "informationvariable", ov: "outvariable", ob: "outbuffer", pv: "pipelinevariable",
};
const PS_WRITE_ALL_PARAMS = [...PS_WRITE_SWITCH_PARAMS, ...PS_WRITE_VALUE_PARAMS];
const PS_WRITE_SWITCH_SET = new Set(PS_WRITE_SWITCH_PARAMS);
const PS_WRITE_EXACT_PARAMS = new Map(PS_WRITE_ALL_PARAMS.map((p) => [p, p]));
for (const [a, c] of Object.entries(PS_WRITE_PARAM_ALIASES)) PS_WRITE_EXACT_PARAMS.set(a, c);
function resolvePsWriteParam(flagLc: string): string {
  const name = String(flagLc ?? "").replace(/^-+/, "");
  if (!/^[a-z][a-z0-9]*$/.test(name)) return "";
  const exact = PS_WRITE_EXACT_PARAMS.get(name);
  if (exact) return exact;
  const matches = new Set<string>();
  for (const p of PS_WRITE_ALL_PARAMS) if (p.startsWith(name)) matches.add(p);
  for (const [a, c] of Object.entries(PS_WRITE_PARAM_ALIASES)) if (a.startsWith(name)) matches.add(c);
  return matches.size === 1 ? [...matches][0] : "";
}

function normalizeFsPathForMatch(p) {
  const raw = String(p ?? "");
  if (!raw) return "";
  let s = raw.replace(/^(?:[A-Za-z][\w.]*[\\/])*FileSystem::/i, "");
  // 盘符相对路径 `C:.env`（pwsh 实测 Get-Content C:.env 读当前盘当前目录 .env）：剥盘符冒号使其回归相对路径形态；
  // `C:\...` 或 `C:/...`（冒号后是分隔符）不受影响。
  s = s.replace(/^[A-Za-z]:(?![\\/])/, "");
  if (!s.includes(":") && !s.includes("/") && !s.includes("\\") && !/[. ]$/.test(s)) return s;
  const lastSep = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  const colon = s.indexOf(":", lastSep + 1);
  if (colon > lastSep) s = s.slice(0, colon);
  // Win32 逐段剥尾点/尾空格（pwsh 实测 `dir\sub.\a.txt` 可读）：`.`/`..` 段原样保留，分隔符不变，纯线性无回溯。
  s = s.split(/([\\/])/).map((part) => (part === "/" || part === "\\" || part === "." || part === ".." ? part : part.replace(/[. ]+$/, ""))).join("");
  return s || raw;
}

// 从 shell 命令行里抽取可能的文件路径（引号包裹、含盘符/斜杠/点的 token）。
// 2026-09-27 二轮审查补：外层是双引号的 token 内部可能再嵌单引号路径——
// `node -e "require('fs').readFileSync('proj/.env')"` 实测漏过：整个 JS 表达式
// 被当成一个 token，以 `.env')` 结尾，SECRET_PATH 的 $ 锚点对不上。修法：
// 双引号 token 之外，再扫一遍其中的单引号片段与含分隔符的子串作候选（去重）。
function pathsInCommand(cmd) {
  if (!cmd) return [];
  const out = [];
  const seen = new Set();
  // 2026-12-31 三轮审查补：裸名过滤曾漏掉 SECRET_PATH 新增的 `.npmrc`/`.pypirc` 与裸目录
  // `.ssh/.aws/.kube/.gnupg`，导致 `Get-Content .npmrc`、`node --env-file=.npmrc` 命中静态
  // allow 后绕过动态守护；外层候选直接与 SECRET_PATH 单一真源对齐。
  // innerProse：双引号字符串内未加单引号的空白散词（如提交信息 "docs: explain .env setup" 中的 ".env"）。
  // 这类散词多为自然语言而非文件参数，只接收带显式路径分隔符的形态，不收裸凭证名/裸文件名
  // （与内层裸目录 .ssh 同口径；此前 bareSecret/扩展名放行导致 git commit -m 提到 .env/auth.json 被硬误拦）。
  // 内层单引号字面量（node -e "readFileSync('.env')" 的 im[1]）与内嵌 -c 脚本 token（forEachShellTokens）不受此限。
  const accept = (t, inner = false, innerProse = false) => {
    if (!t) return;
    const form = normalizeFsPathForMatch(t);
    if (innerProse) {
      // 内层散词仅在形如绝对/相对前缀路径时才可能是真实读取目标（ssh 远程串等非 shell wrapper 场景）；
      // 普通散文里的 `docs/.env` 不接收，避免提交信息被误拦。真实 shell -c 内嵌脚本由下方遍历兜底。
      if (/(?:^[\\/]|^[A-Za-z]:[\\/]|^\.{1,2}[\\/]|^~[\\/])/.test(form) && !seen.has(form)) { seen.add(form); out.push(form); }
      return;
    }
    // 裸密钥文件名（无分隔符也能读取内容）：.env 系/auth.json/id_*/凭证明文文件。
    // 裸目录名（.ssh/.aws 等）不在此列：双引号内层拆出的自然语言（如提交信息提到 .ssh）
    // 不接收，避免把 `.ssh` 单词误当访问；外层独立 token（`Get-Content .ssh`）仍由 SECRET_PATH 命中。
    // 快速等价短路：下方三个收候选条件都要求 form 含 `.`/`/`/`\` 或以 `id_` 开头（bareSecret/SECRET_PATH/id_* 逐项核对）；
    // 大量纯字母散词（如 `"curl ".repeat(n)` 拆出的上万个 curl）不再逐个跑十余条正则，保持 O(n) 低常数。
    if (!/[./\\]/.test(form) && !/^id_/i.test(form)) return;
    const bareSecret = /^(?:\.env(?:\.[\w.-]+)?|auth\.json|application_default_credentials\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|\.netrc|\.git-credentials|\.npmrc|\.pypirc)$/i.test(form);
    const secret = SECRET_PATH.some((re) => re.test(form));
    if ((secret && (!inner || bareSecret || /[\\/]/.test(form))) || /[\\/]/.test(form) || /^[\w.-]+\.[A-Za-z0-9]{1,6}$/.test(form)) {
      if (!seen.has(form)) { seen.add(form); out.push(form); }
    }
  };
  const copyCmd = /\b(?:scp|rsync)(?:\.exe)?\b/i.test(cmd);
  const atFileRefCmd = /\b(?:curl|wget)(?:\.exe)?\b/i.test(cmd);
  // 外层正则拆 token 不切花括号，可捕获 forEachShellTokens（按 {} 切段）会拆开的 `stash@{0}:.env` 等引用；
  // rev 右半要求非空白首字符，提交信息散文 `docs: git show ...` 不会剥出有效路径。
  // revCmdGlobal 按分隔符切段后在段内跑原正则（段内无分隔符，语义与原整串正则严格等价；各段长度和 ≤ cmd 长度，O(n) 无跨段扫尾）。
  const revCmdGlobal = cmd.split(/[;&|\n]+/).some((seg) => /\bgit(?:\.exe)?\b[^;&|\n]*\b(?:show|cat-file|archive|ls-tree)\b/i.test(seg));
  const inspectValue = (val, inner, splitFlag = true, innerProse = false, excludeArg = false, psArray = false, revSplit = false, depth = 0) => {
    if (!val || depth > 16) return;
    // PowerShell 逗号数组参数（-Path .env,a.json、Get-Content .env,package.json）：仅由 PS 路径读取参数位/路径旗标显式触发，
    // 不在通用散文 token 上拆逗号，避免 `git commit -m "fix,.env"` 之类误伤。
    if (psArray && val.includes(",")) {
      for (const part of val.split(",")) {
        const p = part.trim();
        if (p) inspectValue(p, inner, splitFlag, innerProse, excludeArg, false, revSplit, depth + 1);
      }
      return;
    }
    if (excludeArg) {
      // rsync --exclude / robocopy /XF / rg --exclude 等排除模式值只是匹配模式而非读写目标：
      // 连凭证名也一律不注入（`rg --exclude .env`、`tar --exclude=.env`、`robocopy /XF .env` 实测被误拦）。
      return;
    }
    // curl/wget 的 @file / <file 引用语法（--data-binary @.env、-F f=@auth.json、-d @.npmrc、-F "f=<.env"）：
    // 整 token 以 @/< 开头不命中任何路径锚点，剥去引用前缀（表单 ;type= 等后缀截断）后按真实文件路径复核。
    if (atFileRefCmd && !inner && val.length > 1 && (val[0] === "@" || val[0] === "<")) {
      const ref = val[0] === "@" ? val.slice(1).split(";")[0].trim() : val.slice(1).trim();
      if (ref) inspectValue(ref, inner, splitFlag, innerProse, false, psArray, revSplit, depth + 1);
    }
    accept(val, inner, innerProse);
    // scp/rsync 远端路径 `host:package-lock.json` / `user@host:path`：冒号前宿主名使整 token 匹配不上
    // 受保护/凭证锚点，剥出冒号后的远端路径补查（排除盘符 C:\ 与 http:// 形态）。
    if (!inner && copyCmd && !/^[A-Za-z]:/.test(val)) {
      const remote = /^(?:[^@\s\\/:]+@)?[^\\/:\s]+:(?!\/)(.+)$/.exec(val);
      if (remote && remote[1] && remote[1].indexOf(":") < 0) {
        accept(remote[1], false, false);
        if (/[*?[{]/.test(remote[1])) {
          for (const s of pathGlobSecretSamples(remote[1])) accept(s, false);
        }
      }
    }
    if (splitFlag) {
      // --flag=value / VAR=value 形态：整 token 既不是裸名也常无路径样子（`--env-file=.env`
      // 被「路径样子」过滤丢弃 → 绕开 .env 守护，2026-12-23 查漏）。按首个 = 拆出值再判。
      const eq = val.indexOf("=");
      if (eq >= 0 && eq < val.length - 1) inspectValue(val.slice(eq + 1), inner, false, innerProse, false, false, revSplit, depth + 1);
      // PowerShell 命名参数冒号形态 -Path:.env / -LiteralPath:.env（2026-12-31 pwsh 实测读取 .env 成功）；
      // 路径类参数的值允许继续按逗号数组拆分（-Path:.env,a.json）。
      const colon = /^-[A-Za-z][\w-]*:(.+)$/.exec(val);
      if (colon) inspectValue(colon[1], inner, false, innerProse, false, isPsPathFlagToken(val.slice(0, val.indexOf(":"))), revSplit, depth + 1);
    }
    // PowerShell 提供器路径 `FileSystem::.env`（pwsh 实测 `Get-Content FileSystem::kilo.json.tmpl` 可读，2026-12-31 F3）：
    // 冒号紧邻双写且无空白的路径提供器前缀剥出右半递归复核；排除盘符（由上方首字符盘符守卫排除）。
    if (!inner && !/^[A-Za-z]:/.test(val)) {
      const prov = /^[^\\/:\s]+::(.+)$/.exec(val);
      if (prov && prov[1]) inspectValue(prov[1], inner, false, innerProse, false, psArray, revSplit, depth + 1);
    }
    // git 对象引用路径 `<rev>:<path>`（git show HEAD:.env、git cat-file -p HEAD:auth.json、stash@{0}:.env）：
    // 仅在 git show/cat-file/archive/ls-tree 调用的参数 token 上拆分（revSplit=true），不碰 git commit -m 散文。
    if (revSplit && !inner && !/^[A-Za-z]:/.test(val)) {
      const rev = /^[^\\/:\s]+:(?!\/|:)([^\s].*)$/.exec(val);
      if (rev && rev[1]) inspectValue(rev[1], inner, false, innerProse, false, psArray, false, depth + 1);
    }
    // PowerShell 反引号转义路径（`.env 解码为 .env、.npmr`c 解码为 .npmrc）按 PS 转义表解码后补查一次；
    // 只增候选不改原值。注意 `n/`t/`v 在 PowerShell 中是换行/制表/垂直制表转义，不能简单删反引号（实测验证）。
    if (!inner && val.includes("`")) {
      const ps = unescapePsBackticks(val);
      if (ps && ps !== val) accept(ps, inner);
    }
    // 外层 shell 通配路径（Get-Content .env* / .e*，PS 下 *.npmrc 亦匹配 .npmrc）：glob 字面量自身不命中
    // SECRET_PATH 的 $ 锚点，但展开后可读凭证；补入正则实际命中的凭证样本交由外层 SECRET_PATH 判定。
    if (!inner && /[*?[{]/.test(val)) {
      for (const s of pathGlobSecretSamples(val)) accept(s, inner);
      for (const s of protectedGlobSamples(val)) accept(s, false, false);
    }
  };
  const push = (t, inner = false, innerProse = false, excludeArg = false, psArray = false, revSplit = false) => {
    if (!t) return;
    inspectValue(t, inner, true, innerProse, excludeArg, psArray, revSplit);
  };
  // curl/wget 短参紧贴输出值（-opackage-lock.json / -sSopackage-lock.json / -Opackage-lock.json）：
  // 整 token 以 -o/-O 前缀开头，isProtected 的目录/文件名锚点对不上，单独剥出输出路径补查。
  // 间隙上限 {0,160}? 给每次候选匹配封顶常数扫描长度（修复前 *? 在 `"curl ".repeat(n)` 上每次 curl 扫到段尾致 O(n²)，实测 120KB 2.8s）。
  const dlAttached = /\b(?:curl|wget)(?:\.exe)?\b[^\r\n;&|]{0,160}?\s-[A-Za-z]*[oO]([^\s"'|;&<>()]+)/gi;
  for (let dm = dlAttached.exec(cmd); dm; dm = dlAttached.exec(cmd)) {
    if (dm[1]) push(dm[1]);
  }
  const re = /"([^"]+)"|'([^']+)'|([^\s"'|;&<>()]+)/g;
  let m;
  let prevToken = "";
  let roboEx = false; // robocopy /XF 与 /XD 接受空格分隔的多个排除项，直到下一个 / 开关（与单值 rsync --exclude 不同）
  const isExcludeFlag = (s) => s === "--exclude" || s === "/xf" || s === "/xd";
  const stepRoboEx = (t) => {
    const prevIn = roboEx;
    const tl = t.toLowerCase();
    if (tl === "/xf" || tl === "/xd") roboEx = true;
    else if (t.startsWith("/")) roboEx = false;
    return prevIn;
  };
  while ((m = re.exec(cmd)) !== null) {
    const t = m[1] ?? m[2] ?? m[3];
    if (!t) continue;
    const exEq = /^--exclude=/i.test(t);
    const exArg = stepRoboEx(t) || isExcludeFlag(prevToken.toLowerCase());
    if (exEq) inspectValue(t.slice(t.indexOf("=") + 1), false, false, false, true);
    else push(t, false, false, exArg, false, revCmdGlobal);
    // 引号 token 内部再挖一层：内层引号字面量（代码参数）按 innerProse=false 处理；
    // 未加内层引号的散词（im[2]）按 innerProse=true 只收带路径分隔符的形态，避免提交信息散文误伤。
    // 外层双引号对应内层单引号（node -e "... '.env' ..."），外层单引号对称对应内层双引号。
    if (!exEq && (m[1] || m[2])) {
      const inner = m[1] ? /'([^']+)'|([^\s'"]+)/g : /"([^"]+)"|([^\s'"]+)/g;
      const body = m[1] ?? m[2];
      let im;
      while ((im = inner.exec(body)) !== null) {
        const it = im[1] ?? im[2];
        if (it && it !== body) push(it, true, im[1] === undefined);
      }
    }
    prevToken = t;
  }
  // 2026-12-31 复审补：`echo "$(cat .env)"`（命令替换内路径带右括号）与 `bash -c 'cat .env'`
  // （单引号内嵌脚本）均不会被上方正则完整拆成裸路径；复用统一 shell 遍历进入 $() 子脚本与
  // sh/bash/pwsh/cmd -c 内嵌脚本，逐 token 作为外层候选复核，避免子命令读凭证漏拦。
  // 包管理器显式锁文件维护参数的目标文件名不在命令行字面出现，按命令位 token 判定注入对应锁文件候选
  // （与 isWriteCommand 共用 pkgLockWriteTargets，散文引号内提及不注入；npm 存在 shrinkwrap 时改 shrinkwrap 故两者均注入）。
  for (const target of pkgLockWriteTargets(cmd)) push(target);
  forEachShellTokens(cmd, (tokens) => {
    roboEx = false;
    const psTokens = stripPsAssignmentTokens(tokens);
    const { cmdIndex: psCmdIndex } = findGitCommandIndex(psTokens);
    const headTok = String(psTokens[psCmdIndex] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    const psReadHead = /^(?:get-content|gc|cat|type|select-string|sls)(?:\.exe)?$/.test(headTok);
    // PS 写 cmdlet 的 -Path/-LiteralPath 同样接受逗号 string[]（pwsh 实测 Set-Content a,b val 同时改写两个文件）；
    // 别名经本机 pwsh 7 Get-Alias 核对（含 WinPS 5.1 sc）；按参数位置跟踪跳过带值命名旗标的值（如 -Encoding utf8），
    // 仍把首位置参数与 -Path 值识别为 Path 拆逗号，避免把 -Value/-ItemType 内容串拆出受保护名误伤。
    const psWriteHead = /^(?:set-content|sc|add-content|ac|clear-content|clc|remove-item|rm|ri|del|erase|rd|rmdir|copy-item|cp|cpi|copy|move-item|mv|mi|move|rename-item|ren|rni|new-item|ni)(?:\.exe)?$/.test(headTok);
    const psPathArgIdx = new Set();
    if (psWriteHead) {
      let expect = 0; // 0 无待消费旗标值；1 路径旗标值（按 Path 拆逗号）；2 其他带值旗标值（不拆逗号、不占位置参数）
      let seenPos = 0;
      for (let k = psCmdIndex + 1; k < psTokens.length; k++) {
        const tk0 = String(psTokens[k] ?? "");
        if (expect === 2) { expect = 0; continue; }
        if (expect === 1) { psPathArgIdx.add(k); expect = 0; continue; }
        if (tk0.startsWith("-")) {
          if (tk0.includes(":")) continue;
          if (isPsPathFlagToken(tk0.toLowerCase())) expect = 1;
          else if (!PS_WRITE_SWITCH_SET.has(resolvePsWriteParam(tk0.toLowerCase()))) expect = 2;
          continue;
        }
        if (seenPos === 0) psPathArgIdx.add(k);
        seenPos++;
      }
    }
    const gitInv = parseGitInvocation(tokens);
    const revPathGit = Boolean(gitInv && (gitInv.sub === "show" || gitInv.sub === "cat-file" || gitInv.sub === "archive" || gitInv.sub === "ls-tree"));
    for (let i = 0; i < psTokens.length; i++) {
      const tk = psTokens[i];
      if (typeof tk !== "string" || !tk) continue;
      const prev = i > 0 ? String(psTokens[i - 1] ?? "").toLowerCase() : "";
      const exArg = stepRoboEx(tk) || isExcludeFlag(prev);
      const psArr = i > 0 && !tk.startsWith("-") && (
        (psReadHead && prev !== "-pattern" && prev !== "-encoding" && prev !== "-filter") ||
        (psWriteHead && (psPathArgIdx.has(i) || isPsPathFlagToken(prev)))
      );
      const revArg = revPathGit && i > 0 && !tk.startsWith("-") && !exArg;
      if (/^--exclude=/i.test(tk)) inspectValue(tk.slice(tk.indexOf("=") + 1), false, false, false, true);
      else push(tk, false, false, exArg, psArr, revArg);
    }
    return null;
  });
  return out;
}

// grep 的 include 是文件 glob，宿主为 include 会启用 --hidden 并按该 glob 预筛：
// `include: ".env"` / `"*.env"` 等价于按模式读取隐藏文件内容（2026-12-31 三轮审查补）。
// 不能只做字面匹配：rg 15.1 实测 `--hidden -g "*"` / `-g "*.json"` / `-g "*.{env,npmrc}"`
// 都会命中隐藏凭证；仅否定 glob 同样实测命中：`rg -l --hidden -g '!*.log' TOP_SECRET`
// 输出 `rg-probe-secret.txt`、`.npmrc`、`.hidden-secret`（仅排除 *.log 仍扫全部隐藏文件），
// 故全否定 include 也必须按高危处理。这里对 include 做花括号展开、剥通配符 + 基名 glob 风险判定，
// 命中 SECRET_PATH 形态时注入一个真实命中样本让外层 SECRET_PATH 统一拦截。
const GREP_SECRET_BASENAMES = [
  ".env", ".env.local", ".env.production", ".npmrc", ".pypirc", ".netrc", ".git-credentials",
  "auth.json", "application_default_credentials.json", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
  "id_rsa.pub", "id_ed25519.pub", "id_ecdsa.pub", "id_dsa.pub",
  "config", "credentials", "secring.gpg", "config.json", "credentials.db",
];
// 自身即匹配 SECRET_PATH 的凭证基名样本：bash 通配路径命中任一样本即补入 cands，由 SECRET_PATH 统一复核。
// 排除 config/config.json/credentials 等非独立命中项（它们须位于 .docker/.ssh 等目录才算 SECRET_PATH）。
const SECRET_GLOB_SAMPLE_BASENAMES = GREP_SECRET_BASENAMES.filter((name) => SECRET_PATH.some((re) => re.test(name)));
// grep include 的基名 glob 不绑定目录：命中需位于敏感目录的基名时，注入可命中 SECRET_PATH 的路径样本
// 交给外层统一拦截（gcloud 默认凭据库映射到 SECRET_PATH 已覆盖的 .config/gcloud 路径）。
const GREP_SECRET_DIR_SAMPLE = {
  "config": ".ssh/config",
  "credentials": ".aws/credentials",
  "secring.gpg": ".gnupg/secring.gpg",
  "config.json": ".docker/config.json",
  "credentials.db": ".config/gcloud/credentials.db",
};
function grepGlobToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      while (glob[i + 1] === "*") i++;
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end > i + 1) {
        let cls = glob.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        out += "[" + cls.replace(/\\/g, "\\\\") + "]";
        i = end;
      } else {
        out += "\\[";
      }
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  try { return new RegExp("^" + out + "$", "i"); } catch { return null; }
}
// 花括号展开上限 16：超限（备选 >16 或多组组合 >16）返回 null 而不是原文/前 16 截断——
// 原文含字面 {} 无法匹配 SECRET_PATH，截断则会漏掉后半组合里的 .env，调用方须对 null fail-closed。
function expandGlobBraces(pattern) {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const alts = m[1].split(",");
  if (alts.length < 2) return [pattern];
  if (alts.length > 16) return null;
  const out = [];
  for (const alt of alts) {
    const sub = expandGlobBraces(pattern.slice(0, m.index) + alt + pattern.slice(m.index + m[0].length));
    if (!sub) return null;
    for (const item of sub) {
      if (out.length >= 16) return null;
      out.push(item);
    }
  }
  return out;
}
function unescapePsBackticks(text) {
  const map: Record<string, string> = { n: "\n", r: "\r", t: "\t", v: "\v", "0": "\0", a: "\x07", b: "\b", e: "\x1b", f: "\f" };
  const s = String(text ?? "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "`" && i + 1 < s.length) {
      const next = s[i + 1];
      out += Object.prototype.hasOwnProperty.call(map, next) ? map[next] : next;
      i++;
    } else {
      out += s[i];
    }
  }
  return out;
}
// bash 路径 token 的 glob 通配可命中的凭证样本：
// 1) 目录段通配/花括号/字符类（如 `~/.ss*/config`、`~/.a*/sso/cache/x`、`~/{.ssh,.aws}/credentials`、`.d*/config.json`）：
//    先对完整路径做花括号展开（>16 返回 null → fail-closed `.env` 哨兵），再逐非末段匹配敏感目录名；
//    命中敏感目录即补该目录下的凭证路径样本（敏感目录任意后代均匹配 SECRET_PATH 的目录锚点）。
// 2) 基名通配（沿用 SECRET_GLOB_SAMPLE_BASENAMES）与 `.docker/config.json` 目录+基名联合判定。
function pathGlobSecretSamples(token) {
  const raw = String(token ?? "");
  const norm = raw.replace(/\\/g, "/");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  const hits = [];
  const addHit = (s) => { if (!hits.includes(s)) hits.push(s); };
  const fullPats = expandGlobBraces(norm);
  if (!fullPats) return [".env"];
  const segRes = new Map();
  const segRe = (seg) => {
    if (!segRes.has(seg)) segRes.set(seg, grepGlobToRegExp(seg));
    return segRes.get(seg);
  };
  for (const pat of fullPats) {
    const segs = pat.split("/").filter(Boolean);
    for (let k = 0; k < segs.length - 1; k++) {
      const re = segRe(segs[k]);
      if (!re) continue;
      if (re.test(".ssh")) addHit(".ssh/config");
      if (re.test(".aws")) addHit(".aws/credentials");
      if (re.test(".kube")) addHit(".kube/config");
      if (re.test(".gnupg")) addHit(".gnupg/secring.gpg");
      if (re.test(".docker")) {
        const nextRe = segRe(segs[k + 1]);
        if (nextRe && nextRe.test("config.json")) addHit(".docker/config.json");
      }
      // `.config/gcloud/<file>` 须至少隔两层（`.config` → `gcloud` → 文件），防 `.config/*` 只读一层目录被误伤。
      if (re.test(".config") && k + 2 < segs.length) {
        const gRe = segRe(segs[k + 1]);
        if (gRe && gRe.test("gcloud")) addHit(".config/gcloud/credentials.db");
      }
    }
  }
  if (!base || !/[*?[{]/.test(base)) return hits;
  const pats = expandGlobBraces(base);
  if (!pats) return [".env"];
  const inDockerDir = /(?:^|\/)\.docker\/$/i.test(norm.slice(0, norm.length - base.length));
  for (const pat of pats) {
    const re = grepGlobToRegExp(pat);
    if (!re) continue;
    if (inDockerDir && re.test("config.json")) addHit(".docker/config.json");
    for (const name of SECRET_GLOB_SAMPLE_BASENAMES) {
      if (re.test(name)) addHit(name);
    }
  }
  return hits;
}

// 受保护锁文件基名样本：覆盖 `Remove-Item package-lo*` / `rm bun.l*` 等通配删除/改写（pwsh 实测 `Remove-Item package-lo*` 真删锁文件）。
// `.lock` 兜底后缀另以 `x.lock` 样本覆盖（如 `*.lock`）；`Get-Content` 等纯读命令不进入受保护写分支，不受影响。
const PROTECTED_GLOB_BASENAMES = [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-lock.yml", "yarn.lock",
  "bun.lock", "bun.lockb", "Cargo.lock", "composer.lock", "poetry.lock", "Gemfile.lock", "Pipfile.lock", "uv.lock",
  "x.lock",
];
function protectedGlobSamples(token) {
  const raw = String(token ?? "");
  const norm = raw.replace(/\\/g, "/");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  if (!base || !/[*?[{]/.test(base)) return [];
  const pats = expandGlobBraces(base);
  if (!pats) return ["package-lock.json"];
  const hits = [];
  for (const pat of pats) {
    const re = grepGlobToRegExp(pat);
    if (!re) continue;
    for (const name of PROTECTED_GLOB_BASENAMES) {
      if (re.test(name) && !hits.includes(name)) hits.push(name);
    }
  }
  return hits;
}
// glob 语法中反斜杠转义下一个字符：rg 15.1 实测 `-g '*.en\v'`、`-g '\.env'` 均命中 `.env`；
// 检测前先反转义出等价字面形态，防止转义写法绕过基名 glob/剥通配符判定。
function unescapeGlob(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\" && i + 1 < pattern.length) {
      out += pattern[i + 1];
      i++;
    } else {
      out += pattern[i];
    }
  }
  return out;
}
function grepIncludeCandidates(args) {
  const inc = args?.include;
  // include 一经显式提供（含空字符串、空数组、null 或全无效项）即按高危处理：宿主为 include 打开
  // --hidden 且空前缀可能几乎不过滤；不能因 list 过滤后为空就误当「未传 include」放行。
  const hasInclude = Boolean(args && typeof args === "object"
    && Object.prototype.hasOwnProperty.call(args, "include") && inc !== undefined);
  if (!hasInclude) return [];
  const list = typeof inc === "string" ? [inc] : Array.isArray(inc) ? inc.filter((v) => typeof v === "string") : [];
  const positives = [];
  for (const raw of list) {
    const t = raw.trim();
    if (!t || t.startsWith("!")) continue;
    positives.push(t);
  }
  // 仅有否定 glob 或全是无效项时，include 仍会为宿主打开 --hidden 且几乎不过滤 → 按高危处理
  if (positives.length === 0) return [".env"];
  const out = [];
  const inspect = (form) => {
    const stripped = form.replace(/[*?\[\]{}]/g, "").replace(/[\\/]+$/, "").replace(/\.+$/, "");
    if (stripped && stripped !== form) out.push(stripped);
    const base = form.slice(Math.max(form.lastIndexOf("/"), form.lastIndexOf("\\")) + 1);
    const re = base ? grepGlobToRegExp(base) : null;
    if (re) {
      const hit = GREP_SECRET_BASENAMES.find((name) => re.test(name));
      if (hit) out.push(GREP_SECRET_DIR_SAMPLE[hit] || hit);
    }
  };
  for (const raw of positives) {
    const pats = expandGlobBraces(raw);
    if (!pats) { out.push(".env"); continue; }
    for (const pat of pats) {
      out.push(pat);
      inspect(pat);
      const unescaped = unescapeGlob(pat);
      if (unescaped !== pat) {
        out.push(unescaped);
        inspect(unescaped);
      }
    }
  }
  return out;
}

// ── --auto 无人值守附加护栏（2026-12-27 C1）────────────────────────────
// 背景：静态 permission.bash 大量破坏性 git 操作（push、reset、checkout、restore、branch -D、
// stash drop 等）只配了 "ask"；--auto 下 "ask" 自动批准等同 allow，会把交互式护栏全部穿透。
// 本层仅在检测到无人值守 --auto 时附加拦截（交互模式零变化）；--auto 由宿主进程 argv 体现，
// 对 `kilo serve` + `kilo --attach ... --auto` 形态服务端 argv 不含 --auto，需显式设服务端环境
// 变量 KILO_PERMISSION_GUARD_AUTO=1 开启（仅精确值 "1"）。KILO_PERMISSION_GUARD_DISABLE=1
// 总开关仍在 hook 第一行优先生效。静态 deny、受保护文件写入与静态 allow 绕过形态仍不受模式影响；
// DENY_BASH 在交互模式且静态预判为 ask 时放行到原生确认，--auto 下保持硬拦。
function unattendedAutoActive(argv = process.argv, env = process.env) {
  if (env && env.KILO_PERMISSION_GUARD_AUTO === "1") return true;
  const list = Array.isArray(argv) ? argv : [];
  let on = false;
  for (const raw of list) {
    const a = String(raw ?? "").trim().toLowerCase();
    if (a === "--auto" || a === "--auto=true" || a === "--auto=1") on = true;
    else if (a === "--no-auto" || a === "--auto=false" || a === "--auto=0") on = false;
  }
  return on;
}

// ── 静态权限规则捕获与匹配（交互模式交原生 ask 弹窗确认）──────────────────
// 运行时在配置加载后调用插件 config 钩子；捕获原始 permission / agent / shell 配置。
// 仅当宿主等价规则集预判会弹原生权限确认（非 allow 且非 deny）且命令 pattern 在宿主文法下
// 保真（s ∈ hostPatterns）时才 defer；静态 allow 绕过形态、session allow、--auto 无人值守、
// 上下文拉取失败/超时/缺字段一律维持硬拦截（fail-closed）。
const PERMISSION_ACTIONS = new Set(["allow", "ask", "deny"]);
function permissionGlobMatch(input, pattern) {
  const text = String(input ?? "").replaceAll("\\", "/");
  let glob = String(pattern ?? "").replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  if (glob.endsWith(" .*")) glob = glob.slice(0, -3) + "( .*)?";
  try {
    return new RegExp("^" + glob + "$", "si").test(text);
  } catch {
    return false;
  }
}
function evaluatePermissionRules(rules, input) {
  if (!Array.isArray(rules)) return "";
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    if (r && permissionGlobMatch(input, r.pattern)) return r.action;
  }
  return "";
}
function normalizePermissionConfig(permission) {
  const out = { bash: [], read: [] };
  let captured = false;
  const push = (name, pattern, action) => {
    const perm = String(name ?? "").trim();
    const act = String(action ?? "").trim().toLowerCase();
    if ((perm !== "bash" && perm !== "read") || !PERMISSION_ACTIONS.has(act)) return;
    out[perm].push({ pattern: String(pattern ?? "*"), action: act });
    captured = true;
  };
  if (Array.isArray(permission)) {
    for (const r of permission) {
      if (r && typeof r === "object") push(r.permission, r.pattern, r.action);
    }
  } else if (permission && typeof permission === "object") {
    for (const [perm, value] of Object.entries(permission)) {
      if (perm !== "bash" && perm !== "read") continue;
      if (typeof value === "string") {
        push(perm, "*", value);
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [pattern, action] of Object.entries(value)) push(perm, pattern, action);
      }
    }
  }
  return captured ? out : null;
}

// posix 控制词法规则：win32 顶层 bash 命令经 PowerShell 5.1 解析——双引号内反斜杠是普通字符不转义 `"`（实测 `git -C "DIR\" reset --hard`
// 在 PS 下闭合引号后真实执行 reset），而 PowerShell 反引号转义生效；POSIX sh -c 内嵌脚本（含 win32 Git sh）仍须按 POSIX 反斜杠规则还原。
// 行续接在词法前剥离：PowerShell 反引号+换行、POSIX \+换行（实测跨行拼接 `--hard` 生效）。
function tokenizeSegment(seg, posix = process.platform !== "win32") {
  const raw0 = String(seg ?? "");
  const raw = posix ? raw0.replace(/\\\r?\n/g, "") : raw0.replace(/`\r?\n/g, "");
  const out = [];
  let cur = "";
  let hasCur = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      if (hasCur) { out.push(cur); cur = ""; hasCur = false; }
      i++;
      continue;
    }
    hasCur = true;
    if (ch === '"') {
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (posix && raw[i] === "\\" && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\" || raw[i + 1] === "$" || raw[i + 1] === "`")) { cur += raw[i + 1]; i += 2; continue; }
        if (!posix && process.platform === "win32" && raw[i] === "`" && i + 1 < raw.length) { cur += raw[i + 1]; i += 2; continue; }
        cur += raw[i++];
      }
      if (i < raw.length) i++;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < raw.length && raw[i] !== "'") cur += raw[i++];
      if (i < raw.length) i++;
      continue;
    }
    if (posix && ch === "\\" && i + 1 < raw.length) {
      cur += raw[i + 1];
      i += 2;
      continue;
    }
    cur += ch;
    i++;
  }
  if (hasCur) out.push(cur);
  return out;
}

const GIT_VALUE_FLAGS = new Set([
  "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source",
]);
const GIT_CMD_RE = /(?:^|[\\/])git(?:\.exe)?$/i;
const SHELL_BIN_RE = /(?:^|[\\/])(?:sh|bash|dash|zsh|ksh|ash|fish|csh|tcsh|cmd|powershell|pwsh)(?:\.exe)?$/i;
const CHECKOUT_VALUE_FLAGS = new Set(["-b", "-B", "--orphan", "--conflict", "--branch"]);

// 单次扫描同时产出「引号外分隔的命令段」与「真实执行的 $(...) 子命令脚本」：
// - 只在引号外按 ; & | 反引号 换行 括号/花括号 切段，单/双引号内的普通文本（如 commit -m 消息）不切段；
// - 单引号内的 $(...) 不执行（bash 与 PowerShell 均如此），不收集；未加引号或双引号内的 $(...) 提取为子脚本
//   并从当前段抹除（以空格占位避免相邻 token 粘连），由调用方递归解析——支持嵌套与引号包裹。
// - 转义处理：posix 模式双引号内 \ 转义下一字符（bash \" / \$）不当作闭引号；win32 PowerShell 模式反斜杠不转义、反引号转义下一字符（`` `" ``）。
function scanShell(inputRaw, posix = process.platform !== "win32", extractBacktickSubsts = posix && process.platform !== "win32") {
  const raw = posix ? inputRaw.replace(/\\\r?\n/g, "") : inputRaw.replace(/`\r?\n/g, "");
  const segments = [];
  const subscripts = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (posix && ch === "\\" && i + 1 < raw.length) { cur += ch + raw[i + 1]; i++; continue; }
    if (ch === "`" && quote === '"' && extractBacktickSubsts) {
      // POSIX sh/bash 双引号内反引号是命令替换；win32 PowerShell 下反引号仅为转义符（已实测不执行）。
      // 配对查找严格限制在当前双引号段内（遇未转义 " 即终止），防止跨闭引号配对吞掉 " 导致 quote 状态失同步。
      let end = -1;
      for (let k = i + 1; k < raw.length; k++) {
        if (raw[k] === "\\" && k + 1 < raw.length) { k++; continue; }
        if (raw[k] === "`") { end = k; break; }
        if (raw[k] === '"') break;
      }
      if (end > i + 1) { subscripts.push(raw.slice(i + 1, end)); cur += " "; i = end; continue; }
    }
    if (!posix && quote === '"' && ch === "`" && i + 1 < raw.length) { cur += ch + raw[i + 1]; i++; continue; }
    if (ch === "$" && raw[i + 1] === "(") {
      // 找配对的右括号（考虑引号与嵌套括号）
      let depth = 1, k = i + 2, innerQ = "";
      for (; k < raw.length && depth > 0; k++) {
        const c = raw[k];
        if (innerQ) { if (c === innerQ) innerQ = ""; continue; }
        if (c === '"' || c === "'") { innerQ = c; continue; }
        if (c === "(") depth++;
        else if (c === ")") depth--;
      }
      const innerEnd = depth === 0 ? k - 1 : raw.length;
      subscripts.push(raw.slice(i + 2, innerEnd));
      cur += " ";
      i = depth === 0 ? k - 1 : raw.length - 1;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "`" || ch === "\r" || ch === "\n" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      if (cur.trim()) segments.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur);
  return { segments, subscripts };
}

// 提取 shell 解释器的内嵌脚本参数：支持前置/组合旗标，如
// `bash -lc "..."`、`bash -e -c "..."`、`pwsh -NoProfile -Command "..."`、`powershell -ExecutionPolicy Bypass -Command "..."`、
// `cmd /d /s /c "..."`。命令旗标只认 `-c` 或以 c 结尾的短旗标簇（如 -lc/-ec）、`/c`、`-Command`；
// 普通命令（如 `git -c key=val`）因二进制名不匹配 SHELL_BIN_RE 完全不进入此逻辑。
const PS_BIN_RE = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i;
const CMD_BIN_RE = /(?:^|[\\/])cmd(?:\.exe)?$/i;
const POSIX_SHELL_HEAD_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:[^\s"']*[\\/])?(?:sh|bash|dash|zsh|ksh|ash|fish|csh|tcsh)(?:\.exe)?(?=\s)/i;

// 返回 { script, posix }：posix 标记内层脚本所属 shell 的词法（POSIX sh -c 为 true；cmd /c 与 PowerShell -Command 为 false），
// 供调用方在递归内层脚本时按该 shell 的真实引号/转义规则解析。
function shellInnerScriptEntries(tokens) {
  const out = [];
  for (let j = 0; j < tokens.length; j++) {
    const bin = String(tokens[j] ?? "");
    if (!SHELL_BIN_RE.test(bin)) continue;
    const isPs = PS_BIN_RE.test(bin);
    const isCmd = CMD_BIN_RE.test(bin);
    const limit = Math.min(tokens.length - 1, j + 12);
    for (let k = j + 1; k <= limit; k++) {
      const t = String(tokens[k] ?? "");
      const tl = t.toLowerCase();
      // cmd 附着形式 `cmd /d /c"git reset --hard"`：tokenizeSegment 剥离内层引号后合并为 `/c<命令行>` 单 token（余参同属命令行）；
      // 仅对 cmd 二进制识别且第 3 字符非路径分隔符（防 POSIX `/cygdrive` 误判），slice(2) 还原内层脚本。
      if (isCmd && t.length > 2 && (tl.startsWith("/c") || tl.startsWith("/k")) && t[2] !== "/" && t[2] !== "\\") {
        out.push({ script: t.slice(2) + (k + 1 < tokens.length ? " " + tokens.slice(k + 1).join(" ") : ""), posix: false });
        break;
      }
      if (!t.startsWith("-") && t !== "/c" && !tl.startsWith("/")) continue;
      // cmd 的 /c、PowerShell 的 -Command（含 -c 等前缀别名，大小写不敏感）把其后余参整体作为命令行；
      // POSIX sh 的 -c / -lc 仅取紧随的一个命令字符串 token（后续为 $0/$1，不得并入以免误拦）。
      const isWholeRest = tl === "/c" || tl === "-command" || (isPs && /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(t));
      const isPosixC = !isPs && !tl.startsWith("/") && /^-[a-z]*c$/i.test(t);
      if (isWholeRest || isPosixC) {
        if (k + 1 < tokens.length) out.push({ script: isWholeRest ? tokens.slice(k + 1).join(" ") : tokens[k + 1], posix: isPosixC });
        break;
      }
    }
  }
  return out;
}

// Start-Process/saps 把内嵌命令放在 -ArgumentList（或位置参数）而非 -c/-Command，单独解析出目标 shell 的 payload：
// `Start-Process pwsh -ArgumentList 'Get-Content .env'`、`Start-Process pwsh -ArgumentList '-Command','ni package-lock.json'`
// 此前整段引号被当成普通参数导致凭证读取与 PS 别名校验同时漏过。
// PowerShell Start-Process 参数按无歧义前缀绑定（Get-Command 实测：ArgumentList/FilePath 分别为唯一 A*/F* 参数，
// 故 -a/-ar/-f 均合法；-w 同时命中 WorkingDirectory/WindowStyle/Wait 在 PS 中绑定报错不执行，此处不强行猜）。
// 带值公共参数（如 -ErrorAction Stop）同样须消费其值，避免值被误当 FilePath 目标而漏检后续内层脚本。
const SP_SWITCH_PARAMS = ["passthru", "wait", "nonewwindow", "usenewenvironment", "loaduserprofile", "whatif", "confirm", "verbose", "debug"];
const SP_VALUE_PARAMS = [
  "filepath", "argumentlist", "credential", "workingdirectory", "verb", "windowstyle",
  "redirectstandarderror", "redirectstandardinput", "redirectstandardoutput", "environment",
  "erroraction", "warningaction", "informationaction", "progressaction",
  "errorvariable", "warningvariable", "informationvariable", "outvariable", "outbuffer", "pipelinevariable",
];
const SP_ALL_PARAMS = [...SP_SWITCH_PARAMS, ...SP_VALUE_PARAMS];
const SP_SWITCH_SET = new Set(SP_SWITCH_PARAMS);
// PowerShell 参数别名（Get-Command Start-Process 实测）：别名精确匹配与参数名精确匹配均优先于前缀匹配。
const SP_PARAM_ALIASES: Record<string, string> = {
  pspath: "filepath", path: "filepath", args: "argumentlist", runas: "credential",
  lup: "loaduserprofile", nnw: "nonewwindow", rse: "redirectstandarderror", rsi: "redirectstandardinput",
  rso: "redirectstandardoutput", vb: "verbose", db: "debug", ea: "erroraction", wa: "warningaction",
  infa: "informationaction", proga: "progressaction", ev: "errorvariable", wv: "warningvariable",
  iv: "informationvariable", ov: "outvariable", ob: "outbuffer", pv: "pipelinevariable", wi: "whatif", cf: "confirm",
};
const SP_EXACT_PARAMS = new Map(SP_ALL_PARAMS.map((p) => [p, p]));
for (const [a, c] of Object.entries(SP_PARAM_ALIASES)) SP_EXACT_PARAMS.set(a, c);
function resolveStartProcessParam(flagLc: string): string {
  const name = String(flagLc ?? "").replace(/^-+/, "");
  if (!/^[a-z][a-z0-9]*$/.test(name)) return "";
  const exact = SP_EXACT_PARAMS.get(name);
  if (exact) return exact;
  // PS 前缀匹配同时作用于参数名与参数别名（实测 -ps 前缀命中别名 PSPath 绑到 FilePath），
  // 候选须按 canonical 参数名去重（如 -pa 同中 PassThru 与别名 Path 指向的 FilePath 为歧义，返回空）。
  const matches = new Set<string>();
  for (const p of SP_ALL_PARAMS) if (p.startsWith(name)) matches.add(p);
  for (const [a, c] of Object.entries(SP_PARAM_ALIASES)) if (a.startsWith(name)) matches.add(c);
  return matches.size === 1 ? [...matches][0] : "";
}
function startProcessInnerScriptEntries(tokens) {
  const out = [];
  for (let j = 0; j < tokens.length; j++) {
    const base = String(tokens[j] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    if (base !== "start-process" && base !== "saps" && base !== "start") continue;
    let target = "";
    let inArgList = false;
    const argParts = [];
    const positionalArgs = [];
    for (let k = j + 1; k < tokens.length; k++) {
      const t = String(tokens[k] ?? "");
      const tl = t.toLowerCase();
      if (tl.startsWith("-")) {
        const flag = tl.split(":")[0];
        const attached = tl.includes(":") ? t.slice(t.indexOf(":") + 1).replace(/^["']|["']$/g, "") : "";
        const canon = resolveStartProcessParam(flag);
        if (canon === "argumentlist") {
          if (attached) { argParts.push(attached); inArgList = false; }
          else inArgList = true;
          continue;
        }
        if (canon === "filepath") {
          inArgList = false;
          if (attached) target = attached;
          else if (k + 1 < tokens.length) target = String(tokens[++k] ?? "");
          continue;
        }
        if (canon && SP_SWITCH_SET.has(canon)) { inArgList = false; continue; }
        if (canon) {
          inArgList = false;
          if (!attached && k + 1 < tokens.length) k++;
          continue;
        }
        // 数组/括号内的参数旗标（如 '-Command'、'-NoProfile'）经 token 化后仍以 - 开头且不属于外层参数：留在 ArgumentList 载荷。
        // 位置/引号载荷 tokenize 后引号被剥，`'-Command ni ...'` 同样以 - 开头且已确定 target 时按载荷保留，避免被丢弃漏检。
        if (inArgList || target) argParts.push(t);
        continue;
      }
      if (inArgList) {
        // -ArgumentList 在前、位置参数 target 在后（如 -ArgumentList '-Command ...' pwsh）：非首个载荷元素且为 shell 二进制时归属 FilePath。
        if (!target && argParts.length > 0 && SHELL_BIN_RE.test(t)) { target = t; inArgList = false; }
        else argParts.push(t);
        continue;
      }
      if (!target) target = t;
      else positionalArgs.push(t);
    }
    if (!target || !SHELL_BIN_RE.test(target)) continue;
    const args = positionalArgs.concat(argParts);
    const payload = normalizeStartProcessPayload(args);
    if (!payload) continue;
    const isPs = PS_BIN_RE.test(target);
    const isCmd = CMD_BIN_RE.test(target);
    out.push({ script: `${target} ${payload}`, posix: !isPs && !isCmd });
  }
  return out;
}

// PowerShell -ArgumentList 可写成数组 @('a','b') 或括号表达式 ('a b')：仅剥掉包裹整个载荷的外层 @(/括号，
// 顶层逗号还原为空格；载荷内的 $()/Write-Output (...) 括号必须保留（旧全局去括号会把子脚本拆散致 ni 命令位漏检）。
function normalizeStartProcessPayload(args) {
  let s = args.join(" ").trim();
  for (let guard = 0; guard < 4 && s; guard++) {
    const atArr = s.startsWith("@(");
    const plainParen = !atArr && s.startsWith("(") && !s.startsWith("$(");
    if (!atArr && !plainParen) break;
    const openIdx = atArr ? 1 : 0;
    let depth = 0;
    let quote = "";
    let closesAtEnd = false;
    for (let i = openIdx; i < s.length; i++) {
      const ch = s[i];
      if (quote) {
        if (ch === "\\") { i++; continue; }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) { closesAtEnd = i === s.length - 1; break; }
      }
    }
    if (!closesAtEnd) break;
    s = s.slice(openIdx + 1, -1).trim();
  }
  let out = "";
  let depth = 0;
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (ch === "\\") { if (i + 1 < s.length) out += s[++i]; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) { out += " "; continue; }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

// eval 把参数拼接成脚本再次执行：token 化引号被剥后 payload 仍须递归按 shell 词法检查。
function evalInnerScriptEntries(tokens, posix) {
  const { cmdIndex } = findGitCommandIndex(tokens);
  const base = String(tokens[cmdIndex] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
  if (base !== "eval") return [];
  const script = tokens.slice(cmdIndex + 1).join(" ").trim();
  return script ? [{ script, posix }] : [];
}

// git 必须位于命令位（行首，或 sudo/env/command 等前置 wrapper / VAR=val 赋值之后）：
// 既消除 `echo git push` 把参数文本误判为 git 子命令，也防 `sudo -u git git push` 把用户名 git 当成 git 二进制。
const WRAPPER_VALUE_FLAGS = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-c", "--user"]),
  doas: new Set(["-u"]),
  env: new Set(["-u", "--unset", "-c", "-C", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  command: new Set(),
  nohup: new Set(),
  exec: new Set(["-a"]),
  setsid: new Set(),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  xargs: new Set(["-n", "--max-args", "-I", "--replace", "-P", "--max-procs", "-L", "--max-lines", "-d", "--delimiter", "-a", "--arg-file"]),
};

function findGitCommandIndex(tokens) {
  const max = tokens.length;
  const assignIdx = [];
  let i = 0;
  while (i < max) {
    const t = String(tokens[i] ?? "");
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { assignIdx.push(i); i++; continue; }
    const base = t.replace(/^.*[\\/]/, "").toLowerCase();
    const vflags = Object.prototype.hasOwnProperty.call(WRAPPER_VALUE_FLAGS, base) ? WRAPPER_VALUE_FLAGS[base] : null;
    if (!vflags) break;
    i++;
    while (i < max && String(tokens[i]).startsWith("-")) {
      const rawF = String(tokens[i]);
      if (rawF === "--") { i++; break; }
      const fl = rawF.toLowerCase();
      // env 短带值簇（-u/-c/-C，大小写敏感：-C 是 chdir、-c 是 argv0）：簇尾吞下一 token，簇内余下为附着值（不吞下一 token）。
      if (base === "env" && !fl.includes("=") && !rawF.startsWith("--") && /^-[A-Za-z]+$/.test(rawF)) {
        let consumed = 0;
        for (let c = 1; c < rawF.length; c++) {
          const ch = rawF[c];
          if (ch === "u" || ch === "c" || ch === "C") { consumed = c === rawF.length - 1 ? 2 : 1; break; }
        }
        i += consumed || 1;
        continue;
      }
      // 短旗标大小写精确匹配（xargs 的 -I/-P/-L 大写带值，原转小写后与表内大写项永不相等而漏跳值，致 xargs -P 4 git push 漏检）；
      // env 长选项额外支持唯一前缀（--un/--ch 等，复用 envLongTakesValue）。
      if (!fl.includes("=") && (vflags.has(rawF) || (base === "env" && envLongTakesValue(fl)))) i += 2;
      else i++;
    }
    if (base === "timeout" && i < max && !String(tokens[i]).startsWith("-")) i++; // timeout 的首个非旗标参数是时长
  }
  return { index: i < max && GIT_CMD_RE.test(String(tokens[i])) ? i : -1, assignIdx, cmdIndex: i };
}

function parseGitInvocation(tokens) {
  const { index: gi, assignIdx } = findGitCommandIndex(tokens);
  if (gi < 0) return null;
  let k = gi + 1;
  while (k < tokens.length) {
    const t = tokens[k];
    if (t === "--") { k++; break; }
    if (t.startsWith("-") && t.length > 1) {
      if (t.includes("=")) { k++; continue; }
      if (/^-(?:c|C).+/.test(t)) { k++; continue; } // -Cdir / -ckey=val 粘连值
      if (GIT_VALUE_FLAGS.has(t.toLowerCase())) { k += 2; continue; } // -C 与 -c 共用 lower-case 值旗标项 "-c"
      k++;
      continue;
    }
    break;
  }
  const sub = String(tokens[k] ?? "").toLowerCase();
  if (!sub || sub.startsWith("-")) return null;
  return { sub, args: tokens.slice(k + 1), globals: tokens.slice(gi + 1, k), gitIndex: gi, subIndex: k, assignIdx };
}

// 可注入命令执行/劫持流量的 git 配置键（2026-12-27 查漏补缺）：
// `git config core.hooksPath <dir>` / `core.sshCommand` / `core.pager` / `core.editor` /
// `core.fsmonitor` / `core.askpass` / `core.gitProxy` / `credential.helper` / `diff.external` /
// `sequence.editor`（git rebase -i 调起编辑器执行命令）/ `gpg.program`（含 gpg.ssh.program / gpg.x509.program，签名时执行）
// 写入后，后续任意 commit/rebase/log/diff/fetch 都会执行攻击者控制的命令或把流量导向外部；
// `git -c <key>=<val> <cmd>` 与 `--config-env=<key>=ENV` 的单次注入同效。
// 已知边界（未纳入，避免误伤 git-lfs / difftool / mergetool 正常配置）：
// filter.<driver>.clean|smudge、diff.<driver>.textconv、merge.<driver>.driver 同样可执行命令。
const GIT_EXEC_CFG_RE = /^(?:core\.(?:hookspath|sshcommand|gitproxy|editor|pager|fsmonitor|askpass)|credential\.helper|diff\.external|sequence\.editor|gpg\.(?:[\w-]+\.)?program|include\.path|includeif\..+\.path)$/i;
// gc 立即过期类配置键（2026-12-27 第 7 轮探针实证，git 2.49）：`-c gc.pruneExpire=now gc` 立即删除不可达
// 对象；`-c gc.reflogExpire=now gc` / `gc.reflogExpireUnreachable=now` 清空 reflog（悬空提交失去恢复路径）；
// `git config gc.pruneExpire now` 持久化后下一次 gc 同样生效。`gc.cruftExpire=now` 探针未见对象丢失，故不纳入。
const GIT_PRUNE_CFG_RE = /^gc\.(?:pruneExpire|reflogExpire|reflogExpireUnreachable)$/i;
const EXPIRE_NOW_VAL_RE = /^(?:now|all)$/i;
// protocol 传输策略：ext:: 远程助手可执行任意命令（探针：默认 never 被拒；显式 always/user 即执行）。
const GIT_PROTO_CFG_RE = /^protocol\.(?:allow|ext\.allow)$/i;
// alias 可把危险子命令改名为未受检子命令（`git config alias.p push` 后 `git p` 即真实推送；
// `alias.x '!sh -c "git push"'` 更是任意命令执行），故按值判定危险别名。
const GIT_DANGEROUS_SUBS = new Set([
  "push", "send-pack", "send-email", "reset", "clean", "checkout", "switch", "restore", "branch", "tag",
  "stash", "remote", "rm", "worktree", "submodule", "reflog", "update-ref", "gc", "prune", "config",
]);
const GIT_ENV_EXEC_RE = /^(?:GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|GIT_EXEC_PATH|GIT_PROXY_COMMAND|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_EXTERNAL_DIFF|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/i;
const GIT_ENV_CFG_FILE_RE = /^GIT_CONFIG_(?:GLOBAL|SYSTEM)$/i;
const NULL_DEV_RE = /^(?:\/dev\/null|nul|\\\\\.\\nul)$/i;

function gitEnvInjectionReason(tokens, inv) {
  const list = Array.isArray(tokens) ? tokens : [];
  const idxs = Array.isArray(inv?.assignIdx) ? inv.assignIdx : [];
  for (const i of idxs) {
    const t = String(list[i] ?? "");
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq);
    const val = t.slice(eq + 1);
    if (GIT_ENV_EXEC_RE.test(key) || (GIT_ENV_CFG_FILE_RE.test(key) && !NULL_DEV_RE.test(val))) {
      return `环境变量 ${key} 注入可执行配置/凭据/命令路径（与 git config / -c 注入同效）`;
    }
  }
  return null;
}

// shell 状态形态的环境变量设置（2026-12-27 第 7 轮探针实证：`cmd /c "set GIT_EDITOR=EVILMARK && git var
// GIT_EDITOR"` 输出 EVILMARK，即前段的 set/export 会作用于同一次调用里的后续 git）。原实现只扫 git 命令
// 之前的裸赋值（assignIdx），`set KEY=val && git …`/`export KEY=val; git …`/`$env:KEY='val'; git …` 全部穿透。
const ENV_SET_HEADS = new Set(["set", "export", "setenv", "setx", "env"]);
// 头部形态的选项 token（`setx /M KEY value`、`export -n KEY=val`、`env -u NAME VAR=val`、
// `env --ignore-environment VAR=val`）：不能当键解析。复审必修：长选项（`--xxx`）原先不被识别，
// 导致 `env --ignore-environment GIT_EDITOR=x git push` 的赋值位漏检。
const ENV_OPT_RE = /^(?:--?|\/)[A-Za-z]/;
// 带值选项按 head 区分（cmd `set /p KEY=val` 的 /p 是开关不带值；env 的 -u/--unset/-C/--chdir/--argv0 带值）：
// 连同其值一起跳过
const ENV_OPT_VALUE_BY_HEAD = {
  setx: new Set(["/s", "/u", "/p"]),
  // env 必带值选项（可附着 `-uNAME`/`--unset=NAME`，也可独立 `-u NAME`）；`--block-signal`/`--default-signal`/
  // `--ignore-signal` 只接受附着值（探针：`env --block-signal TERM -S'…'` 中 TERM 变成命令名），故不入此表。
  env: new Set(["-u", "--unset", "-c", "--chdir", "--argv0"]),
};
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// `Env:KEY` / `Env:\KEY`（PSDrive 形态）/`$env:KEY` 三种作用域前缀
const ENV_SCOPE_RE = /^(?:\$env:|Env:[\\/]?)([A-Za-z_][A-Za-z0-9_]*)(?:=([\s\S]*))?$/i;
// Set-Item/New-Item（含别名 si/ni）的 Env: 作用域写入（`Set-Item Env:GIT_EDITOR evil`、
// `Set-Item Env:\GIT_EDITOR x`、`Set-Item -Path Env:GIT_ASKPASS -Value x`）
const ENV_SCOPE_HEADS = new Set(["set-item", "new-item", "si", "ni"]);
// 去外层引号（`si "Env:\GIT_EDITOR" evil` / `set "GIT_EDITOR=x"` 若 tokenizer 保留引号会漏检）
const unquote = (s) => String(s ?? "").replace(/^["']([\s\S]*)["']$/, "$1");

// env 选项区扫描（2026-12-27 第 5/6 次复审 + 探针 18/19/20 实证）：
// ① GNU env 在**首个非选项 token**（赋值或命令）处停止选项解析 —— `env FOO=1 -S'…'` 的 `-S` 变成赋值/命令名
//    （探针 19：exit 0 打印环境 / exit 127 `'-S': No such file`），终止符 `--` 与 `-` 之后同样不再解析
//    （探针 20 A1/A2/A3：`-` 后 `-S`/`-u`/`-i` 均被当命令名，exit 0 打印环境或 `'-u': No such file`）。
//    故只扫描选项区，且**选项区之后不再做 -S 扫描**（既避免误拦子命令参数 `env -i git status --short`，
//    也避免误拦已实证不执行的 `env FOO=1 -S git status` / `env -- -S'…'`）。
// ② 选项区必须按带值头语义跳值，否则 `-uSSH_AUTH_SOCK`（unset 变量，探针实证输出 vi）会被误判为 `-S`，
//    而 `-u FOO -S'…'` / `--unset FOO -S'…'` / `--unset=FOO -S'…'`（探针实证均真实执行注入）会漏检。
// ③ 长带值头必须按**唯一前缀**匹配：探针 20 实证 `--u`/`--un`/`--uns`/`--unse`/`--unset` 与
//    `--c`/`--ch`/`--chd`/`--chdi`/`--chdir` 全部被 GNU env 接受并吞掉后一 token（其后的 `-S` 仍被执行）；
//    `--i` 歧义被 env 拒绝（exit 125），故前缀匹配不会误跳无值选项。
// ④ `--split-string` 是唯一 `--s*` 长选项（探针 `env --help`），GNU 接受唯一缩写 `--s`/`--sp`/`--spl`；
//    短选项 `-S` 可出现在合写簇任意位置（`-iS`/`-0S`/`-vS`，探针 `-vS` 真实执行）。
// ⑤ 大小写按 fail-closed 归一（探针：GNU env 拒绝 `--SPLIT-STRING`，属有意过拦无效命令）。
const ENV_SPLIT_REASON = "env -S/--split-string 拆分字符串可携带任意前置赋值与命令（护栏无法静态解析，fail-closed）";
const ENV_LONG_VALUE_HEADS = ["--unset", "--chdir", "--argv0"];

// 长选项是否吞掉后一 token（唯一前缀匹配；`--` 本身不算）
function envLongTakesValue(head) {
  const h = String(head ?? "").toLowerCase();
  if (!h.startsWith("--") || h.length < 3) return false;
  return ENV_LONG_VALUE_HEADS.some((name) => name.startsWith(h));
}

function envScanOptions(list, start) {
  const norm = (s) => String(s ?? "").replace(/['"]/g, ""); // 引号内联归一（`--'sp'='…'`）
  let i = start;
  let assignStart = start;
  let cmdIndex = -1;
  // ① 选项区：至首个非选项 token 或终止符为止
  while (i < list.length) {
    const o = norm(list[i]);
    if (o === "--" || o === "-") { i++; break; } // 终止符：其后不再有 env 选项（探针 20 A1/A2/A3）
    if (o.startsWith("--")) {
      if (/^--s/i.test(o)) return { reason: ENV_SPLIT_REASON, cmdIndex, assignStart };
      const eq = o.indexOf("=");
      const head = eq > 0 ? o.slice(0, eq) : o;
      i += eq > 0 ? 1 : envLongTakesValue(head) ? 2 : 1;
      continue;
    }
    if (o.startsWith("-")) {
      let takeNext = false;
      for (let c = 1; c < o.length; c++) {
        const ch = o[c].toLowerCase();
        if (ch === "s") return { reason: ENV_SPLIT_REASON, cmdIndex, assignStart }; // -S（含合写与附着值）
        if (ch === "u" || ch === "c") { // 带值短头：余下为附着值；无附着值则下一 token 为其值
          if (c === o.length - 1) takeNext = true;
          break;
        }
      }
      i += takeNext ? 2 : 1;
      continue;
    }
    break; // 首个非选项 token：选项区结束
  }
  // ② 赋值区：跳过 NAME=VALUE，定位命令位（供嵌套 env 递归与注入判定）；命令位之后的子命令参数不再检查
  assignStart = i;
  while (i < list.length) {
    if (ENV_ASSIGN_RE.test(norm(list[i]))) { i++; continue; }
    cmdIndex = i;
    break;
  }
  return { reason: null, cmdIndex, assignStart };
}

function envSetReason(tokens) {
  const raw = Array.isArray(tokens) ? tokens : [];
  // PowerShell 调用运算符（`& C:\...\setx.exe GIT_EDITOR x`）与点源（`.`）前置时剥离后再判 head
  const list = raw.length && (raw[0] === "&" || raw[0] === ".") ? raw.slice(1) : raw;
  if (!list.length) return null;
  const pairs = [];
  // 2026-12-27 审查必修：去掉路径与可执行扩展名（`C:\Windows\System32\setx.exe GIT_EDITOR evil` 原得到
  // head=setx.exe 不入集合而漏放）
  const head = unquote(list[0])
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|com|cmd|bat|ps1)$/i, "")
    .toLowerCase();
  if (head === "env") {
    // 复审必修：`env -S/--split-string` 会把字符串拆成 argv 并执行，可携带任意前置赋值与命令，
    // 护栏无法静态解析其内容 → fail-closed 直接拦。仅扫描**选项区**（探针实证首个非选项 token / 终止符之后
    // env 不再解析选项），并对嵌套 `env env … -S'…'` **无层数上限**递归深入（第 6 次复审必修：原 `depth < 4`
    // 使 5 层嵌套 `env env env env env -S'…'` 静态可证漏放，探针 20 D2 实证内层 env 真实执行 -S）。
    // 同时按层收集赋值区（选项区之后、命令位之前）的 NAME=VALUE，纳入注入判定。
    let start = 1;
    while (start < list.length) {
      const { reason, cmdIndex, assignStart } = envScanOptions(list, start);
      if (reason) return reason;
      const end = cmdIndex < 0 ? list.length : cmdIndex;
      for (let k = assignStart; k < end; k++) {
        const m = ENV_ASSIGN_RE.exec(unquote(list[k]));
        if (m) pairs.push([m[1], m[2]]);
      }
      if (cmdIndex < 0) break;
      const cmdHead = unquote(list[cmdIndex])
        .replace(/^.*[\\/]/, "")
        .replace(/\.(?:exe|com|cmd|bat|ps1)$/i, "")
        .toLowerCase();
      if (cmdHead !== "env") break;
      start = cmdIndex + 1; // 严格前进（cmdIndex >= start），循环必然终止
    }
  }
  let sawValueOpt = false;
  if (ENV_SET_HEADS.has(head) && head !== "env") {
    // 头部形态：跳过选项后收集「全部连续 NAME=VALUE」（2026-12-27 审查必修②：`export FOO=1 GIT_EDITOR=x`
    // 原实现只取首个赋值即 break 造成漏放），再兼容 `setx KEY value` 的空格形态。
    // env 走上方专用解析（选项区/赋值区/嵌套递归），此处排除以免 `--un GIT_EDITOR x` 这类
    // 「长前缀带值头 + 值位」被空格形态误判成 `KEY value` 注入。
    const valueOpts = ENV_OPT_VALUE_BY_HEAD[head] ?? new Set();
    let i = 1;
    while (i < list.length && ENV_OPT_RE.test(unquote(list[i]))) {
      if (valueOpts.has(unquote(list[i]).toLowerCase())) sawValueOpt = true;
      i += valueOpts.has(unquote(list[i]).toLowerCase()) ? 2 : 1;
    }
    while (i < list.length) {
      const t = unquote(list[i]);
      const m = ENV_ASSIGN_RE.exec(t);
      if (m) { pairs.push([m[1], m[2]]); i++; continue; }
      if (ENV_NAME_RE.test(t) && i + 1 < list.length) pairs.push([t, unquote(list[i + 1])]);
      break;
    }
  }
  if (head === "setx" && sawValueOpt) {
    // 复审建议：setx 的 `/p [<password>]` 值可选，按带值跳过会吞掉变量位（`setx /u u /p GIT_EDITOR evil`，
    // 探针实证该形态 `ERROR: Invalid syntax` 即 `/p` 吞掉了后一 token）；故**仅在本次调用出现过带值选项时**
    // 对全部 token 补一次「裸危险键名」扫描（fail-closed；仅扫 GIT_ENV_EXEC_RE，避免误拦
    // `setx GIT_CONFIG_GLOBAL /dev/null`，也避免误拦无选项的 `setx SAFE GIT_EDITOR`）。
    for (let k = 1; k < list.length; k++) {
      const bare = unquote(list[k]);
      if (ENV_NAME_RE.test(bare) && GIT_ENV_EXEC_RE.test(bare)) pairs.push([bare, ""]);
    }
  }
  if (ENV_SCOPE_HEADS.has(head)) {
    // 全 token 扫描（head 已限定为 Set-Item/New-Item，误伤面小）：长公共参数会把 Env:KEY 推后超过前 5 位
    for (let i = 1; i < list.length; i++) {
      const m = ENV_SCOPE_RE.exec(unquote(list[i]));
      if (m) pairs.push([m[1], m[2] ?? unquote(list[i + 1])]);
    }
  }
  // 裸赋值前缀：连续扫描（不止 list[0]）——`A=1 GIT_SSH_COMMAND=x git push` / `A=1 GIT_EDITOR=x echo hi`
  for (let i = 0; i < list.length; i++) {
    const m = ENV_ASSIGN_RE.exec(unquote(list[i]));
    if (!m) break;
    pairs.push([m[1], m[2]]);
  }
  // $env:KEY / Env:KEY 只认命令位及其之前的赋值区：`echo $env:GIT_EDITOR=x` 这类参数文本不拦
  const { cmdIndex } = findGitCommandIndex(list);
  for (let i = 0; i <= cmdIndex && i < list.length; i++) {
    const m = ENV_SCOPE_RE.exec(unquote(list[i]));
    if (m) pairs.push([m[1], m[2] ?? unquote(list[i + 1])]);
  }
  for (const [key, val] of pairs) {
    if (GIT_ENV_EXEC_RE.test(key)) {
      return `环境变量 ${key} 注入可执行配置/凭据/命令路径（set/export/$env: 状态形态，与 git config / -c 注入同效）`;
    }
    if (GIT_ENV_CFG_FILE_RE.test(key) && !NULL_DEV_RE.test(String(val ?? "").trim())) {
      return `环境变量 ${key} 指向外部配置文件（set/export/$env: 状态形态，可注入 hooksPath 等可执行配置）`;
    }
  }
  return null;
}

// robocopy /MIR 或 /PURGE：镜像/清除同步会删除目标目录中源端不存在的文件（2026-12-27 第 7 轮探针实证：
// /MIR 与 /E /PURGE 两种形态下 dst 中 extra.txt 均被删除，/E 对照组保留）。静态 permission 无 robocopy
// 规则，--auto 下 ask 等同 allow。只认命令位（wrapper/赋值之后）的 robocopy，`echo robocopy /MIR` 不误拦。
// 第 8 轮探针实证：robocopy 同时接受单横线开关 `robocopy src dst -MIR` / `-PURGE`（exit 2 成功且真实删除目标 extra 文件）。
function robocopyMirrorReason(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  if (!list.length) return null;
  const { cmdIndex } = findGitCommandIndex(list);
  const base = String(list[cmdIndex] ?? "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|com|cmd|bat)$/i, "")
    .toLowerCase();
  if (base !== "robocopy") return null;
  for (let k = cmdIndex + 1; k < list.length; k++) {
    if (/^[-/](?:mir|purge)$/i.test(String(list[k] ?? ""))) {
      return "robocopy /MIR 或 /PURGE 会删除目标目录中源端不存在的文件（不可逆）";
    }
  }
  return null;
}

// git parse-options 接受「唯一前缀缩写」（2026-12-27 探针：`git config --get-al user.name` exit 0；
// 全局 `--config-e`/`--config-en` 被 git 拒绝 exit 129）。故危险长旗标必须按前缀匹配，否则
// `--forc`/`--pru=now`/`--cruft-exp=now`/`--rem` 等缩写形态可绕过；歧义缩写时 git 自身 exit 129 拒绝，
// 前缀匹配只对 git 可解析的唯一缩写生效，不会产生实际误放。
// 危险旗标用 1 字符下限（fail-closed，覆盖 `--pru`/`--st`/`--d` 等短唯一前缀；歧义缩写 git 自身 exit 129 拒绝）；
// 放行/保留类旗标（dry-run/cached/staged/keep-*）用 4 字符下限，避免扩大放行面。
const LONG_FLAG_MIN_DANGEROUS = 1;
const LONG_FLAG_MIN_ALLOW = 4;

function longFlagMatches(token, name, minLen = LONG_FLAG_MIN_DANGEROUS) {
  const t = String(token ?? "").toLowerCase();
  if (!t.startsWith("--")) return false;
  const flagPart = t.slice(2).split("=")[0];
  if (!flagPart) return false;
  if (flagPart === name) return true;
  return flagPart.length >= minLen && name.startsWith(flagPart);
}

function hasExpireNowArg(args, flag) {
  const name = String(flag ?? "").replace(/^--/, "").toLowerCase();
  for (let i = 0; i < args.length; i++) {
    const s = String(args[i] ?? "").toLowerCase();
    if (s === "--") break; // `--` 之后是路径/字面值，不再当旗标
    if (!s.startsWith("--")) continue;
    const eq = s.indexOf("=");
    const flagPart = eq > 0 ? s.slice(2, eq) : s.slice(2);
    const matched = flagPart === name || (flagPart.length >= LONG_FLAG_MIN_DANGEROUS && name.startsWith(flagPart));
    if (!matched) continue;
    const v = eq > 0 ? s.slice(eq + 1) : String(args[i + 1] ?? "").toLowerCase();
    if (v === "now" || v === "all") return true;
  }
  return false;
}
// 前导只读动作：读不构成注入。`--get*` 全族只读（git 接受唯一前缀缩写，2026-12-27 探针：
// `git config --get-al user.name` exit 0），`--list`/`-l` 同为只读；`--get-urlmatch` 亦为纯查询
// （探针：`git config --get-urlmatch core.sshCommand URL` exit 1 且配置零写入）。
const GIT_CFG_READONLY_FLAGS = /^(?:--get[a-z-]*(?:=.*)?|--list|-l)$/i;
// 删除/改名类动作：会移除或迁移既有配置（`git config --unset core.hooksPath` 可解除已部署的安全钩子；
// `--rename-section foo core` 可把 `foo.hooksPath` 迁成 `core.hooksPath`）。
// 2026-12-27 审查必修：原把 `--unset/--unset-all` 归入只读短路，导致删除可执行类配置键不被拦；
// 复审必修：前缀须覆盖更短唯一前缀（`--rem`/`--ren`，探针实证 `--remove-sect core` 生效），
// 且 rename 必须同时检查新段名。歧义缩写（如 `--uns`/`--re`）git 自身 exit 129 拒绝，无误放风险。
const GIT_CFG_DELETE_FLAGS = /^--(?:uns|rem|ren)/i;

function aliasValueIsDangerous(v) {
  const s = String(v ?? "").trim();
  if (!s) return false;
  if (s.startsWith("!")) return true; // shell alias：可执行任意命令
  const firstRaw = s.split(/\s+/)[0];
  // 旗标前置 alias（2026-12-27 第 7 轮探针实证：`git config alias.x '-c core.editor=EVILALIAS var GIT_EDITOR'`
  // 后 `git x` 实际输出 EVILALIAS）：展开后等价 `git -c … <sub>`，可绕过本层对全局注入与危险子命令的检查。
  if (firstRaw.startsWith("-")) return true;
  const first = firstRaw.toLowerCase().replace(/^.*[\\/]/, "");
  return GIT_DANGEROUS_SUBS.has(first);
}

// 通用 shell 段/wrapper 内嵌脚本/$() 子脚本遍历（与 blockAutoWalk 同用 scanShell + tokenizeSegment + shellInnerScriptEntries）：
// visit(tokens) 返回非空字符串（拦截原因）即短路返回；遍历完未命中返回 null。超深嵌套不展开（由 C1 层处理深嵌套策略）。
// posix 标记当前脚本所属 shell 词法：win32 顶层默认 PowerShell（false），POSIX sh 段头与其 -c 内嵌脚本传 true 并逐层继承。
// Start-Process -ArgumentList 可写数组 @('a','b') 或括号表达式 ('a b')；通用 scanShell 在括号处切段会把载荷散出本段。
// 这里只按引号外命令分隔符（; & | { } 换行）切原始命令块并做 token 化，专供 Start-Process 载荷提取，不改变 visit 的段语义。
function startProcessTokenGroups(cmd, posix) {
  const raw0 = String(cmd ?? "");
  if (!/\b(?:start-process|saps|start)\b/i.test(raw0)) return [];
  const raw = posix ? raw0.replace(/\\\r?\n/g, "") : raw0.replace(/`\r?\n/g, "");
  const groups = [];
  let cur = "";
  let quote = "";
  const flush = () => {
    const seg = cur.trim();
    cur = "";
    if (!seg || !/\b(?:start-process|saps|start)\b/i.test(seg)) return;
    const tokens = tokenizeSegment(seg, posix || POSIX_SHELL_HEAD_RE.test(seg));
    if (!tokens.length) return;
    const { cmdIndex } = findGitCommandIndex(tokens);
    const head = String(tokens[cmdIndex] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    if (head === "start-process" || head === "saps" || head === "start") groups.push(tokens);
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") { cur += ch; if (ch === "'") quote = ""; continue; }
    if (quote === '"') {
      if (posix && ch === "\\" && i + 1 < raw.length) { cur += ch + raw[i + 1]; i++; continue; }
      if (!posix && process.platform === "win32" && ch === "`" && i + 1 < raw.length) { cur += ch + raw[i + 1]; i++; continue; }
      cur += ch;
      if (ch === '"') quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "{" || ch === "}" || ch === "\r" || ch === "\n") { flush(); continue; }
    cur += ch;
  }
  flush();
  return groups;
}

function forEachShellTokens(cmd, visit, depth = 0, posix = process.platform !== "win32") {
  if (depth > 8) return null;
  const { segments, subscripts } = scanShell(String(cmd ?? ""), posix);
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg, posix || POSIX_SHELL_HEAD_RE.test(seg));
    if (!tokens.length) continue;
    const r = visit(tokens);
    if (r) return r;
    for (const e of shellInnerScriptEntries(tokens)) {
      const rr = forEachShellTokens(e.script, visit, depth + 1, e.posix);
      if (rr) return rr;
    }
    for (const e of evalInnerScriptEntries(tokens, posix)) {
      const rr = forEachShellTokens(e.script, visit, depth + 1, e.posix);
      if (rr) return rr;
    }
  }
  for (const tokens of startProcessTokenGroups(cmd, posix)) {
    for (const e of startProcessInnerScriptEntries(tokens)) {
      const rr = forEachShellTokens(e.script, visit, depth + 1, e.posix);
      if (rr) return rr;
    }
  }
  for (const sub of subscripts) {
    const rr = forEachShellTokens(sub, visit, depth + 1, posix);
    if (rr) return rr;
  }
  return null;
}

// clean 单次顺序选项状态扫描（2026-12-27 手动复审两轮必修）：
// 1) 屏蔽带值选项（-e / --exclude 及前缀）的值 token 与簇内附着值——`git clean -f -e --dry-run` 把 `--dry-run` 吞作排除模式，
//    探针实证 exit 0 真删文件（`-e --` 消费 `--` 后后续 `--dry-run` 仍被 git 当旗标，与下方 i++ 跳过单 token 行为一致已实测）；
// 2) 按出现顺序更新布尔状态（后旗标覆盖先旗标）：`--no-dry-run`/`--no-interactive` 关闭预演/交互（探针实证
//    `-n --no-dry-run -f` 与 `-i --no-interactive -f` 均真删，`--no-dry-run -n -f` 恢复预演）；
// 3) git OPT_BOOL 拒绝 `=值`（探针实证 `--dry-run=false`/`=0` 均 exit 129 不执行），故 `=值` 形式不放行（fail-closed 不删即安全）。
function cleanProtectionState(args) {
  let dryRun = false, interactive = false;
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] ?? "");
    if (raw === "--") break;
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=");
      const namePart = raw.slice(2, eq > 0 ? eq : undefined).toLowerCase();
      if (!namePart) continue;
      if (namePart.startsWith("no-")) {
        // 关闭保护方向取 minLen=1 宽松前缀（覆盖 --no-dr/--no-in 等唯一否定缩写，宁可多拦不可漏拦）
        const rest = namePart.slice(3);
        if (eq < 0 && rest && "dry-run".startsWith(rest)) dryRun = false;
        else if (eq < 0 && rest && "interactive".startsWith(rest)) interactive = false;
        continue;
      }
      if ("exclude".startsWith(namePart)) {
        if (eq < 0) i++; // 下一 token 是排除模式值
        continue;
      }
      if (namePart === "dry-run" || (namePart.length >= LONG_FLAG_MIN_ALLOW && "dry-run".startsWith(namePart))) {
        dryRun = eq < 0;
        continue;
      }
      if (namePart === "interactive" || (namePart.length >= LONG_FLAG_MIN_DANGEROUS && "interactive".startsWith(namePart))) {
        interactive = eq < 0;
      }
      continue;
    }
    if (raw.startsWith("-") && raw.length > 1) {
      for (let c = 1; c < raw.length; c++) {
        const ch = raw[c];
        if (ch === "e") {
          if (c === raw.length - 1) i++; // 簇尾 -e：下一 token 是排除模式值
          break; // 簇内 -e<pat>：剩余字符均为模式值
        }
        if (!/[A-Za-z]/.test(ch)) break;
        if (ch === "n") dryRun = true;
        else if (ch === "i") interactive = true;
      }
    }
  }
  return { dryRun, interactive };
}

// rm 递归强删 token 判定（替代原裸正则多旗标/尾旗标漏检：rm -rfv / rm -v -rf / rm -r -fv）：
// 与原裸短语口径一致不限于命令位（保留 find -exec rm / docker exec rm 覆盖），扫描每个独立 `rm` token 之后 `--` 之前的旗标；
// r/R 记递归、f/F 记强制（兼容原 `/i` 下 `rm -R -F` 用例），长选项支持 --recursive/--force 及唯一前缀；引号整词 "rm -rf" 是单 token 不误伤。
function rmRecursiveForceInTokens(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  for (let i = 0; i < list.length; i++) {
    if (String(list[i] ?? "").toLowerCase() !== "rm") continue;
    let rec = false, force = false;
    for (let k = i + 1; k < list.length; k++) {
      const t = String(list[k] ?? "");
      if (t === "--") break;
      if (!t.startsWith("-") || t.length < 2) continue;
      if (t.startsWith("--")) {
        const name = t.slice(2).toLowerCase().split("=")[0];
        if (name && "recursive".startsWith(name)) rec = true;
        else if (name && "force".startsWith(name)) force = true;
        continue;
      }
      for (let c = 1; c < t.length; c++) {
        const ch = t[c].toLowerCase();
        if (!/[a-z]/.test(ch)) break;
        if (ch === "r") rec = true;
        else if (ch === "f") force = true;
      }
    }
    if (rec && force) return "rm -rf";
  }
  return null;
}

// PowerShell Remove-Item 及内置别名（PS 5.1 Get-Alias 实测 del/erase/rd/ri/rm/rmdir）的唯一前缀参数：
// PS 5.1 参数元数据实测 -r 唯一匹配 -Recurse，-fo 起唯一匹配 -Force（-f 与 -Filter 歧义会被 PS 拒绝，故 force 前缀下限 2）。
// 按命令位锚定（含管道右段经 forEachShellTokens 切分后的命令位），仅认单横线 `-` 参数（cmd 的 /s /q 由 DENY_BASH 专门规则处理）。
const PS_REMOVE_HEADS = new Set(["remove-item", "del", "erase", "rd", "ri", "rm", "rmdir"]);
function psRemoveItemRecurseForceInTokens(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  if (!list.length) return null;
  const { cmdIndex } = findGitCommandIndex(list);
  const base = String(list[cmdIndex] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
  if (!PS_REMOVE_HEADS.has(base)) return null;
  let rec = false, force = false;
  for (let i = cmdIndex + 1; i < list.length; i++) {
    const raw = String(list[i] ?? "");
    if (!raw.startsWith("-") || raw.startsWith("--") || raw.length < 2) continue;
    const name = raw.slice(1).split(":")[0].toLowerCase();
    if (name && "recurse".startsWith(name)) rec = true;
    if (name.length >= 2 && "force".startsWith(name)) force = true;
  }
  return rec && force ? "Remove-Item -Recurse -Force" : null;
}

function gitWorktreeTokensBlockReason(tokens, inherited = null, seen = null, budget = null) {
  const inv = parseGitInvocation(tokens);
  if (!inv) return null;
  const args = inv.args;
  if (inv.sub === "reset") {
    // reset 位置参数不终止 parse-options（`git reset HEAD --hard` 实证硬重置）；`--pathspec-from-file --hard` 会把 --hard 当文件名
    // （git 因打不开该文件名 exit 非零），此处 hasLongFlag 仍拦属安全方向 fail-closed，无真实误放。
    return hasLongFlag(args, "hard") ? "git reset --hard 丢弃工作区改动（含 --h/--ha/--har 前缀缩写及位置参数混排）" : null;
  }
  if (inv.sub === "clean") {
    const { dryRun, interactive } = cleanProtectionState(args);
    if (dryRun || interactive) return null;
    return "git clean 删除未跟踪文件/目录（含 requireForce=false 裸调用与 -x 等选择器；--dry-run/-n 预演除外）";
  }
  // 一次性 -c alias 展开（探针实证：`git -c alias.r=reset r --hard`、`!git reset` + `--hard` 以及 `!` 内子 git 继承外层 -c 的
  // `git -c alias.s='!git r' -c alias.r='reset --hard' s`（git 经 GIT_CONFIG_PARAMETERS 传子进程）均真实还原脏文件）：
  // 1) 展开时把调用处原参数 inv.args 拼在别名值之后（git 语义即别名值 + 调用参数）；内建子命令优先于同名 alias（内建名不进此分支）；
  // 2) inherited 表示外层 `!` shell 别名子进程继承的别名表，本地 -c 覆盖同名键；seen 记录本次调用链已展开别名键：
  //    每次递归严格加入新别名键、键全集 ⊆ 整串命令出现的有限别名键集，故必在 ≤|键集| 步内终止（不设固定深度截断，杜绝第 N+1 级绕过）；
  //    命中重复键说明别名成环（普通别名 git 自身报 loop 不执行，而 `!git a` 自引用 shell 别名实测会无限 fork 子进程），统一 fail-closed 拦截。
  // 边界声明：--config-env 别名值来自环境变量、持久化两步 `git config alias` 属配置/环境注入面，由 C1 `--auto` 层覆盖，不在此展开。
  const globals = inv.globals;
  const aliases = new Map(inherited ?? []);
  for (let i = 0; i < globals.length; i++) {
    const t = String(globals[i] ?? "");
    let kv = null;
    if (t === "-c") { kv = String(globals[i + 1] ?? ""); i++; }
    else if (t.startsWith("-c") && t.length > 2) kv = t.slice(2);
    if (kv === null) continue;
    const eq = kv.indexOf("=");
    const key = (eq >= 0 ? kv.slice(0, eq) : kv).toLowerCase();
    if (key.startsWith("alias.") && key.length > 6) aliases.set(key.slice(6), eq >= 0 ? kv.slice(eq + 1) : "");
  }
  // inv.sub 在 parseGitInvocation 已 .toLowerCase()、key 亦 .toLowerCase()，与 git 别名大小写不敏感一致（实测 alias.FOO 用 FOO/foo 均执行）
  const av = aliases.get(inv.sub);
  if (av !== undefined && av.trim()) {
    if (seen && seen.has(inv.sub)) return `git -c alias.${inv.sub} 别名循环展开（fail-closed 拦截）`;
    // 共享工作量预算防 `!` 分支脚本扇出指数展开；耗尽时 fail-closed 拦截而非放行
    const b = budget ?? { left: 512 };
    if (b.left <= 0) return "git 别名展开总工作量预算耗尽（fail-closed 拦截）";
    b.left--;
    const nextSeen = new Set(seen ?? []);
    nextSeen.add(inv.sub);
    const body = av.trim();
    const why = body.startsWith("!")
      ? gitWorktreeConstantBlockReason(
          body.slice(1) + (args.length ? " " + args.map((a) => "'" + String(a).replace(/'/g, "'\\''") + "'").join(" ") : ""),
          aliases,
          nextSeen,
          b,
        )
      : gitWorktreeTokensBlockReason([tokens[inv.gitIndex], ...globals, ...tokenizeSegment(body), ...args], aliases, nextSeen, b);
    if (why) return `git -c alias.${inv.sub} 别名展开触发不可逆操作（${why}）`;
  }
  return null;
}

function gitWorktreeConstantBlockReason(cmd, inherited = null, seen = null, budget = null) {
  const b = budget ?? { left: 512 };
  return forEachShellTokens(cmd, (tokens) => gitWorktreeTokensBlockReason(tokens, inherited, seen, b));
}

// 包发布/撤回常时检查（替代原 DENY_BASH publish 正则，第 7 轮已要求覆盖 pnpm/yarn/bun；2026-12-31 补 unpublish）：
// npm nopt 实测真值表（10.9.9 `npm config list <flags>`）：
// - 只有精确小写 "false" 使 dry-run 变 false（`--dry-run=false`、`--dry-run false`；`--dry-run False`、`--dry-run 0` 均仍为 true 且不消费下一 token）；
// - `=` 附着值仅字面 "false" 为假（`=0`/`=off`/`=no` 实测均 dry-run=true）；
// - `--dry`/`--dry-r` 与 `--no-dry` 等唯一前缀缩写生效。
// 非 npm（pnpm/yarn/bun，本机未安装无法实测）采用保守口径：仅裸 `--dry-run` 或 `--dry-run=true` 视为预演，其余 `=值` 一律按非预演拦。
const PKG_BIN_RE = /^(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|exe|bat|ps1))?$/i;
const PKG_VALUE_FLAGS = new Set([
  "--tag", "--access", "--registry", "--otp", "--loglevel", "--log-level", "--scope", "--workspace", "-w",
  "--include", "--omit", "--cache", "--prefix", "--userconfig", "--globalconfig", "--proxy", "--https-proxy",
  "--ca", "--cafile", "--cert", "--key", "--audit-level", "--filter", "--cwd", "--dir",
  // 注意不放 "-f"：npm 的 -f 是 --force 布尔缩写（`npm -f publish` 必须照常识别 publish 子命令）。
  // pnpm 的短写 -C/--dir、-F/--filter 在循环中按 raw 精确大小写单独处理（避免 npm -C/-f 被误当带值短旗标吞掉 publish 子命令）。
]);
// 非发布子命令集合：仅当 positionals[0] 不在此集合中时才用「包含 publish 参数」兜底（防未建模带值全局旗标把子命令位错开），
// 避免 `npm run publish`（本地脚本）、`npm install publish`（安装名为 publish 的包）、`npm view publish` 被误判为发包。
const PKG_NON_PUBLISH_SUBS = new Set([
  "run", "run-script", "install", "i", "ci", "add", "remove", "rm", "uninstall", "config", "get", "set", "delete",
  "ls", "list", "ll", "la", "view", "info", "show", "test", "t", "tst", "pack", "link", "ln", "unlink", "version",
  "init", "create", "exec", "x", "dlx", "help", "h", "doctor", "fund", "audit", "outdated", "update", "up", "upgrade",
  "why", "cache", "dedupe", "prune", "rebuild", "restart", "start", "stop", "bin", "root", "prefix", "whoami",
  "token", "team", "org", "owner", "dist-tag", "star", "stars", "search", "s", "se", "repo", "bugs", "issues", "docs",
  "home", "ping", "profile", "access", "hooks", "sbom", "pkg", "unpublish",
]);

function pkgDryRunFlag(raw, low, nextRaw, isNpm) {
  const eq = low.indexOf("=");
  const flagPart = eq > 0 ? low.slice(0, eq) : low;
  const valPart = eq > 0 ? raw.slice(eq + 1) : null; // 保留原始大小写（nopt 对 "False" 与 "false" 区分）
  const aff = isNpm ? /^--dry(?:-r(?:u(?:n)?)?)?$/.test(flagPart) : flagPart === "--dry-run";
  const neg = isNpm ? /^--no-dry(?:-r(?:u(?:n)?)?)?$/.test(flagPart) : flagPart === "--no-dry-run";
  if (!aff && !neg) return null;
  if (neg) return { dryRun: false, consumeNext: false };
  if (valPart !== null) return { dryRun: isNpm ? valPart !== "false" : valPart === "true", consumeNext: false };
  // `--dry-run false`：npm 实测消费小写 false 置预演 false；其它包管理器遇到字面 false 也按关闭预演 fail-closed 消费拦截。
  if (nextRaw === "false") return { dryRun: false, consumeNext: true };
  if (isNpm && nextRaw === "true") return { dryRun: true, consumeNext: true }; // npm nopt 亦消费精确小写 "true"
  return { dryRun: true, consumeNext: false };
}

function packagePublishBlockReason(cmd) {
  return forEachShellTokens(cmd, (tokens) => {
    const { cmdIndex } = findGitCommandIndex(tokens);
    const base = String(tokens[cmdIndex] ?? "").replace(/^.*[\\/]/, "");
    if (!PKG_BIN_RE.test(base)) return null;
    const isNpm = /^npm(?:\.(?:cmd|exe|bat|ps1))?$/i.test(base);
    const list = tokens.slice(cmdIndex + 1);
    let dryRun; // undefined=未指定；按出现顺序覆盖（后出现的 --dry-run/--no-dry-run 覆盖先出现的）
    const positionals = [];
    let afterDashDash = false;
    for (let i = 0; i < list.length; i++) {
      const raw = String(list[i] ?? "");
      const low = raw.toLowerCase();
      if (!afterDashDash && raw === "--") { afterDashDash = true; continue; }
      // npm 10.9.9 实测：`--` 后首个 token 仍作为子命令执行（`npm -- publish` 真发包，`npm -- --tag next config get dry-run` 报 Unknown command "--tag"），
      // 故 `--` 后 token 原样计入 positionals（仅不再解析旗标/dry-run）；`npm run x -- publish` 因 firstSub=run 在非发布子命令集合内仍放行。
      if (afterDashDash) { positionals.push(raw); continue; }
      if (low.startsWith("-") && low.length > 1) {
        const dr = pkgDryRunFlag(raw, low, String(list[i + 1] ?? ""), isNpm);
        if (dr) { dryRun = dr.dryRun; if (dr.consumeNext) i++; continue; }
        if (!low.includes("=") && (PKG_VALUE_FLAGS.has(low) || (!isNpm && (raw === "-C" || raw === "-F")))) i++; // 跳过常见带值全局/命令旗标的值 token
        continue;
      }
      positionals.push(raw);
    }
    if (!positionals.length) return null;
    const firstSub = positionals[0].toLowerCase();
    // unpublish 从 registry 撤回已发布版本，属不可逆外发变更：与 publish 同口径入常时层，
    // 使 --auto 下静态 unpublish ask（自动批准）仍被硬拦；不豁免 --dry-run（npm 对 unpublish
    // 的 dry-run 支持无稳定版本证据，fail-closed）。unpublish 留在 PKG_NON_PUBLISH_SUBS 中，
    // 防止 `npm unpublish publish` 之类包名再走 publish 参数兜底产生重复/歧义文案。
    const isUnpublish = firstSub === "unpublish";
    const isPublish = firstSub === "publish" || (!PKG_NON_PUBLISH_SUBS.has(firstSub) && positionals.some((p) => p.toLowerCase() === "publish"));
    if (!isPublish && !isUnpublish) return null;
    if (!isUnpublish && dryRun === true) return null;
    return isUnpublish
      ? "从 registry 撤回已发布包（unpublish 不可逆外发操作，无人值守不予自动批准）"
      : "包发布到 registry（publish 未处于有效 --dry-run 预演状态，或预演被 --dry-run=false/--no-dry-run 关闭）";
  });
}

// 统一判定「配置键 × 值」是否构成注入/不可逆风险（git config 写入与 -c/--config-env 注入共用同一口径）。
function cfgKeyReason(key, val) {
  const k = String(key ?? "").toLowerCase();
  const v = String(val ?? "").trim();
  if (k.startsWith("alias.")) {
    return aliasValueIsDangerous(v) ? "危险 alias（可把 push/reset 等改名为未受检子命令，或以 -c 前置注入全局配置绕过护栏）" : null;
  }
  if (GIT_EXEC_CFG_RE.test(k)) {
    return "可执行/劫持类配置键（core.hooksPath/core.pager/core.editor/core.sshCommand 等，可注入任意命令执行）";
  }
  if (GIT_PROTO_CFG_RE.test(k) && v.toLowerCase() !== "never") {
    return "protocol 传输策略放行（protocol.allow/protocol.ext.allow 非 never 会启用 ext:: 远程助手执行任意命令）";
  }
  if (GIT_PRUNE_CFG_RE.test(k) && EXPIRE_NOW_VAL_RE.test(v)) {
    return "gc 立即过期策略（gc.pruneExpire/gc.reflogExpire 等设为 now/all，gc 会立即清理不可达对象或清空 reflog，悬空提交不可恢复）";
  }
  return null;
}

// git config 的带值旗标（parse_options 语义下需连同其值一起跳过）
const GIT_CFG_VALUE_FLAGS = new Set(["-f", "--file", "--blob", "--type", "--default"]);

// 2026-12-27 第 7 轮探针实证（git 2.49，parse_options 语义）：选项只在首个非旗标参数之前生效，其后全部是
// 位置参数 —— `git config --file t user.name --global` 实际写入 user.name="--global"；
// `git config --file t core.hooksPath --get` 实际写入 core.hooksPath="--get"；
// `git config --file t alias.x '-c core.editor=EVILALIAS var GIT_EDITOR'` 写入成功且 `git x` 真实注入全局 -c。
// 原实现把「以 - 开头的下一 token」一律当旗标（只读短路 + !next.startsWith("-")），这三类写入全部漏放。
function gitConfigWriteReason(args) {
  const list = Array.isArray(args) ? args : [];
  let p = 0;
  let readonly = false;
  let delAction = "";
  while (p < list.length) {
    const t = String(list[p] ?? "");
    if (!t.startsWith("-")) break;
    if (GIT_CFG_READONLY_FLAGS.test(t)) readonly = true; // 前导只读动作：读不构成注入
    if (GIT_CFG_DELETE_FLAGS.test(t)) delAction = t.toLowerCase();
    p += GIT_CFG_VALUE_FLAGS.has(t.toLowerCase()) ? 2 : 1;
  }
  if (delAction) {
    // 删除/改名类：只拦会解除既有防护的目标 —— `--unset core.hooksPath` 等可执行类键，
    // `--remove-section core`（整段删除含 hooksPath 的 core 段），
    // 以及 `--rename-section <旧> <新>` 的**新旧两段**（`foo` → `core` 会把 foo.hooksPath 迁成 core.hooksPath）；
    // 其余删除（user.name / alias / protocol / gc 策略回默认）放行。
    // 复审建议：删除判定前置于 readonly 短路（`--list --unset core.hooksPath` 这类多动作组合按 fail-closed 拦）。
    const isSectionOp = /^--(?:rem|ren)/i.test(delAction);
    // 复审建议（fail-closed）：删除类动作的「名字位」可能被交错选项推后
    // （`git config --unset --fixed-value core.hooksPath`），故从 p 起扫描**全部非旗标 token** 逐个判定；
    // rename 的旧/新段名与多余位置参数（git 会报错）一并覆盖。
    const names = [];
    for (let i = p; i < list.length; i++) {
      const t = String(list[i] ?? "");
      if (t.startsWith("-")) {
        if (GIT_CFG_VALUE_FLAGS.has(t.toLowerCase())) i++; // 带值旗标连同其值跳过
        continue;
      }
      names.push(t);
    }
    if (!names.length) names.push("");
    const norm = names.map((raw) => {
      const eq = raw.indexOf("=");
      return (eq > 0 ? raw.slice(0, eq) : raw).toLowerCase();
    });
    const risky = norm.some((nm) => (isSectionOp ? nm === "core" || nm.startsWith("core.") : GIT_EXEC_CFG_RE.test(nm)));
    if (risky) {
      return `git config ${delAction} 删除/迁移可执行安全类配置（${norm.join(" → ")}；会解除既有钩子或劫持防护）`;
    }
    return null;
  }
  if (readonly) return null;
  let consumed = p;
  if (p < list.length) {
    const a = String(list[p] ?? "");
    const eq = a.indexOf("=");
    const key = (eq > 0 ? a.slice(0, eq) : a).toLowerCase();
    const hasValue = eq > 0 || p + 1 < list.length;
    if (hasValue) {
      const why = cfgKeyReason(key, eq > 0 ? a.slice(eq + 1) : String(list[p + 1] ?? ""));
      if (why) return `git config 写入${why}`;
      consumed = eq > 0 ? p + 1 : p + 2;
    } else {
      consumed = p + 1;
    }
  }
  // 兜底：只扫描首轮未消费的剩余位置参数（防未建模旗标组合把危险键推到非首位；fail-closed 优先）。
  // 2026-12-27 审查建议 + 探针实证：`git config user.email core.hooksPath=a@b` 只写 user.email
  // （core.hooksPath 未写入），故首轮已消费的 key/value 位不再重复判定，避免「值里含危险键文本」误拦。
  for (let i = consumed; i < list.length; i++) {
    const a = String(list[i] ?? "");
    if (a.startsWith("-")) continue;
    const eq = a.indexOf("=");
    if (eq <= 0 && i + 1 >= list.length) continue;
    const key = (eq > 0 ? a.slice(0, eq) : a).toLowerCase();
    const why = cfgKeyReason(key, eq > 0 ? a.slice(eq + 1) : String(list[i + 1] ?? ""));
    if (why) return `git config 写入${why}`;
  }
  return null;
}

function gitExecConfigReason(inv, tokens) {
  const { sub, args, gitIndex, subIndex } = inv;
  // 全局 `-c` / `--config-env` 注入：tokenizeSegment 按 shell 词法合并无空白相邻片段（`alias.p='!git push'` 是单个 token），
  // 故只在子命令之前的全局区扫描 `-c`/`--config-env` 的值；`=` 结尾拼接仅兼容附着/拆分残留形态。
  const list = Array.isArray(tokens) ? tokens : [];
  const start = typeof gitIndex === "number" ? gitIndex + 1 : 0;
  const end = typeof subIndex === "number" ? subIndex : list.length;
  // --config-env=key=ENVNAME 的真实值来自环境变量而非字面值（第 8 轮探针实证：`--config-env=alias.x=R8_ALIAS`
  // 在 R8_ALIAS='!…' 下真实执行任意命令、`--config-env=gc.pruneExpire=R8_EXPIRE` 把 gc 过期时间变成 now）。
  // 原实现把「环境变量名」当配置值传给 cfgKeyReason，R8_ALIAS 不是危险 alias 字面故全部放行。
  // 现先解析内联赋值（命令前 `ENV=val git …`）与进程 env：解析到真实值则按真实值判；解析不到（如外层 shell
  // 先前 export/set 的变量）且键的值决定危险性（alias/gc 立即过期/protocol 策略）时 fail-closed 拦截。
  const inlineEnv = {};
  if (Array.isArray(inv.assignIdx)) {
    for (const ai of inv.assignIdx) {
      const aTok = String(list[ai] ?? "");
      const aEq = aTok.indexOf("=");
      if (aEq > 0) inlineEnv[aTok.slice(0, aEq)] = aTok.slice(aEq + 1);
    }
  }
  for (let i = start; i < end; i++) {
    const t = String(list[i] ?? "");
    const low = t.toLowerCase();
    // 2026-12-27 审查建议 + 探针（`git --exec-path=<dir> config --get user.name` exit 0）：--exec-path=<dir>
    // 让 git 从指定目录解析 git-* 子命令，目录可由攻击者提供 → 任意二进制执行；无值形态（打印路径）放行。
    if (low.startsWith("--exec-path=")) {
      return "git --exec-path=<dir> 劫持子命令解析路径（可执行攻击者提供的 git-* 二进制）";
    }
    let val = "";
    let fromEnvFlag = false;
    if (low === "-c" || low === "--config-env") {
      fromEnvFlag = low === "--config-env";
      val = String(list[i + 1] ?? "");
      if (val.endsWith("=") && i + 2 < end) val += String(list[i + 2] ?? "");
    } else if (low.startsWith("--config-env=")) {
      fromEnvFlag = true;
      val = t.slice("--config-env=".length);
    } else if (low.startsWith("-c") && t.length > 2) val = t.slice(2);
    else continue;
    const eq = val.indexOf("=");
    const key = (eq > 0 ? val.slice(0, eq) : val).toLowerCase();
    let valueToCheck = eq > 0 ? val.slice(eq + 1) : "";
    if (fromEnvFlag && eq > 0) {
      const envName = val.slice(eq + 1).trim();
      let resolved;
      if (envName) {
        if (Object.prototype.hasOwnProperty.call(inlineEnv, envName)) resolved = inlineEnv[envName];
        else if (typeof process.env[envName] === "string") resolved = process.env[envName];
      }
      if (resolved === undefined && (key.startsWith("alias.") || GIT_PRUNE_CFG_RE.test(key) || GIT_PROTO_CFG_RE.test(key))) {
        return `git --config-env 注入（${key} 引用的环境变量 ${envName || "(空)"} 的值无法静态确认，--auto 无人值守下按 fail-closed 拦截）`;
      }
      if (resolved !== undefined) valueToCheck = resolved;
    }
    const why = cfgKeyReason(key, valueToCheck);
    if (why) return `git -c/--config-env 注入${why}`;
  }
  // 2026-12-27 审查必修①：config 分支原先在此之前提前 return，跳过上面的全局 -c/--config-env 扫描，
  // 导致 `git -c core.editor=<cmd> config -e` 放行（探针实证 git 采用注入的编辑器 → 任意命令执行）。
  // 现改为先完成全局注入扫描，再判定 config 自身的写入。
  if (sub === "config") return gitConfigWriteReason(args);
  return null;
}

// git 短旗标簇解析（2026-12-27 第 8 轮探针实证）：带值短头（OPT_STRING 等）在簇中出现时，其后字符
// （若位于簇尾则为下一个 token）是它的值而非短旗标 —— `push -on` 是 `-o n`（push-option 值 n，真实推送非预演）、
// `clean -e -n` 把 `-n` 吞作排除模式（非预演）、`restore -sS` 把 S 吞作源 ref；反之原朴素子串判定把
// `checkout -bfix`（建分支 fix）误当 `-f`、`switch -cfix`/`tag -mdelete` 误当 `-f`/`-d`。
// 注意 valueOpts 必须按子命令精确传：branch 的 -m/-M/-c/-C 是 OPT_CMDMODE 不吃附着值（`branch -mfoo`
// 探针报 unknown switch 'o'，git 确实在簇内继续解析了 `-f`），故 branch 只把 `-u` 放入 valueOpts。
function hasShortFlag(args, ch, valueOpts) {
  const valSet = Array.isArray(valueOpts) && valueOpts.length ? new Set(valueOpts) : null;
  for (let i = 0; i < args.length; i++) {
    const t = String(args[i] ?? "");
    if (t === "--") break; // -- 之后为位置参数，不再解释为旗标
    if (!t.startsWith("-") || t.startsWith("--") || t.length < 2) continue;
    for (let c = 1; c < t.length; c++) {
      const cur = t[c];
      if (cur === ch) return true; // 先判目标（target 本身在 valueOpts 中时如 -B/-S 也能正确命中）
      if (valSet && valSet.has(cur)) {
        if (c === t.length - 1) i++; // 带值头在簇尾：跳过下一个值 token（如 `-o -n`、`-e -n`）
        break; // 本 token 剩余部分均为该选项的值
      }
      if (!/[A-Za-z]/.test(cur)) break; // 非字母字符不属于纯短旗标字符序列
    }
  }
  return false;
}

// git push 预演旗标（-n/--dry-run）须感知带值旗标对值 token 的吞噬（2026-12-27 本地 bare 远端沙箱实证）：
// `git push -o --dry-run`、`--push-option --dry-run`、`--repo --dry-run`、`--repo -n` 中 --dry-run/-n 被吞作带值旗标的参数，真实推送成功（pushed=true）。
// 吞值侧从严（长带值旗标按唯一前缀匹配 minLen=1，歧义缩写 git 自身 exit 129 拒绝，多跳过值 token 只会更倾向拦截 fail-closed）；
// 预演识别侧仍按放行下限 LONG_FLAG_MIN_ALLOW=4；带 `=` 附着值不消费下一 token；短簇内 `-o` 余下字符均为值（`-on` = `-o n` 非预演，既有测试锁定）。
const PUSH_VALUE_LONGS = ["repo", "push-option", "receive-pack", "exec", "recurse-submodules"];
function pushDryRunPresent(args) {
  for (let i = 0; i < args.length; i++) {
    const t = String(args[i] ?? "");
    if (t === "--") break;
    if (t.startsWith("--")) {
      if (!t.includes("=") && PUSH_VALUE_LONGS.some((n) => longFlagMatches(t, n, 1))) { i++; continue; }
      if (longFlagMatches(t, "dry-run", LONG_FLAG_MIN_ALLOW)) return true;
      continue;
    }
    if (!t.startsWith("-") || t.length < 2) continue;
    for (let c = 1; c < t.length; c++) {
      const ch = t[c];
      if (ch === "o") { if (c === t.length - 1) i++; break; }
      if (ch === "n") return true;
      if (!/[A-Za-z]/.test(ch)) break;
    }
  }
  return false;
}

function hasLongFlag(args, name, minLen = LONG_FLAG_MIN_DANGEROUS) {
  for (const t of args) {
    if (t === "--") break;
    if (longFlagMatches(t, name, minLen)) return true;
  }
  return false;
}

// repack 保留选项：命中任一即不会丢弃已打包的不可达对象（-A 把不可达对象转 loose、-k 保留、
// --cruft 单独打包且默认过期窗口内不删、--unpack-unreachable 转 loose、--expire-to/--filter-to 移出而非删除）。
// 2026-12-27 审查建议：`--keep-pack=<name>` 只保护具名包，其他旧包中的不可达对象仍可能被 `-a -d` 丢弃，
// 故不再视为全局保留（fail-closed）。注意 `--cruft` 在此集合中意味着 `repackDropsPackedUnreachable`
// 对 `--cruft` 返回 false，其立即清理风险由上面的 `--cruft-expiration=now|all` + `-d` 规则独立拦截。
const REPACK_KEEP_LONG = new Set(["keep-unreachable", "cruft", "unpack-unreachable", "expire-to", "filter-to"]);

// 2026-12-27 第 7 轮探针实证（git 2.49）：`git repack -a -d` 会丢弃「已在 pack 中」的不可达对象
// （先 `repack -a -d -k` 打包后，悬空提交在 `repack -a -d` 后 cat-file -e 失败）；仅 loose 的不可达对象
// 会被保留（prune-packed 只删已在 pack 中的 loose 副本）。故只拦 -a 与 -d 同时出现且无保留选项的形态。
function repackDropsPackedUnreachable(args) {
  let all = false, del = false, keep = false;
  for (const raw of args) {
    const t = String(raw ?? "");
    if (t === "--") break;
    if (t.startsWith("--")) {
      if ([...REPACK_KEEP_LONG].some((k) => longFlagMatches(t, k, LONG_FLAG_MIN_ALLOW))) keep = true;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(t)) {
      const cluster = t.slice(1);
      if (cluster.includes("a")) all = true;
      if (cluster.includes("d")) del = true;
      if (cluster.includes("A") || cluster.includes("k")) keep = true;
    }
  }
  return all && del && !keep;
}

function fileExistsOnDisk(p, baseDir) {
  try { return fs.existsSync(path.resolve(baseDir || ".", String(p))); } catch { return false; }
}

// git checkout 的位置参数（跳过 -b/-B/--branch/--orphan/--conflict 及 -qb 等以 b/B 结尾短旗标簇的下一个值 token）：
// `git checkout -b feat main` 剩余位置参数仅 ["main"]（起点 ref），不误判为路径覆盖。
function checkoutPositionals(args) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-")) {
      if (CHECKOUT_VALUE_FLAGS.has(a) || (!a.startsWith("--") && /^-[A-Za-z]*[bB]$/.test(a))) i++;
      continue;
    }
    pos.push(a);
  }
  return pos;
}

// git ref 名按 check-ref-format 规则不可能含 * ? [ \ : —— checkout 单位置参数含这些字符必为 pathspec/通配而非分支
const PATHSPEC_ONLY_RE = /[*?[\\:]/;

// 首个位置参数（子命令位），跳过带值旗标的值 token：`git stash -m drop` 的 `drop` 是消息值而非 drop 子命令
// （2026-12-27 第 8 轮探针实证：`git stash -m drop` exit 0 新建 stash，原 `args.find(!-)` 把消息值误当子命令）。
function firstPositionalOf(args, shortValChars, longValSet) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i++) {
    const t = String(list[i] ?? "");
    if (t === "--") continue;
    if (t.startsWith("-")) {
      if (t.startsWith("--")) {
        if (!t.includes("=") && longValSet && longValSet.has(t.toLowerCase())) i++;
      } else if (shortValChars && /^-[A-Za-z]+$/.test(t) && t.length > 1 && shortValChars.includes(t[t.length - 1])) {
        i++;
      }
      continue;
    }
    return t.toLowerCase();
  }
  return "";
}

const STASH_MSG_LONG = new Set(["--message"]);

function gitTokensBlockReason(tokens, curDir) {
  const inv = parseGitInvocation(tokens);
  if (!inv) return null;
  const { sub, args } = inv;
  const envWhy = gitEnvInjectionReason(tokens, inv);
  if (envWhy) return envWhy;
  if (sub === "push" && !pushDryRunPresent(args)) {
    return "git push 外发提交（--dry-run/-n 预演除外）";
  }
  // plumbing 等价物：`git send-pack <remote> <refs>` 与 `git push` 同为向外部推送提交
  if (sub === "send-pack" || sub === "send-email") {
    return "git send-pack/send-email 向外部发送提交/补丁（等同 push 外发）";
  }
  if (sub === "reset" && hasLongFlag(args, "hard")) {
    return "git reset --hard 丢弃工作区改动";
  }
  if (sub === "checkout") {
    const ckValOpts = ["b", "B"];
    if (hasShortFlag(args, "f", ckValOpts) || hasLongFlag(args, "force") || hasShortFlag(args, "B", ckValOpts) || hasShortFlag(args, "p", ckValOpts) || hasLongFlag(args, "patch") || args.includes("--") || args.includes(".")) {
      return "git checkout 强制/patch/路径覆盖会丢弃工作区未提交改动";
    }
    const pos = checkoutPositionals(args);
    // 终审必修②：`git checkout HEAD foo.txt`（<ref> <path> 多位置参数）、`git checkout '*.ts'`（pathspec 通配）
    // 或 `git checkout foo.txt`（单参数且当前命令目录下存在同名文件）会用索引/HEAD 覆盖工作区；
    // 分支名切换（不含 pathspec 字符且无同名磁盘路径）放行。
    if (pos.length >= 2) return "git checkout <ref> <path> 用指定版本覆盖工作区文件";
    if (pos.length === 1 && (PATHSPEC_ONLY_RE.test(pos[0]) || fileExistsOnDisk(pos[0], curDir))) {
      return "git checkout <路径/通配> 覆盖工作区未提交改动";
    }
  }
  if (sub === "switch") {
    const swValOpts = ["c", "C"];
    if (hasShortFlag(args, "f", swValOpts) || hasShortFlag(args, "C", swValOpts) || hasLongFlag(args, "force") || hasLongFlag(args, "force-create") || hasLongFlag(args, "discard-changes")) {
      return "git switch 强制切换/覆盖分支或丢弃改动选项";
    }
  }
  if (sub === "restore") {
    const rsValOpts = ["s"];
    const staged = hasLongFlag(args, "staged", LONG_FLAG_MIN_ALLOW) || hasShortFlag(args, "S", rsValOpts);
    const worktree = hasLongFlag(args, "worktree") || hasShortFlag(args, "W", rsValOpts);
    if (!staged || worktree) return "git restore 未限定纯暂存区（--staged），会丢弃工作区未提交改动";
  }
  if (sub === "branch") {
    const brValOpts = ["u"];
    // 非强制 `-d`/`--delete` 仅删已合并分支（git 拒删未合并分支），按既有设计放行；
    // 交互模式仍由静态 ask 弹窗确认，仅 `-D`/`-f`/`--force` 入常时/--auto 硬拦。
    if (hasShortFlag(args, "D", brValOpts) || hasShortFlag(args, "f", brValOpts) || hasLongFlag(args, "force") || hasShortFlag(args, "M", brValOpts) || hasShortFlag(args, "C", brValOpts)) {
      return "git branch 删除/强制覆盖/强制改名分支选项";
    }
  }
  if (sub === "tag") {
    const tagValOpts = ["m", "u", "F"];
    if (hasShortFlag(args, "d", tagValOpts) || hasLongFlag(args, "delete") || hasShortFlag(args, "f", tagValOpts) || hasLongFlag(args, "force")) {
      return "git tag 删除/强制覆盖标签";
    }
  }
  if (sub === "stash") {
    const sub2 = firstPositionalOf(args, "m", STASH_MSG_LONG);
    if (sub2 === "drop" || sub2 === "clear") return "git stash drop/clear 删除贮藏";
  }
  if (sub === "remote") {
    const sub2 = String(args.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    if (sub2 === "remove" || sub2 === "rm") return "git remote remove/rm 删除远程配置";
  }
  // ── 2026-12-27 查漏补缺：以下子命令在静态 permission 中是 ask/无规则（--auto 下等同 allow），
  //    且不在既有 DENY_BASH 覆盖内，属真实可复现的不可逆/注入缺口 ──
  // 复用 cleanProtectionState（与常时层同一份顺序状态机，正确处理 -e 吞值、`--no-dry-run` 顺序否定；`-i` 仍不在此放行）
  if (sub === "clean" && !cleanProtectionState(args).dryRun) {
    return "git clean 删除未跟踪文件/目录（--dry-run/-n 预演除外）";
  }
  if (sub === "rm" && (hasShortFlag(args, "f") || hasLongFlag(args, "force")) && !hasShortFlag(args, "n") && !hasLongFlag(args, "dry-run", LONG_FLAG_MIN_ALLOW) && !hasLongFlag(args, "cached", LONG_FLAG_MIN_ALLOW)) {
    return "git rm -f 强制删除工作区文件（可能丢失未提交内容）";
  }
  if (sub === "worktree") {
    const sub2 = String(args.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    if (sub2 === "remove" && (hasShortFlag(args, "f") || hasLongFlag(args, "force"))) {
      return "git worktree remove --force 删除工作树（含未提交改动）";
    }
  }
  if (sub === "submodule") {
    const sub2 = String(args.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    const force = hasShortFlag(args, "f") || hasLongFlag(args, "force");
    if (sub2 === "deinit" && force) {
      return "git submodule deinit --force 丢弃子模块本地改动";
    }
    // 2026-12-27 第 7 轮探针实证：`git submodule update --force` 在子模块内执行 checkout -f，
    // 子模块未提交改动（探针中的 LOCAL-UNCOMMITTED）被直接覆盖回超级项目指定的提交。
    if (sub2 === "update" && force) {
      return "git submodule update --force 会在子模块内 checkout -f，丢弃子模块未提交改动";
    }
  }
  if (sub === "reflog") {
    const sub2 = String(args.find((t) => !t.startsWith("-")) ?? "").toLowerCase();
    if (sub2 === "expire" || sub2 === "delete") return "git reflog expire/delete 使悬空提交不可恢复";
  }
  if (sub === "update-ref" && (hasShortFlag(args, "d", ["m"]) || hasLongFlag(args, "delete") || hasLongFlag(args, "stdin"))) {
    return "git update-ref -d/--delete/--stdin 删除引用（可能丢失分支/标签指向的提交）";
  }
  if (sub === "gc" && hasExpireNowArg(args, "--prune")) {
    return "git gc --prune=now/all 立即清理不可达对象（悬空提交不可恢复）";
  }
  if (sub === "prune" && hasExpireNowArg(args, "--expire") && !hasShortFlag(args, "n") && !hasLongFlag(args, "dry-run", LONG_FLAG_MIN_ALLOW)) {
    return "git prune --expire=now/all 立即删除不可达对象（未被 reflog 保护的悬空对象不可恢复）";
  }
  // 2026-12-27 第 7 轮探针实证（git 2.49）：`repack --cruft --cruft-expiration=now -d`（= 与空格两形态）
  // 立即删除不可达对象；无 `-d`/`--delete` 的对照组旧包不删除、对象保留，故只拦带删除动作的组合
  // （2026-12-27 审查建议：原实现无条件拦截会把不生效的 `--cruft-expiration=now` 组合误拦）。
  // `repack -a -d` 丢弃已在 pack 中的不可达对象（-k/-A/--cruft 等保留选项放行）。
  if (sub === "repack") {
    const del = hasShortFlag(args, "d") || hasLongFlag(args, "delete");
    if (del && hasExpireNowArg(args, "--cruft-expiration")) {
      return "git repack --cruft-expiration=now/all -d 立即清理不可达对象（悬空提交不可恢复）";
    }
    if (repackDropsPackedUnreachable(args)) {
      return "git repack -a -d 会丢弃已打包的不可达对象（悬空提交不可恢复；需 -k/--keep-unreachable/-A/--cruft 等保留选项）";
    }
  }
  const cfgWhy = gitExecConfigReason(inv, tokens);
  if (cfgWhy) return cfgWhy;
  return null;
}

function safeCwd() {
  try { return process.cwd(); } catch { return "."; }
}

function blockAutoWalk(raw, depth, startDir, posix = process.platform !== "win32") {
  // 嵌套深度超限 fail-closed（转人工确认），绝不 fail-open 放行 push 等外发操作
  if (depth > 8) return "命令嵌套解析层级过深（>8 层），--auto 无人值守模式下须转人工确认";
  const input = String(raw ?? "");
  if (!input) return null;
  // PowerShell [Environment]::SetEnvironmentVariable('KEY','val')：括号会被 scanShell 切成多段，无法逐段判定，
  // 故在「去括号后的整段输入」上按命令位判定：仅当命令位 token 含 SetEnvironmentVariable 时才取键，
  // 避免 `echo "[Environment]::SetEnvironmentVariable('GIT_EDITOR','x')"` 这类参数/消息文本误拦
  // （2026-12-27 审查建议，与已修的 `echo robocopy /MIR` 同类）。未加引号的真实调用仍在命令位被拦；
  // 已知边界：`$x = [Environment]::SetEnvironmentVariable(...)`（赋值后调用）不覆盖。
  const parenFree = input.replace(/[()]/g, " ");
  for (const chunk of parenFree.split(/[;&|\n]+/)) {
    const cTokens = tokenizeSegment(chunk, posix);
    if (!cTokens.length) continue;
    const { cmdIndex } = findGitCommandIndex(cTokens);
    if (!/SetEnvironmentVariable/i.test(String(cTokens[cmdIndex] ?? ""))) continue;
    const mEnvVar = /SetEnvironmentVariable\s*['"]?([A-Za-z_][A-Za-z0-9_]*)/i.exec(chunk);
    if (mEnvVar && (GIT_ENV_EXEC_RE.test(mEnvVar[1]) || GIT_ENV_CFG_FILE_RE.test(mEnvVar[1]))) {
      return `环境变量 ${mEnvVar[1]} 注入可执行配置/凭据/命令路径（[Environment]::SetEnvironmentVariable 形态，与 git config / -c 注入同效）`;
    }
  }
  const { segments, subscripts } = scanShell(input, posix);
  let curDir = startDir;
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg, posix || POSIX_SHELL_HEAD_RE.test(seg));
    if (!tokens.length) continue;
    // 同段链 `cd sub && git checkout foo.txt` 的相对路径按变更后目录解析（未含 .. 解析歧义的常规形态）
    const head = String(tokens[0] ?? "").toLowerCase().replace(/^.*[\\/]/, "");
    if ((head === "cd" || head === "set-location") && tokens.length >= 2 && !String(tokens[1]).startsWith("-")) {
      try { curDir = path.resolve(curDir, String(tokens[1])); } catch { /* 保留原目录 */ }
      continue;
    }
    const gitReason = gitTokensBlockReason(tokens, curDir);
    if (gitReason) return gitReason;
    // 非 git 面的无人值守护栏：shell 状态形态环境变量注入（set/export/$env:/SetEnvironmentVariable）与
    // robocopy /MIR 目标端删除。两者都不依赖 git 是否出现在命令里，故逐段独立判定。
    const envSetWhy = envSetReason(tokens);
    if (envSetWhy) return envSetWhy;
    const robocopyWhy = robocopyMirrorReason(tokens);
    if (robocopyWhy) return robocopyWhy;
    if (head === "eval" && tokens.length > 1) {
      const r = blockAutoWalk(tokens.slice(1).join(" "), depth + 1, curDir, posix);
      if (r) return r;
    }
    const inv = parseGitInvocation(tokens);
    if (inv && inv.sub === "submodule") {
      const fi = inv.args.findIndex((t) => String(t).toLowerCase() === "foreach");
      if (fi >= 0) {
        let s = fi + 1;
        while (s < inv.args.length && String(inv.args[s]).startsWith("-")) s++;
        if (s < inv.args.length) {
          const r = blockAutoWalk(inv.args.slice(s).join(" "), depth + 1, curDir, true); // git submodule foreach 经 /bin/sh 执行
          if (r) return r;
        }
      }
    }
    // PowerShell -EncodedCommand 载荷为 base64，内层脚本对静态解析不可见（shellInnerScriptEntries
    // 只提取 -Command/-c 明文脚本）；--auto 下任何人都能用 base64 编码 push/rm 绕过上述全部内层护栏，
    // 故无人值守模式对 PowerShell 的 EncodedCommand（含 -en 起全部无歧义前缀与常用 -e 简写）一律硬拦。
    // 扫描到 -Command/-c//c/-- 为止（其后是内层脚本文本，交给下方 shellInnerScriptEntries 递归判定）。
    for (let j = 0; j < tokens.length; j++) {
      if (!PS_BIN_RE.test(String(tokens[j] ?? ""))) continue;
      const limit = Math.min(tokens.length, j + 16);
      for (let k = j + 1; k < limit; k++) {
        const tk = String(tokens[k] ?? "");
        const tl = tk.toLowerCase();
        if (tk === "--" || tl === "/c" || tl === "-command" || /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/.test(tl)) break;
        if (!/^[-/]/.test(tk)) continue;
        const body = tl.slice(1);
        if (body.length >= 1 && body.length <= "encodedcommand".length && "encodedcommand".startsWith(body)) {
          return "PowerShell -EncodedCommand 编码载荷（编码脚本无法静态审查内层命令，须改用明文命令或人工执行）";
        }
      }
    }
    for (const e of shellInnerScriptEntries(tokens)) {
      const r = blockAutoWalk(e.script, depth + 1, curDir, e.posix);
      if (r) return r;
    }
  }
  for (const sub of subscripts) {
    const r = blockAutoWalk(sub, depth + 1, curDir, posix);
    if (r) return r;
  }
  return null;
}

function autoUnattendedBlockReason(cmd) {
  return blockAutoWalk(String(cmd ?? ""), 0, safeCwd());
}

// ── explore 只读语法预教（P0-3）────────────────────────────────────────────
// 背景：explore 内置 bash 规则以「deny:* + 只读命令白名单 + 尾部 *|*/*;* 等硬拒」构成。
// 实测白名单放行 rg/grep/cat/head/tail/ls/git status/git diff/git log 等，但任何位置的 |
// （含引号内正则 "a|b"）命中 *|*，PowerShell cmdlet 落兜底 deny。硬拒来自宿主权限层，
// permission.ask 钩子翻转有绕过安全层风险（记忆 2myn 禁止做），改走系统提示词尾部追加。
// 钩子实证（7.11.3 kilo.exe）：experimental.chat.system.transform 入参 {sessionID, model}
// （部分调用带 agent），宿主会把 output.system.slice(1) 合并进 [0]——只 push 不改 [0]。
const EXPLORE_SYSTEM_NOTE =
  "[explore 只读与 bash 约束] 严格只读，不创建/修改任何文件（含 Temp 脚本）。优先 glob/grep/read/list；" +
  "bash 只跑单条只读白名单命令（rg foo src、rg -e 词1 -e 词2 src、cat/head/tail/ls 带路径参数、git status --short、git diff HEAD、git log -5）。" +
  "禁任何位置的 |（含引号内正则 \"a|b\"，命中 *|* 拒）、;、&&、||、>、反引号、$(、换行、bash -c/cmd /c/pwsh -Command。" +
  "禁 PowerShell cmdlet（Get-ChildItem/Select-Object 等被拒），多词检索用 rg -e 词1 -e 词2 而非 \"词1|词2\"。" +
  "不跑 node/npm -v 探测或脚本执行，留给父代理。步数 ≤15；同一文件用 offset/limit 读新区间，勿整读重读。";

function isExploreAgentName(v) {
  return typeof v === "string" && v.trim().toLowerCase() === "explore";
}

function isExploreSessionRow(row) {
  if (!row || typeof row !== "object") return false;
  const info = row.data && typeof row.data === "object" ? row.data : row;
  return isExploreAgentName(info.agent ?? info.mode);
}

// 纯函数：仅在确认为 explore 且 system 为数组时尾部去重 push，不改 system[0]。
function appendExploreSystemNote(output, isExplore) {
  if (!isExplore || !output || !Array.isArray(output.system)) return false;
  if (!output.system.includes(EXPLORE_SYSTEM_NOTE)) output.system.push(EXPLORE_SYSTEM_NOTE);
  return true;
}

// ── 宿主等价 defer 纯函数与 shell 解析（Kilo 7.11.3 逆向实证）─────────────────
// 动态守护在「宿主原生权限弹窗必然会弹出（或显式拒绝），绝不会静默 allow」时才放行 defer；
// 否则一律维持本插件硬拦截。宿主口径：
//   f4(text, pattern)：\ -> /，转义正则元字符后 * -> .*、? -> .，尾部 " .*" -> "( .*)?"，^...$ si。
//   Cz(perm, text, ...sets)：sets.flat().findLast(r => f4(perm, r.permission) && f4(text, r.pattern)) 或默认 ask。
//   R5o.harden：仅 read 且 action==="allow" 时，*.env.example 豁免，*.env/*.env.* 命中且宽规则
//     (permission==="*" || pattern==="*") 升为 ask（pattern 改为 "*.env"/"*.env.*"）。bash 恒等。
//   Permission.ask 循环：ye 初值 false，一旦任一 pattern 求值为 ask 则 ye=true 且循环内不再复位；
//     任一 pattern 命中 hardRuleset deny（roi）或 F deny 立即抛 Denied（不弹窗）。
const HOST_SKU = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"]);
const HOST_SPECIAL_AGENTS = new Set(["ask", "plan", "architect"]);
const HOST_ACTIONS = new Set(["allow", "ask", "deny"]);

// 纯函数：仅当 cmd 在指定 shell 下满足「s === 原文且宿主 collect 必把 s 收进 patterns」时才返回 s，否则 ""。
// 已用宿主 7.11.3 web-tree-sitter bash/ps wasm 跑 2 万确定性语料对抗验证零违规。
function pureBashHostPattern(cmd, shellMode) {
  if (typeof cmd !== "string" || !cmd || cmd !== cmd.trim()) return "";
  if (cmd.length > 4096) return "";
  if (shellMode !== "bash" && shellMode !== "ps") return "";
  const isBash = shellMode === "bash";
  if (/[\n\r\x00`]/.test(cmd)) return "";
  if (isBash && /[<>|&;$]/.test(cmd)) return "";
  if (!/^[A-Za-z0-9_.]/.test(cmd)) return "";

  let q = null;
  const tokens = [];
  let cur = "";
  const flush = () => { if (cur) tokens.push(cur); cur = ""; };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") {
      if (c === "'") q = null;
      cur += c;
      continue;
    }
    if (q === '"') {
      if (isBash && c === "\\") {
        if (i + 1 < cmd.length) { cur += c + cmd[i + 1]; i++; continue; }
        return "";
      }
      if (c === '"') q = null;
      cur += c;
      continue;
    }
    if (c === "\\") {
      if (isBash) {
        if (i + 1 >= cmd.length) return "";
        cur += c + cmd[i + 1];
        i++;
        continue;
      }
      if (cmd[i + 1] === '"' || cmd[i + 1] === "'") return "";
      cur += c;
      continue;
    }
    if (c === " " || c === "\t") { flush(); continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === "#") return "";
    if (/[;|&<>(){}[\]]/.test(c)) return "";
    cur += c;
  }
  if (q !== null) return "";
  flush();
  if (tokens.length === 0) return "";

  for (const tok of tokens) {
    if (!isBash) {
      if (/^-+$/.test(tok)) return "";
      if (/^-[^=\s]*=/.test(tok)) return "";
    }
  }
  const first = tokens[0];
  // 命令名 token 进一步限定纯 ASCII 字面子命令名（禁引号/反斜杠/路径分隔/变量/空白注入），
  // 消除 c'a't'、r\m、'time' 等转义或拼接命令名在 collect/cai 与权限通配间的任何解释分歧（fail-closed 返回 ""）。
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(first)) return "";
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || (first.includes("=") && first.startsWith("$"))) return "";
  const cleanFirst = first.replace(/['"]/g, "").replace(/\\(.)/g, "$1");
  if (HOST_SKU.has(first) || HOST_SKU.has(first.toLowerCase()) || HOST_SKU.has(cleanFirst) || HOST_SKU.has(cleanFirst.toLowerCase())) return "";
  // PowerShell 下 `.` 是点源运算符而非普通命令名（collect 会产出 ". <head>" 等拆分 pattern 而非原文），一律拒绝 defer；
  // bash 下 `.` 亦非本插件需要放行的常用命令，同样保守拒绝。
  if (first === ".") return "";
  return cmd;
}

function permissionToRuleset(permission) {
  const out = [];
  const push = (perm, pattern, action) => {
    const p = typeof perm === "string" ? perm : String(perm ?? "");
    if (!p) return;
    const act = typeof action === "string" ? action.trim().toLowerCase() : "";
    if (!HOST_ACTIONS.has(act)) return;
    out.push({ permission: p, pattern: typeof pattern === "string" ? pattern : "*", action: act });
  };
  if (Array.isArray(permission)) {
    for (const r of permission) {
      if (r && typeof r === "object") push(r.permission, r.pattern, r.action);
    }
  } else if (permission && typeof permission === "object") {
    for (const [perm, value] of Object.entries(permission)) {
      if (typeof value === "string") push(perm, "*", value);
      else if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [pat, act] of Object.entries(value)) push(perm, pat, act);
      }
    }
  }
  return out;
}

// 镜像 Cz：permission 与 pattern 双通配（f4）、末位匹配、无命中默认 ask。支持多规则集参数（flat 一层）。
function evaluateHostRule(permission, pattern, ...rulesets) {
  const list = rulesets.flat();
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r && typeof r === "object" && permissionGlobMatch(permission, r.permission) && permissionGlobMatch(pattern, r.pattern)) return r;
  }
  return { action: "ask", permission: String(permission ?? ""), pattern: "*" };
}

// 镜像 R5o.harden（eoi.harden 对 bash/read 恒等）。
function hardenHostRule(permission, pattern, rule) {
  if (permission !== "read" || !rule || rule.action !== "allow") return rule;
  if (permissionGlobMatch(pattern, "*.env.example")) return rule;
  let s = "";
  if (permissionGlobMatch(pattern, "*.env")) s = "*.env";
  else if (permissionGlobMatch(pattern, "*.env.*")) s = "*.env.*";
  if (!s) return rule;
  if (rule.permission !== "*" && rule.pattern !== "*") return rule;
  return { permission, pattern: s, action: "ask" };
}

// 真值条件：宿主在 patterns 循环中不会静默 allow（存在任一 pattern 非 allow 或命中 hardRuleset deny）。
// 注意：本函数为真时宿主仍可能直接 Denied（无弹窗）——需要「只 defer 到弹窗」的调用方应结合
// canHostPromptDefer（排除 deny）使用。
function hostNeverSilentAllows(permission, patterns, ruleset, hardRuleset) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const F = Array.isArray(ruleset) ? ruleset : [];
  const N = Array.isArray(hardRuleset) ? hardRuleset : null;
  for (const p of patterns) {
    if (N && N.length > 0 && evaluateHostRule(permission, p, N).action === "deny") return true;
    const eff = hardenHostRule(permission, p, evaluateHostRule(permission, p, F));
    if (!eff || eff.action !== "allow") return true;
  }
  return false;
}

// 用户在交互会话中对原生弹窗点了「始终允许」产生的 session 放行规则（buildEffectiveRules 标
// source:"session"）：属显式授权，非 --auto 下应尊重并放行，不再由动态守护硬拦。
// 仅认 source==="session" 且 action==="allow"（不认 * * allow 的 yolo 标记，也不认静态配置 allow），
// 且 hardRuleset（特殊 agent 硬规则集）若判 deny 仍不放行。--auto 拦截由调用方先行排除。
function sessionAllowedByUser(permission, patterns, ruleset, hardRuleset) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const N = Array.isArray(hardRuleset) && hardRuleset.length > 0 ? hardRuleset : null;
  for (const p of patterns) {
    if (N && evaluateHostRule(permission, p, N).action === "deny") return false;
    const r = evaluateHostRule(permission, p, ruleset);
    if (!r || r.action !== "allow" || r.source !== "session") return false;
  }
  return true;
}

// 仅当宿主会「弹原生权限确认」（无 hardRuleset deny、无 F deny、且至少一个 pattern ask）时为真；
// 用户 session allow 放行走上方 sessionAllowedByUser 单独判定，避免与「非静默 allow」判据混淆。
function canHostPromptDefer(permission, patterns, ruleset, hardRuleset) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const F = Array.isArray(ruleset) ? ruleset : [];
  const N = Array.isArray(hardRuleset) && hardRuleset.length > 0 ? hardRuleset : null;
  for (const p of patterns) {
    if (N && evaluateHostRule(permission, p, N).action === "deny") return false;
    const eff = hardenHostRule(permission, p, evaluateHostRule(permission, p, F));
    if (!eff || eff.action === "deny") return false;
  }
  return hostNeverSilentAllows(permission, patterns, F, hardRuleset);
}

function dedupeHostRules(rules) {
  const seen = new Set();
  const out = [];
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    if (!r || typeof r !== "object") continue;
    const key = `${r.permission}\x00${r.pattern}\x00${r.action}\x00${r.source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.reverse();
}

// 镜像 buildAskRuleset（S）+ guardPermissions（L）+ Yue.tagSession：普通 agent 合入 session 规则在后追加；
// ask/plan/architect（name.toLowerCase()）hardRuleset=agent.permission，ruleset 末尾再附 agent deny。
function buildEffectiveRules(agentRules, sessionRules, agentName) {
  const ag = (Array.isArray(agentRules) ? agentRules : []).filter((r) => r && typeof r === "object").map((r) => ({ ...r }));
  const ses = (Array.isArray(sessionRules) ? sessionRules : []).filter((r) => r && typeof r === "object").map((r) => ({
    ...r,
    source: r.permission === "*" && r.pattern === "*" && r.action === "allow" ? "yolo" : "session",
  }));
  const special = HOST_SPECIAL_AGENTS.has(String(agentName ?? "").toLowerCase());
  const inner = special ? [...ses, ...ag, ...ses.filter((r) => r.action === "deny")] : ses;
  const ruleset = dedupeHostRules([...ag, ...inner].flat());
  const hardRuleset = special ? dedupeHostRules(ag) : undefined;
  return { ruleset, hardRuleset };
}

function shellModeForExecutable(executable) {
  if (typeof executable !== "string" || !executable) return "";
  const name = path.win32.parse(executable.replaceAll("/", "\\")).name.toLowerCase();
  if (name === "pwsh" || name === "powershell") return "ps";
  if (name === "bash") return "bash";
  return "";
}

// 宿主 ReadTool 在所有分支（文件/目录/miss）都把 path.relative(worktree, g)（g 为解析后绝对路径）收进 patterns[0]，
// 且 Permission.ask 的 ye 一旦置 true 不复位，故单元素 [relG] 属宿主 patterns 子集即可保证不静默 allow。
function pureReadHostPatterns(filePath, directory, worktree) {
  if (typeof filePath !== "string" || !filePath) return [];
  // 宿主 m.directory/m.worktree 来自 Fl Instance 上下文（插件 ctx.directory/ctx.worktree 同源注入）；
  // 缺任一参数不得回退 process.cwd() 猜测（猜测可能把 ask 错算到另一路径上），直接 fail-closed。
  if (typeof directory !== "string" || !directory || typeof worktree !== "string" || !worktree) return [];
  const dir = directory;
  const wt = worktree;
  try {
    let h = filePath;
    if (!path.isAbsolute(h)) h = path.resolve(dir, h);
    h = path.normalize(h);
    const rel = path.relative(wt, h);
    return rel ? [rel] : [];
  } catch {
    return [];
  }
}

// 镜像宿主 shell 解析链（j5r → bJn(acceptable:true) → Tko/Gru → wko/vko/sA，Vru 排除 fish/nu）。
function shellWinName(p) {
  return path.win32.parse(String(p ?? "").replaceAll("/", "\\")).name.toLowerCase();
}
function stripEnvQuotes(s) {
  const t = String(s ?? "").trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}
function findExecutableOnPath(name) {
  if (typeof name !== "string" || !name) return null;
  const rawPath = process.env.PATH ?? process.env.Path ?? "";
  const dirs = String(rawPath).split(path.delimiter).map(stripEnvQuotes).filter(Boolean);
  const exts = [""];
  if (process.platform === "win32" && path.win32.extname(name) === "") {
    const rawExt = process.env.PATHEXT ?? process.env.PathExt ?? ".COM;.EXE;.BAT;.CMD";
    for (const e of String(rawExt).split(";")) { const v = e.trim(); if (v) exts.push(v); }
  }
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      try { if (fs.statSync(full)?.isFile()) return full; } catch { /* next */ }
    }
  }
  return null;
}
function gitBashPath() {
  if (process.env.KILO_GIT_BASH_PATH) return process.env.KILO_GIT_BASH_PATH;
  const git = findExecutableOnPath("git");
  if (!git) return undefined;
  const candidate = path.win32.join(git, "..", "..", "bin", "bash.exe");
  try { if (fs.statSync(candidate)?.size) return candidate; } catch { /* ignore */ }
  return undefined;
}
function wkoShellPath(input) {
  const t = process.platform === "win32" ? String(input).replaceAll("/", "\\") : String(input);
  if (path.win32.dirname(t) !== ".") {
    if (t.startsWith("/") && shellWinName(t) === "bash") return gitBashPath() || t;
    return t;
  }
  if (shellWinName(t) === "bash") return gitBashPath() || findExecutableOnPath(t) || t;
  return findExecutableOnPath(t) || t;
}
function isAcceptableShell(p) {
  const n = shellWinName(p);
  return n !== "fish" && n !== "nu";
}
function tkoShellPath(input) {
  const t = wkoShellPath(input);
  if (path.isAbsolute(t)) {
    try { if (fs.statSync(t)?.isFile()) return t; } catch { /* ignore */ }
    return undefined;
  }
  return findExecutableOnPath(t) ?? undefined;
}
function gruShellCandidates() {
  const raw = [findExecutableOnPath("pwsh"), findExecutableOnPath("powershell"), gitBashPath(), process.env.COMSPEC || "cmd.exe"]
    .filter(Boolean)
    .map(wkoShellPath);
  return Array.from(new Set(raw));
}
function resolveHostShellPath(configShell) {
  const e = (typeof configShell === "string" && configShell) || process.env.SHELL || "";
  if (e && isAcceptableShell(e)) {
    const r = tkoShellPath(e);
    if (r) return r;
  }
  return gruShellCandidates()[0] || "";
}

// 不得 export：Kilo vE2 加载器会把模块里每个导出的函数都当插件工厂调用一遍
// （与包装函数不同引用 → 钩子被重复注册两份）。实现保持模块私有，只导出包装后的工厂。
const PermissionGuardImpl = async (ctx) => {
  const client = ctx?.client;
  // sessionID → { v, ts, fail } 缓存（有界 256；正常结果 TTL 10min，超时/请求失败短 TTL 30s），
  // 同 session in-flight 合并，避免 session.get 挂起时每轮 prompt 重复阻塞 ~1.5s。
  const exploreSessionCache = new Map();
  const exploreLookupInflight = new Map();
  const EXPLORE_CACHE_TTL_MS = 600_000;
  const EXPLORE_FAIL_TTL_MS = 30_000;
  const EXPLORE_LOOKUP_TIMEOUT_MS = 1500;
  const lookupExploreSession = async (sid) => {
    if (!sid || typeof client?.session?.get !== "function") return false;
    const key = String(sid);
    const hit = exploreSessionCache.get(key);
    if (hit && Date.now() - hit.ts < (hit.fail ? EXPLORE_FAIL_TTL_MS : EXPLORE_CACHE_TTL_MS)) return hit.v;
    const pending = exploreLookupInflight.get(key);
    if (pending) return pending;
    let job;
    job = (async () => {
      let timer;
      try {
        const timeoutP = new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), EXPLORE_LOOKUP_TIMEOUT_MS);
          if (typeof timer?.unref === "function") timer.unref();
        });
        const res = await Promise.race([
          Promise.resolve().then(() => client.session.get({ path: { id: key } })).catch(() => null),
          timeoutP,
        ]);
        const store = (v, fail) => {
          if (exploreSessionCache.size >= 256) {
            const oldest = exploreSessionCache.keys().next().value;
            exploreSessionCache.delete(oldest);
          }
          exploreSessionCache.set(key, { v, ts: Date.now(), fail });
          return v;
        };
        if (!res || typeof res !== "object") return store(false, true);
        return store(isExploreSessionRow(res), false);
      } catch {
        return false;
      } finally {
        if (timer) clearTimeout(timer);
        if (exploreLookupInflight.get(key) === job) exploreLookupInflight.delete(key);
      }
    })();
    exploreLookupInflight.set(key, job);
    return job;
  };

  // 禁用态每工厂实例 stderr 告警一次：静默放行必须可观测（防变量被环境继承后长期失效）。
  let disabledWarned = false;
  let capturedPermission = null;
  let capturedRawPermission = null;
  let capturedAgentPermissions = null;
  let capturedShell = "";
  let capturedDefaultAgent = "code";
  let shellModeCacheKey = null;
  let shellModeCacheVal = "";
  let permissionFetch = null;
  let permissionFetchAt = 0;
  const PERMISSION_FETCH_RETRY_MS = 5000;
  const applyCapturedConfig = (cfg) => {
    if (!cfg || typeof cfg !== "object") return;
    if ("permission" in cfg) {
      capturedRawPermission = cfg.permission ?? null;
      capturedPermission = normalizePermissionConfig(cfg.permission);
    }
    if (cfg.agent && typeof cfg.agent === "object" && !Array.isArray(cfg.agent)) capturedAgentPermissions = cfg.agent;
    if (typeof cfg.shell === "string") capturedShell = cfg.shell;
    if (typeof cfg.default_agent === "string" && cfg.default_agent.trim()) capturedDefaultAgent = cfg.default_agent.trim();
    shellModeCacheKey = null;
  };
  const ensurePermissionCaptured = async () => {
    if (capturedPermission || capturedRawPermission !== null) return;
    try {
      const clientCfg = ctx?.client?.config ?? ctx?.config;
      const get = clientCfg?.get;
      if (typeof get !== "function") return;
      if (permissionFetch && Date.now() - permissionFetchAt < PERMISSION_FETCH_RETRY_MS) {
        await permissionFetch;
        return;
      }
      permissionFetchAt = Date.now();
      permissionFetch = (async () => {
        let timer = null;
        try {
          const timeoutP = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500); });
          const res = await Promise.race([Promise.resolve().then(() => get.call(clientCfg)), timeoutP]);
          const cfg = res?.data ?? res;
          if (cfg && typeof cfg === "object" && capturedRawPermission === null) applyCapturedConfig(cfg);
        } catch { /* fail-closed：取不到配置维持硬拦截 */ }
        finally { if (timer) clearTimeout(timer); }
      })();
      await permissionFetch;
    } catch { /* fail-closed */ }
  };

  // shellMode 镜像宿主 ShellTool 的 j5r(config.shell) 解析结果再判 bash/ps（cmd/zsh/sh 等 fail-closed 返回 ""）。
  const resolveShellMode = () => {
    const key = capturedShell || process.env.SHELL || "";
    if (shellModeCacheKey === key) return shellModeCacheVal;
    const resolved = resolveHostShellPath(capturedShell || undefined);
    const mode = shellModeForExecutable(resolved || "");
    shellModeCacheKey = key;
    shellModeCacheVal = mode;
    return mode;
  };

  // 带硬超时的 Promise 包装：计时器保持 ref（防事件循环排空导致悬挂 Promise 永不返回），
  // 一旦 settle 立即 clearTimeout（不留尾计时器拖慢进程退出）；超时/拒绝均 resolve(null)。
  const withDeadline = (promise, ms): Promise<any> => new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, ms);
    Promise.resolve(promise).then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(null); } },
    );
  });

  const DEFER_LOOKUP_TIMEOUT_MS = 1500;
  let agentsInflight = null; // 仅 in-flight 合并，不做跨调用 TTL 缓存（避免配置/agent 权限修改后 15s 内误用旧 allow 规则 defer）
  const getAgentsList = () => {
    if (agentsInflight) return agentsInflight;
    agentsInflight = (async () => {
      try {
        const res = await withDeadline(Promise.resolve().then(() => client.app.agents()), DEFER_LOOKUP_TIMEOUT_MS);
        const list = Array.isArray(res) ? res : (res && typeof res === "object" && Array.isArray(res.data) ? res.data : null);
        if (!list) return null;
        return list;
      } catch {
        return null;
      } finally {
        agentsInflight = null;
      }
    })();
    return agentsInflight;
  };

  // 解析当前会话生效的宿主规则集 { ruleset, hardRuleset }；任何上下文不确定一律返回 null（fail-closed 不 defer）。
  const loadEffectiveRulesForCall = async (input) => {
    if (typeof client?.session?.get === "function") {
      const sid = input?.sessionID;
      if (typeof sid !== "string" || !sid.trim()) return null;
      if (typeof client?.app?.agents !== "function") return null;
      const [sessRes, agentsList] = await Promise.all([
        withDeadline(Promise.resolve().then(() => client.session.get({ path: { id: sid } })).catch(() => null), DEFER_LOOKUP_TIMEOUT_MS),
        getAgentsList(),
      ]);
      if (!sessRes || typeof sessRes !== "object" || sessRes.error || !Array.isArray(agentsList)) return null;
      const row = sessRes.data && typeof sessRes.data === "object" ? sessRes.data : sessRes;
      if (!row || typeof row !== "object" || Array.isArray(row) || row.error) return null;
      const rowAgent = typeof row.agent === "string" && row.agent.trim()
        ? row.agent.trim()
        : (typeof row.mode === "string" && row.mode.trim() ? row.mode.trim() : "");
      const inputAgent = typeof input?.agent === "string" && input.agent.trim() ? input.agent.trim() : "";
      // 宿主 tool.execute.before 不携带 agent，规则集按会话当前 agent（session 行）取；两者都有但冲突时 fail-closed。
      if (inputAgent && rowAgent && inputAgent !== rowAgent) return null;
      const agentName = rowAgent || inputAgent;
      if (!agentName) return null;
      const sessionRules = row.permission == null ? [] : (Array.isArray(row.permission) ? row.permission : null);
      if (!sessionRules) return null;
      const agentObj = agentsList.find((a) => a && a.name === agentName)
        ?? agentsList.find((a) => a && typeof a.name === "string" && a.name.toLowerCase() === agentName.toLowerCase());
      if (!agentObj || !Array.isArray(agentObj.permission)) return null;
      return buildEffectiveRules(agentObj.permission, sessionRules, agentName);
    }
    // 离线回退（宿主无 session.get API）：仅在捕获到 permission 配置时合并全局 + config.agent[name].permission 预判。
    if (capturedRawPermission === null || capturedRawPermission === undefined) return null;
    const agentName = (typeof input?.agent === "string" && input.agent.trim()) ? input.agent.trim() : (capturedDefaultAgent || "code");
    let agentEntry = null;
    if (capturedAgentPermissions) {
      const key = Object.prototype.hasOwnProperty.call(capturedAgentPermissions, agentName)
        ? agentName
        : Object.keys(capturedAgentPermissions).find((k) => k.toLowerCase() === agentName.toLowerCase());
      if (key !== undefined && capturedAgentPermissions[key] && typeof capturedAgentPermissions[key] === "object") {
        agentEntry = capturedAgentPermissions[key];
      }
    }
    const globalRules = permissionToRuleset(capturedRawPermission);
    const agentRules = permissionToRuleset(agentEntry?.permission);
    return buildEffectiveRules([...globalRules, ...agentRules], [], agentName);
  };

  // canDeferBash/canDeferRead 仅在工具确实命中动态守护规则时才懒调用；每次工具调用内 memoize，
  // 正常未命中命令零 session.get / app.agents 开销。--auto 无人值守永不 defer（静态 ask 在 --auto 下等同 allow）。
  const makeBashDeferChecker = (tool, cmd, input) => {
    let memo = null;
    return () => {
      if (memo) return memo;
      memo = (async () => {
        if (tool !== "bash" || unattendedAutoActive()) return false;
        const mode = resolveShellMode();
        if (!mode) return false;
        const s = pureBashHostPattern(cmd, mode);
        if (!s || s !== cmd) return false;
        const eff = await loadEffectiveRulesForCall(input);
        if (!eff) return false;
        // 单个 [s] 已由文法实证属于宿主 patterns；宿主 ye 一旦因 s=ask 置 true 便不再复位。
        // 或用户已在会话中对该命令显式点过「始终允许」（session allow），非 --auto 下尊重授权。
        return canHostPromptDefer("bash", [s], eff.ruleset, eff.hardRuleset)
          || sessionAllowedByUser("bash", [s], eff.ruleset, eff.hardRuleset);
      })();
      return memo;
    };
  };
  const makeReadDeferChecker = (tool, input) => {
    const cache = new Map();
    return (p) => {
      if (cache.has(p)) return cache.get(p);
      const job = (async () => {
        if (tool !== "read" || unattendedAutoActive()) return false;
        const pats = pureReadHostPatterns(p, ctx?.directory, ctx?.worktree);
        if (!pats.length) return false;
        const eff = await loadEffectiveRulesForCall(input);
        if (!eff) return false;
        return canHostPromptDefer("read", pats, eff.ruleset, eff.hardRuleset)
          || sessionAllowedByUser("read", pats, eff.ruleset, eff.hardRuleset);
      })();
      cache.set(p, job);
      return job;
    };
  };
  return {
    config: async (config) => {
      try {
        applyCapturedConfig(config ?? {});
        if (!config || !("permission" in config)) {
          capturedRawPermission = null;
          capturedPermission = null;
        }
      } catch {
        capturedPermission = null;
        capturedRawPermission = null;
      }
    },
    "experimental.chat.system.transform": async (input, output) => {
      try {
        if (process.env.KILO_PERMISSION_GUARD_DISABLE === "1") return;
        if (!output || !Array.isArray(output.system)) return;
        const direct = input?.agent;
        if (typeof direct === "string" && direct.trim()) {
          appendExploreSystemNote(output, isExploreAgentName(direct));
          return;
        }
        appendExploreSystemNote(output, await lookupExploreSession(input?.sessionID));
      } catch { /* fail-open：提示词追加异常绝不阻断对话 */ }
    },
    "tool.execute.before": async (input, output) => {
      if (process.env.KILO_PERMISSION_GUARD_DISABLE === "1") {
        if (!disabledWarned) {
          disabledWarned = true;
          console.warn("[permission-guard] ⚠️ 已被 KILO_PERMISSION_GUARD_DISABLE=1 一键禁用：危险命令与凭证路径不再拦截（仅限临时排障；删除该变量并重启宿主后恢复）");
        }
        return;
      }
      await ensurePermissionCaptured();
      const tool = input?.tool;
      const args = output?.args;
      // 长时 task 子代理硬约束（2026-10-01 反向审查必修项）：父会话 180s 内未见工具回执
      // 会触发 turn hard-limit（kilocode#12706）把子代理整条标 interrupted。提示词层保不住
      // LLM 估时，只有权限层能兜——未显式 background:true 的 task 拒绝，强制走 background
      // 由完成通知交付，父会话不挂等待遇窗。与 INSTRUCTIONS.md「>2min 必须 background」纪律同源。
      if (tool === "task") {
        const bg = args?.background;
        // 严格白名单（层3审查必修②）：仅 true 或 trim+lower 后恰为 "true" 视为背景。
        // 黑名单（"false"/"0" 之外全 truthy 放行）会把 "yes"/1 等也当背景——虽然方向
        // 无害，但守卫语义应只认规范形态；其余一切形态 → 未声明背景（拒绝路径，
        // 多一次显式重试的成本换掉判定歧义）。
        const isBackground = bg === true
          || (typeof bg === "string" && bg.trim().toLowerCase() === "true");
        if (!isBackground) {
          const text = `${args?.description ?? ""} ${args?.prompt ?? ""}`.toLowerCase();
          // 短任务豁免（r2 修正 + 层3复审必修①）：
          //   - 中文分支不得带 \b（CJK 之间 \b 恒不成立，「秒级检查」原样误拦）；
          //   - 分钟类只认显式短时长枚举（半/一/两/[12]），带前置非数字守卫——
          //     「30分钟以内」「12分钟以内」不得借「2分钟以内」子串假放行；
          //     守卫用 (?:^|[^0-9]) 而非 lookbehind（层3复审：兼容旧 V8 无 (?<!) 语法）；
          //   - 英文分支带边界且防子串假放行（quickly/fast-forward/short-circuit/mapping
          //     都是不相干描述词），只留 quick(?!ly)/trivial 两个低碰撞词。
          const explicitlyShort = /秒级|秒内|半分钟|(?:^|[^0-9])(?:一|两|[12])分钟(?:内|以内)|<[=\s]*[12]\s*分钟|\bquick(?!ly)\b|\btrivial\b/.test(text);
          if (!explicitlyShort) {
            throw new Error(
              `blocked by permission-guard: task 未显式声明 background:true 且未明确说明任务极短（秒级/两分钟以内）——` +
              `父会话 180s 硬上限（kilocode#12706）会掐死未在窗口内交付的子代理。请加 background:true 重试，由完成通知交付结果。`
            );
          }
        }
      }
      const bashLike = tool === "bash" || tool === "shell";
      const fileLike = tool === "read" || tool === "edit" || tool === "write" || tool === "list" || tool === "grep";
      if (!bashLike && !fileLike) return;

      // 命令行/路径只解析一次（r5 性能：原实现在 bash 分支对同一命令行重复解析两遍）；
      // cands 统一按 ADS/提供器/尾点归一形态复核，工具参数（read/edit/list/grep）与 bash 抽取候选同一口径。
      const cmd = bashLike ? bashString(args) : "";
      const rawCands = bashLike
        ? pathsInCommand(cmd)
        : [...pathsFrom(args), ...(tool === "grep" ? grepIncludeCandidates(args) : [])];
      const cands = [...new Set(rawCands.map(normalizeFsPathForMatch).filter(Boolean))];

      const canDeferBash = makeBashDeferChecker(tool, cmd, input);
      const canDeferRead = makeReadDeferChecker(tool, input);

      if (bashLike) {
        const wtWhy = gitWorktreeConstantBlockReason(cmd);
        if (wtWhy && !(await canDeferBash())) {
          throw new Error(
            `blocked by permission-guard: ${wtWhy} 属于不可逆高危命令（动态守护，非静态规则）。如确需执行，请人工在终端执行。`
          );
        }
        const pubWhy = packagePublishBlockReason(cmd);
        if (pubWhy && !(await canDeferBash())) {
          throw new Error(
            `blocked by permission-guard: ${pubWhy} 属于不可逆高危命令（动态守护，非静态规则）。如确需执行，请人工在终端执行。`
          );
        }
        const rmPsWhy = forEachShellTokens(cmd, (tokens) => rmRecursiveForceInTokens(tokens) || psRemoveItemRecurseForceInTokens(tokens));
        if (rmPsWhy && !(await canDeferBash())) {
          throw new Error(
            `blocked by permission-guard: ${rmPsWhy} 属于不可逆高危命令（动态守护，非静态规则）。如确需执行，请人工在终端执行。`
          );
        }
        for (const rule of DENY_BASH) {
          if (rule.re.test(cmd) && !(await canDeferBash())) {
            throw new Error(
              `blocked by permission-guard: ${rule.why} 属于不可逆高危命令（动态守护，非静态规则）。如确需执行，请人工在终端执行。`
            );
          }
        }
        // --auto 无人值守附加护栏：静态 ask 在 --auto 下等同 allow，在此兜底拦不可逆/外发操作
        // （交互模式不进入，保持原有 ask 人工确认语义）。放在 DENY_BASH 之后，常时规则优先命中。
        if (unattendedAutoActive()) {
          const autoWhy = autoUnattendedBlockReason(cmd);
          if (autoWhy) {
            throw new Error(
              `blocked by permission-guard: --auto 无人值守模式下 ${autoWhy} 不可自动批准（交互模式本为 ask 人工确认）。请改用只读/可逆方式或交由人工执行。`
            );
          }
        }
        // 受保护文件 × 写操作：堵住「edit deny 被 bash 绕过」的通道
        if (isWriteCommand(cmd)) {
          for (const p of cands) {
            if (isProtected(p)) {
              throw new Error(
                `blocked by permission-guard: 受保护文件 ${p} 不允许通过 shell 改写（锁文件/agent 状态应由包管理器维护）。`
              );
            }
          }
        }
      }

      // 敏感凭证目录：交互模式下若宿主原生权限层必弹窗确认（canDefer*，含 shellMode/pattern 保真与
      // read 相对路径镜像）或用户已显式点过「始终允许」（sessionAllowedByUser，仅 source=session 的 allow），
      // 则放行到原生弹窗或尊重用户授权；宿主因静态 allow 会静默放行（非用户 session 授权）与 --auto 仍硬拦。
      // grep 的宿主 session 权限只绑定搜索表达式 pattern，不绑定 path/include；仅凭 pattern 的
      // session allow 不足以授权凭证路径读取（防一次普通搜索授权被复用为读取 .env/.npmrc），
      // 故 grep/edit/write/list 命中凭证路径一律硬拦，无 defer。
      // 路径匹配同时覆盖工具参数与 bash 命令行（cp ~/.ssh/id_rsa 这类）
      for (const p of cands) {
        if (ENV_TEMPLATE.test(p)) continue; // 模板型 .env 变体放行（只含占位符，非机密）
        for (const re of SECRET_PATH) {
          if (!re.test(p)) continue;
          const deferOk = tool === "read" ? await canDeferRead(p) : bashLike ? await canDeferBash() : false;
          if (deferOk) break;
          throw new Error(
            `blocked by permission-guard: 拒绝访问凭证/密钥路径 ${p}（动态守护）。`
          );
        }
      }
      // 受保护文件的 read 不禁（允许查看），但 edit/write 一律拒绝
      if (tool === "edit" || tool === "write") {
        for (const p of cands) {
          if (isProtected(p)) {
            throw new Error(
              `blocked by permission-guard: 受保护文件 ${p} 不允许直接改写（锁文件/agent 状态）。`
            );
          }
        }
      }
    },
  };
};

// never-throw 包装（爆炸半径收口，2026-09-22）：工厂抛错 → Kilo 插件注册表留洞 →
// config hook 级联 → provider 列表全挂 → 模型选择器空。工厂期异常只禁用本插件。
export const PermissionGuard = async (ctx = {}) => {
  try {
    return await PermissionGuardImpl(ctx);
  } catch (e) {
    console.error("[permission-guard] init failed (插件已降级禁用，provider 不受影响):", e?.message ?? e);
    return {};
  }
};

// 工具函数经 _export 普通对象暴露（无 server 属性，加载器不当作插件工厂调用）
export const _export = {
  unattendedAutoActive,
  autoUnattendedBlockReason,
  permissionGlobMatch,
  evaluatePermissionRules,
  normalizePermissionConfig,
  pureBashHostPattern,
  permissionToRuleset,
  evaluateHostRule,
  hardenHostRule,
  hostNeverSilentAllows,
  canHostPromptDefer,
  sessionAllowedByUser,
  buildEffectiveRules,
  shellModeForExecutable,
  pureReadHostPatterns,
  isExploreAgentName,
  isExploreSessionRow,
  appendExploreSystemNote,
  EXPLORE_SYSTEM_NOTE,
};
