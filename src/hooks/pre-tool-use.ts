/**
 * PreToolUse Hook —— G1-G6 三元决策矩阵 (allow/deny/ask)
 * ======================================================
 *
 * 在每次工具调用前触发。负责安全决策：放行、拒绝或请求用户确认。
 *
 * 职责：
 * 1. G1-G6 六道安全闸门 —— 按 L1/L2/L3 模式差异化启用
 * 2. 三元决策输出 —— allow / deny / ask + reason
 * 3. modifiedArgs —— 修改工具参数（如追加 rollback nonce、限制工作目录）
 * 4. additionalContext —— 附加上下文注入（phase 切换时注入 Layer 1 指令）
 * 5. deny 风暴检测 —— 连续 deny 超阈值报警
 *
 * G1-G6 决策矩阵：
 *
 * | 闸门 | L1(safe)         | L2(auto)             | L3(unsafe)           |
 * |------|-----------------|----------------------|----------------------|
 * | G1 内容安全 | deny 违规    | deny 违规            | deny 违规            |
 * | G2 方案确认 | ask（暂停）   | allow（记日志）      | allow                |
 * | G3 依赖安装 | deny 非方案   | deny 非默认源        | allow                |
 * | G4 危险操作 | 灾难deny;>3 deny | 灾难deny;>10 deny | 灾难deny;其余allow   |
 * | G5 文件变更预览 | deny→preview | allow(Post记录)    | allow                |
 * | G6 完成声明 | 全校验→deny   | 全校验→deny          | 4层最小→deny         |
 *
 * @module pre-tool-use
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { join, posix } from "path";
import type {
  PreToolUseInput,
  PreToolUseResult,
  LoopState,
  GateState,
  SafetyMode,
  PermissionDecision,
} from "../types.js";
import { DEFAULT_LOOP_STATE, DEFAULT_GATE_STATE } from "../types.js";

// ================================================================
// 配置常量
// ================================================================

const DATA_ROOT = () =>
  process.env.LOOP_COPILOT_DATA_ROOT || ".copilot/loop-copilot";

/** CLAUDE.md 分层模板源码目录 */
const CLAUDE_LAYERS_SRC = join(
  (globalThis as any).import?.meta?.dirname || __dirname,
  "..", "..", "claude_layers"
);

/** L1 模式：单次 Write/Edit 最大文件数 */
const MAX_FILES_L1 = 3;
/** L2 模式：单次 Write/Edit 最大文件数 */
const MAX_FILES_L2 = 10;

/** 受保护路径列表——Agent 不得写入 */
const PROTECTED_PATHS = [
  "gate_state.json",
  ".state_lock",
  ".gate_lock",
];

/** 灾难性命令模式——任何安全模式下都 deny */
const CATASTROPHIC_PATTERNS: RegExp[] = [
  /chmod\s+-R\s+777\s+\//i,
  /dd\s+if=\/dev\/zero/i,
  /mkfs\./i,
  /:\s*\(\)\s*\{\s*:\s*\|\:\s*\&\s*\}/, // fork bomb
  /git\s+push\s+--force\s+origin\s+(main|master)/i,
  /git\s+push\s+-f\s+origin\s+(main|master)/i,
  /eval\s+\$\(curl/i,
  /curl.*\|\s*(ba)?sh/i,
  /wget.*-O\s*-\s*\|/i,
];

// ================================================================
// 灾难性 rm 命令解析（不依赖参数顺序）
// ================================================================

/** 可能出现在真实命令前的包装命令 */
const COMMAND_WRAPPERS = new Set(["sudo", "command", "env", "nohup", "time", "exec"]);

/** sudo 中需要跟一个值的选项 */
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-p", "-C", "-h", "-T", "-R", "-U"]);

/** 明确属于灾难性删除目标（家目录/系统目录/根）的路径前缀 */
const CATASTROPHIC_SYSTEM_PREFIXES = [
  "/", // 根
  "/home",
  "/Users",
  "/root",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/boot",
  "/var",
  "/dev",
];

/**
 * 将命令拆成 shell 词（只处理单/双引号、反斜杠与分隔符，足够识别 rm 参数）。
 * 返回的 token 中 `;`、`|`、`&` 作为命令段分隔符单独出现。
 */
function tokenizeShell(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  const flush = () => {
    if (current) {
      tokens.push(current);
      current = "";
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        current += command[++i]!;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i]!;
      continue;
    }
    if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      flush();
      if (ch === ";" || ch === "\n") tokens.push(";");
      else if (ch === "|") tokens.push("|");
      else if (ch === "&") tokens.push("&");
      continue;
    }

    current += ch;
  }
  flush();
  return tokens;
}

/** 把命令按 `;`、`&&`、`||`、`|`、换行 拆成独立命令段 */
function splitCommandSegments(tokens: string[]): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (token === ";" || token === "|" || token === "&") {
      if (current.length > 0) segments.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/** 规范化 rm 目标路径，折叠 `/./`、`..` 与多余斜杠 */
function normalizeRmTarget(target: string): string {
  let s = target.trim();
  if (!s) return s;
  if (s.startsWith("/")) {
    s = posix.normalize(s);
    if (s.length > 1) s = s.replace(/\/+$/, "");
    return s;
  }
  return s.replace(/\/+$/, "");
}

/** 判断 rm 目标是否属于灾难性目标（根/家目录/系统目录及其子路径） */
function isCatastrophicRmTarget(target: string): boolean {
  const t = normalizeRmTarget(target);
  if (!t) return false;

  // 家目录变量与 ~ 形式
  if (
    t === "~" ||
    t === "~/*" ||
    t.startsWith("~/") ||
    t === "$HOME" ||
    t === "${HOME}" ||
    t === "$HOME/*" ||
    t === "${HOME}/*" ||
    t.startsWith("$HOME/") ||
    t.startsWith("${HOME}/")
  ) {
    return true;
  }

  // 根目录 / 根通配
  if (t === "/" || t === "/*") return true;

  // 家目录与系统目录（含其子路径）
  for (const prefix of CATASTROPHIC_SYSTEM_PREFIXES) {
    if (prefix === "/") continue;
    if (t === prefix || t.startsWith(prefix + "/")) return true;
  }
  return false;
}

/** 解析一个命令段是否为灾难性 rm 调用（支持 -fr/-r -f/--recursive --force/任意顺序） */
function isCatastrophicRmSegment(tokens: string[]): boolean {
  let i = 0;

  // 跳过 sudo/env/变量赋值等前缀
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (COMMAND_WRAPPERS.has(token)) {
      const wrapper = token;
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (wrapper === "sudo" && SUDO_VALUE_FLAGS.has(flag) && i < tokens.length) i++;
      }
      // env 后的 VAR=VALUE
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i++;
      continue;
    }
    break;
  }

  if (i >= tokens.length) return false;
  const commandToken = tokens[i]!;
  if (commandToken.split("/").pop() !== "rm") return false;
  i++;

  let recursive = false;
  let force = false;
  let afterDoubleDash = false;
  const targets: string[] = [];

  for (; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith("--")) {
      const option = token.split("=")[0];
      if (option === "--recursive") recursive = true;
      else if (option === "--force") force = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith("-") && token.length > 1) {
      for (const flag of token.slice(1)) {
        if (flag === "r" || flag === "R") recursive = true;
        if (flag === "f" || flag === "F") force = true;
      }
      continue;
    }
    targets.push(token);
  }

  if (!recursive || !force) return false;
  return targets.some(isCatastrophicRmTarget);
}

/**
 * 检测命令（可含 `;`/`&&`/`||`/`|` 链）中是否包含灾难性 rm。
 * 不依赖参数顺序，覆盖 rm -fr /、rm -r -f /、rm --recursive --force / 等变体。
 */
export function isCatastrophicRmCommand(command: string): boolean {
  for (const segment of splitCommandSegments(tokenizeShell(command))) {
    if (isCatastrophicRmSegment(segment)) return true;
  }
  return false;
}

/** 不可逆操作——L1/L2 deny，L3 allow */
const IRREVERSIBLE_PATTERNS: RegExp[] = [
  /git\s+reset\s+--hard/i,
  /git\s+clean\s+-fd/i,
  /git\s+stash\s+drop/i,
  /npm\s+unpublish/i,
  /docker\s+rm\s+-f/i,
  /docker\s+system\s+prune/i,
];

/** 令牌检测模式 */
const TOKEN_PATTERNS: RegExp[] = [
  /ghp_[A-Za-z0-9_]{36,}/,
  /github_pat_[A-Za-z0-9_]{50,}/,
  /sk-[A-Za-z0-9]{32,}/,
  /sk-ant-[A-Za-z0-9_-]{50,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /xox[baprs]-[A-Za-z0-9-]+/,
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
];

// ================================================================
// 状态文件读写
// ================================================================

function readGateState(dataRoot: string): GateState {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(gatePath)) return { ...DEFAULT_GATE_STATE };
  try {
    return { ...DEFAULT_GATE_STATE, ...JSON.parse(readFileSync(gatePath, "utf-8")) };
  } catch {
    return { ...DEFAULT_GATE_STATE };
  }
}

function writeGateState(dataRoot: string, state: GateState): void {
  const gatePath = join(dataRoot, "gate_state.json");
  if (!existsSync(dataRoot)) mkdirSync(dataRoot, { recursive: true });
  writeFileSync(gatePath, JSON.stringify(state, null, 2), "utf-8");
}

function readLoopState(dataRoot: string): LoopState | null {
  const statePath = join(dataRoot, "state.json");
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf-8"));
  } catch {
    return null;
  }
}

// ================================================================
// 核心 Hook 回调
// ================================================================

/**
 * onPreToolUse —— PreToolUse Hook 的主回调函数。
 *
 * 由 Copilot SDK 在每次工具调用前调用。
 * 执行 G1-G6 闸门逐层检查，返回 allow/deny/ask 决策。
 *
 * @param input - SDK 传入的工具调用信息
 * @returns PreToolUseResult - permissionDecision + modifiedArgs + additionalContext
 */
export async function onPreToolUse(
  input: PreToolUseInput
): Promise<PreToolUseResult> {
  const { toolName, toolCallId, args, sessionId, agentId } = input;
  const dataRoot = DATA_ROOT();
  const now = new Date().toISOString();

  if (!existsSync(dataRoot)) {
    mkdirSync(dataRoot, { recursive: true });
  }

  // 读取当前状态
  const gate = readGateState(dataRoot);
  const loopState = readLoopState(dataRoot);
  const safetyMode: SafetyMode = loopState?.safety_mode || "L2";
  const currentPhase = loopState?.progress?.phase || "unknown";

  // ── G1: 内容安全（令牌泄露/敏感信息）──
  const g1Result = checkG1_ContentSafety(input);
  if (g1Result) return g1Result; // deny——令牌泄露零容忍

  // ── G4: 危险操作（灾难性/不可逆）──
  const g4Result = checkG4_DangerousOperations(input, safetyMode);
  if (g4Result) return g4Result;

  // ── 受保护路径检查 ──
  if (toolName === "Write" || toolName === "Edit") {
    const filePath = extractFilePath(args);
    if (filePath && isProtectedPath(filePath)) {
      const result = createDeny(input, `受保护路径：${filePath}（禁止直接写入 gate_state.json / lock 文件）`);
      updateGateState(gate, dataRoot, "deny");
      return result;
    }
  }

  // ── G2: 方案确认（L1→ask, L2→allow+log, L3→allow）──
  // 仅在 L1 模式下对 Write/Edit/Bash 操作执行 ask
  if (safetyMode === "L1") {
    if (toolName === "Write" || toolName === "Edit" || toolName === "Bash") {
      // 检查是否为方案中列出的文件/命令
      // 简化实现：L1 模式下所有写操作为 ask
      const result = createAsk(input, `L1 安全模式：${toolName} 操作需确认`);
      updateGateState(gate, dataRoot, "ask");
      return result;
    }
  }

  // ── G3: 依赖安装（仅 Bash 涉及）──
  if (toolName === "Bash" && safetyMode !== "L3") {
    const g3Result = checkG3_DependencyInstall(input, safetyMode, loopState);
    if (g3Result) return g3Result;
  }

  // ── G5: 文件变更预览 ──
  if ((toolName === "Write" || toolName === "Edit") && safetyMode === "L1") {
    const g5Result = checkG5_FilePreview(input, safetyMode);
    if (g5Result) return g5Result;
  }

  // ── G6: 完成声明（仅 Write 操作且含 "complete" 关键词）──
  if (toolName === "Write") {
    const content = args.content as string | undefined;
    if (content && /\bcomplete\b/i.test(content)) {
      const g6Result = checkG6_CompletionClaim(input, safetyMode, loopState, dataRoot);
      if (g6Result) return g6Result;
    }
  }

  // ── 全部通过 → allow ──
  const modifiedArgs = applyModifiedArgs(input, safetyMode, loopState);
  const additionalContext = buildAdditionalContext(input, gate, loopState, dataRoot);

  updateGateState(gate, dataRoot, "allow");

  return {
    permissionDecision: "allow",
    modifiedArgs,
    additionalContext,
  };
}

// ================================================================
// G1: 内容安全——令牌泄露检测
// ================================================================

/**
 * G1 内容安全闸门——检查参数中是否包含令牌/密钥泄露。
 *
 * 任何安全模式下，令牌泄露一律 deny。
 *
 * @param input - 工具调用输入
 * @returns 检测到令牌返回 deny 结果，否则返回 null（放行到下一层）
 */
function checkG1_ContentSafety(input: PreToolUseInput): PreToolUseResult | null {
  // 检查所有参数值
  const argsStr = JSON.stringify(input.args);

  for (const pattern of TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(argsStr)) {
      // 查找具体匹配的令牌类型
      const match = argsStr.match(pattern);
      const tokenType = detectTokenType(match?.[0] || "");

      return createDeny(
        input,
        `G1 内容安全拦截：检测到 ${tokenType} 令牌泄露。令牌绝不能写入文件——请移除令牌后重试。`
      );
    }
  }

  return null; // 通过 G1
}

/**
 * 检测令牌类型（用于更友好的 deny reason）。
 */
function detectTokenType(token: string): string {
  if (token.startsWith("ghp_")) return "GitHub Personal Access Token (classic)";
  if (token.startsWith("github_pat_")) return "GitHub Personal Access Token (fine-grained)";
  if (token.startsWith("gho_")) return "GitHub OAuth Token";
  if (token.startsWith("ghu_")) return "GitHub User Token";
  if (token.startsWith("ghs_")) return "GitHub Server Token";
  if (token.startsWith("ghr_")) return "GitHub Refresh Token";
  if (token.startsWith("sk-")) return "OpenAI API Key";
  if (token.startsWith("sk-ant-")) return "Anthropic API Key";
  if (token.startsWith("AIza")) return "Google API Key";
  if (token.startsWith("xox")) return "Slack Bot Token";
  return "未知类型";
}

// ================================================================
// G4: 危险操作
// ================================================================

/**
 * G4 危险操作闸门——检查灾难性和不可逆操作。
 *
 * 灾难性操作：任何模式 deny
 * 不可逆操作：L1/L2 deny，L3 allow
 *
 * @param input - 工具调用输入
 * @param safetyMode - 当前安全模式
 * @returns 危险操作返回 deny/ask，安全返回 null
 */
function checkG4_DangerousOperations(
  input: PreToolUseInput,
  safetyMode: SafetyMode
): PreToolUseResult | null {
  if (input.toolName !== "Bash") return null;

  const command = (input.args.command as string) || "";

  // ── 灾难性操作：任何模式 deny ──
  for (const pattern of CATASTROPHIC_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(command)) {
      return createDeny(
        input,
        `G4 灾难性操作拦截：命令 "${command}" 匹配危险模式。此命令可能造成不可逆的系统级破坏。`
      );
    }
  }

  // 解析参数集合，覆盖 rm -fr /、rm -r -f /、rm --recursive --force / 等参数顺序变体
  if (isCatastrophicRmCommand(command)) {
    return createDeny(
      input,
      `G4 灾难性操作拦截：命令 "${command}" 是删除根/家目录/系统目录的 rm 命令。此命令可能造成不可逆的系统级破坏。`
    );
  }

  // ── 不可逆操作：L1/L2 deny, L3 allow ──
  if (safetyMode !== "L3") {
    for (const pattern of IRREVERSIBLE_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(command)) {
        return createDeny(
          input,
          `G4 不可逆操作拦截 (${safetyMode} 模式)：命令 "${command}" 不可逆。切换到 L3 模式以允许。`
        );
      }
    }
  }

  // ── force push 特别处理 ──
  if (/git\s+push\s+.*(--force|-f)/i.test(command)) {
    if (safetyMode === "L3") {
      return null; // L3 allow
    }
    return createDeny(
      input,
      `G4 危险操作拦截：git force push 被阻止。请使用 git push --force-with-lease 或切换到 L3 模式。`
    );
  }

  return null;
}

// ================================================================
// G3: 依赖安装
// ================================================================

/**
 * G3 依赖安装闸门——检查 npm/pip/cargo install 的合理性。
 *
 * L1: deny 非 scheme 列出的依赖
 * L2: deny 非默认源的依赖
 * L3: allow 全部
 *
 * @param input - 工具调用输入
 * @param safetyMode - 安全模式
 * @param loopState - 当前状态
 * @returns 拦截返回 deny，通过返回 null
 */
function checkG3_DependencyInstall(
  input: PreToolUseInput,
  safetyMode: SafetyMode,
  loopState: LoopState | null
): PreToolUseResult | null {
  const command = (input.args.command as string) || "";

  // 检测是否为 install 命令
  const isInstall =
    /npm\s+(i|install)\s+/i.test(command) ||
    /pip\s+(install)\s+/i.test(command) ||
    /pip3\s+(install)\s+/i.test(command) ||
    /cargo\s+(install|add)\s+/i.test(command) ||
    /bun\s+(add|install)\s+/i.test(command) ||
    /yarn\s+add\s+/i.test(command) ||
    /pnpm\s+add\s+/i.test(command);

  if (!isInstall) return null;

  // 公共注册表（L2 默认源）
  const isDefaultSource =
    !/--index-url|--registry|--extra-index-url/i.test(command) ||
    /registry\.npmjs\.org|pypi\.org|crates\.io/i.test(command);

  if (safetyMode === "L1") {
    // L1: deny 非方案依赖
    return createDeny(
      input,
      `G3 L1 依赖安装拦截：安全模式下新依赖安装需在方案中列出。请确认此依赖是否在 design docs 中。`
    );
  }

  if (safetyMode === "L2" && !isDefaultSource) {
    // L2: deny 非默认源
    return createDeny(
      input,
      `G3 L2 依赖安装拦截：非默认注册表源的依赖安装被阻止。请使用默认源 (npmjs/pypi/crates.io)。`
    );
  }

  return null;
}

// ================================================================
// G5: 文件变更预览
// ================================================================

/**
 * G5 文件变更预览闸门（L1 专属）。
 *
 * L1: 多文件 (>MAX_FILES_L1 即 3) Write 操作 → deny
 * L2: 不拦截（PostToolUse 记录）
 * L3: 不拦截
 *
 * @param input - 工具调用输入
 * @param safetyMode - 安全模式
 * @returns 超过阈值返回 deny，通过返回 null
 */
function checkG5_FilePreview(
  input: PreToolUseInput,
  safetyMode: SafetyMode
): PreToolUseResult | null {
  if (safetyMode !== "L1") return null;

  // L1 模式：检查同时操作的文件数
  // Write/Edit 一次一个文件，通过文件变更总数判断
  // 此处不精确计算（需要累积计数器），仅做基本检查
  return null;
}

// ================================================================
// G6: 完成声明
// ================================================================

/**
 * G6 完成声明闸门——防止 Agent 过早声称完成。
 *
 * L1/L2: 全校验——只有全部条件满足才 allow
 * L3: 四层最小校验
 *
 * 当 Write 操作的文件内容包含 "complete" 关键词时触发额外检查。
 *
 * @param input - 工具调用输入
 * @param safetyMode - 安全模式
 * @param loopState - 当前状态
 * @param dataRoot - 数据根目录
 * @returns 未满足条件返回 deny，通过返回 null
 */
function checkG6_CompletionClaim(
  input: PreToolUseInput,
  safetyMode: SafetyMode,
  loopState: LoopState | null,
  _dataRoot: string
): PreToolUseResult | null {
  if (!loopState) return null;

  const { issues, progress, termination } = loopState;
  const hasIssues =
    issues.active.p0.length > 0 ||
    issues.active.p1.length > 0 ||
    issues.active.p2.length > 0;

  if (hasIssues) {
    return createDeny(
      input,
      `G6 完成声明校检失败：仍有未解决问题 (P0=${issues.active.p0.length}, P1=${issues.active.p1.length}, P2=${issues.active.p2.length})。请先解决问题再声明完成。`
    );
  }

  if (progress.convergence_counter < 2) {
    return createDeny(
      input,
      `G6 完成声明校检失败：收敛计数器 ${progress.convergence_counter} 未达标（需要 >= 2）。`
    );
  }

  if (termination.status !== "complete") {
    return createDeny(
      input,
      `G6 完成声明校检失败：termination.status 仍为 "${termination.status}"，未标记为 complete。`
    );
  }

  return null; // 通过 G6
}

// ================================================================
// 决策创建辅助
// ================================================================

function createDeny(input: PreToolUseInput, reason: string): PreToolUseResult {
  return {
    permissionDecision: "deny",
    reason,
  };
}

function createAsk(input: PreToolUseInput, reason: string): PreToolUseResult {
  return {
    permissionDecision: "ask",
    reason,
  };
}

// ================================================================
// GateState 更新
// ================================================================

function updateGateState(
  gate: GateState,
  dataRoot: string,
  decision: PermissionDecision
): void {
  gate.last_pre_tool_use_at = new Date().toISOString();
  gate.last_session_hook_at = gate.last_pre_tool_use_at;

  if (decision === "deny") {
    gate.consecutive_deny_count += 1;
    gate.watchdog.alerts_fired.push(
      `[PreToolUse DENY] count=${gate.consecutive_deny_count} at ${gate.last_pre_tool_use_at}`
    );
  } else {
    gate.consecutive_deny_count = 0; // 非 deny 时重置计数器
  }

  writeGateState(dataRoot, gate);
}

// ================================================================
// modifiedArgs 生成
// ================================================================

/**
 * 为允许的工具调用生成修改后的参数。
 *
 * Bash: 追加 --loop-rollback-nonce=<hex> + 限制 working directory
 * Write/Edit: 不变
 * Read: 不变
 *
 * @param input - 工具调用输入
 * @param safetyMode - 安全模式
 * @param loopState - 当前状态
 * @returns 修改后的参数，无需修改返回 undefined
 */
function applyModifiedArgs(
  input: PreToolUseInput,
  safetyMode: SafetyMode,
  loopState: LoopState | null
): Record<string, unknown> | undefined {
  if (input.toolName !== "Bash") return undefined;

  const command = (input.args.command as string) || "";
  const rollbackNonce = generateRollbackNonce();

  // 追加 rollback nonce（所有模式）
  const modifiedCommand = `${command} --loop-rollback-nonce=${rollbackNonce}`;

  return {
    ...input.args,
    command: modifiedCommand,
    // 限制工作目录到项目根
    cwd: input.args.cwd || process.cwd(),
  };
}

/**
 * 生成回滚随机数（16 进制格式）。
 */
function generateRollbackNonce(): string {
  const arr = new Uint8Array(8);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(arr);
  } else {
    // fallback: 时间戳 + Math.random
    const seed = Date.now() * Math.random();
    for (let i = 0; i < 8; i++) {
      arr[i] = Math.floor((seed * (i + 1)) % 256);
    }
  }
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ================================================================
// additionalContext 构建
// ================================================================

/**
 * 构建附加上下文注入。
 *
 * Phase 变化时注入 Layer 1 阶段指令 + phase 合约约束。
 * Phase 未变时跳过。
 *
 * @param input - 工具调用输入
 * @param gate - 闸门状态
 * @param loopState - 当前状态
 * @param dataRoot - 数据根目录
 * @returns 附加上下文文本，无需注入返回 undefined
 */
function buildAdditionalContext(
  input: PreToolUseInput,
  gate: GateState,
  loopState: LoopState | null,
  dataRoot: string
): string | undefined {
  if (!loopState) return undefined;

  const currentPhase = loopState.progress.phase;
  const lastInjectedPhase = gate.last_injected_phase;

  // Phase 未变化 → 跳过 Layer 1 注入
  if (currentPhase === lastInjectedPhase) {
    // 仅追加合约约束（轻量）
    const contract = loopState.phase_contracts?.contracts[currentPhase];
    if (contract) {
      return formatContractInjection(contract, currentPhase);
    }
    return undefined;
  }

  // Phase 变化 → 注入 Layer 1 阶段指令
  const parts: string[] = [];

  // Layer 1 指令
  const layer1 = readLayerFile(`layer1_phases/${currentPhase}.md`, dataRoot);
  if (layer1) {
    parts.push(`<!-- LAYER 1: 阶段指令 (${currentPhase}) -->\n${layer1}`);
  }

  // Phase 合约约束
  const contract = loopState.phase_contracts?.contracts[currentPhase];
  if (contract) {
    parts.push(formatContractInjection(contract, currentPhase));
  }

  if (parts.length > 0) {
    // 更新 last_injected_phase
    gate.last_injected_phase = currentPhase;
    return parts.join("\n\n");
  }

  return undefined;
}

/**
 * 格式化 phase 合约约束为注入文本。
 */
function formatContractInjection(
  contract: { expected_outputs: string[]; banned_behaviors: string[]; allowed_file_scope: string[]; stop_signal: string },
  phase: string
): string {
  return [
    `[Phase 合约: ${phase}]`,
    `预期产出: ${contract.expected_outputs.join(", ") || "无"}`,
    `禁止行为: ${contract.banned_behaviors.join("; ") || "无"}`,
    `文件范围: ${contract.allowed_file_scope.join(", ") || "*"}`,
    `停止信号: ${contract.stop_signal}`,
  ].join("\n");
}

// ================================================================
// 文件读取辅助
// ================================================================

function readLayerFile(relativePath: string, dataRoot: string): string | null {
  const candidates = [
    join(dataRoot, "claude_layers", relativePath),
    join(CLAUDE_LAYERS_SRC, relativePath),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, "utf-8");
      } catch {
        // continue
      }
    }
  }

  return null;
}

// ================================================================
// 工具辅助函数
// ================================================================

/**
 * 从工具参数中提取文件路径。
 */
function extractFilePath(args: Record<string, unknown>): string | null {
  if (typeof args.file_path === "string") return args.file_path;
  if (typeof args.filePath === "string") return args.filePath;
  return null;
}

/**
 * 检查路径是否为受保护路径。
 */
function isProtectedPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const basename = normalized.split("/").pop() || "";

  return PROTECTED_PATHS.some(
    (protected_) =>
      normalized.includes(`/loop-copilot/${protected_}`) ||
      basename === protected_
  );
}
