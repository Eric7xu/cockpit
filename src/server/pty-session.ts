import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Terminal } from "@xterm/xterm";
import { type IPty, spawn } from "node-pty";

const TEXT_TO_ENTER_DELAY_MS = 300;
// Pause between the "clear line" write and typing the text. Sent back-to-back they
// reach the CLI in one read and the REPL's paste detection occasionally inserts the
// \x15 (Ctrl-U/kill-line) literally instead of acting on it, leaving a leading NAK in
// the submitted prompt (logged to the transcript, ~1% of sends) that also defeats
// optimistic-bubble dedup and renders a duplicate user message. The pause makes the
// \x15 land as its own keystroke, processed as kill-line before any text arrives.
const CLEAR_TO_TEXT_DELAY_MS = 30;
const TRUST_DIALOG_WINDOW_MS = 5000;
const REPL_READY_TIMEOUT_MS = 60_000;
// The REPL paints its UI in bursts: terminal setup escapes land first (~45
// bytes), the input box and footer follow a few hundred ms later, then output
// stops. Silence after that first burst is the positive signal that the paint
// finished, so readiness waits for a quiet gap instead of sleeping a flat two
// seconds. Measured on this box: ready at ~2.2s rather than ~3.5s, and a slow
// machine simply keeps waiting (up to the cap) instead of being declared ready
// mid-paint, which is what the flat sleep risked.
const REPL_QUIET_MS = 300;
const REPL_SETTLE_MAX_MS = 2000;
const REPL_POLL_MS = 50;
const SEND_SCREEN_SETTLE_TIMEOUT_MS = 1000;
const STARTUP_ERROR_MAX_CHARS = 1000;

type TrustDialogSelection = "no" | "yes";

export type WorkspaceTrustAuthorization = {
  directory: string;
  isStillAuthorized: () => boolean;
};

type WorkspaceTrustDialog = {
  directory: string;
  selection: TrustDialogSelection;
};

type DecisionDialogBlock = {
  lines: string[];
  start: number;
  end: number;
};

type ReplEditor = {
  end: number;
  generation: number;
  start: number;
};

function stripTerminalControls(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal OSC sequences
  const osc = /\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\|$)/g;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal CSI sequences
  const csi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal C1 OSC sequences
  const c1Osc = /\x9d(?:[^\x07\x1b\x9c]|\x1b(?!\\))*(?:\x07|\x9c|\x1b\\|$)/g;
  const c1Csi = /\x9b[0-?]*[ -/]*[@-~]/g;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: remaining C0 and C1 controls
  const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
  return value.replace(osc, "").replace(csi, "").replace(c1Osc, "").replace(c1Csi, "").replace(/\r/g, "\n").replace(controls, "");
}

function redactSensitiveValues(value: string, sensitiveValues: readonly string[]): string {
  return sensitiveValues
    .filter((secret) => secret.length >= 4)
    .sort((left, right) => right.length - left.length)
    .reduce((redacted, secret) => redacted.split(secret).join("[REDACTED]"), value);
}

function formatStartupOutput(value: string, sensitiveValues: readonly string[]): string {
  const redacted = redactSensitiveValues(stripTerminalControls(value), sensitiveValues)
    .replace(/[─━═┄┅┈┉]{3,}/gu, "")
    .replace(
      /["']?([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)["']?\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      "$1$2[REDACTED]",
    )
    .replace(/\b(authorization|proxy-authorization|x-api-key|api-key)\s*:\s*[^\r\n,;]+/gi, "$1: [REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bsk-ant-[A-Za-z0-9_-]+\b/g, "[REDACTED]");
  const useful = redacted
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[─━═┄┅┈┉╭╮╰╯│┃┌┐└┘├┤┬┴┼\s]+$/u.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return useful.length <= STARTUP_ERROR_MAX_CHARS ? useful : `…${useful.slice(-STARTUP_ERROR_MAX_CHARS)}`;
}

/**
 * The CLI is sitting on its workspace-trust dialog for `cwd` and cockpit is not
 * authorized to answer it. Typed so the session layer can offer the one-click
 * grant instead of surfacing a spawn failure nobody can act on.
 */
export class UntrustedWorkspaceError extends Error {
  constructor(readonly cwd: string) {
    super(`The Claude CLI does not trust ${cwd}`);
    this.name = "UntrustedWorkspaceError";
  }
}

export interface PtySessionOptions {
  cwd: string;
  settingsPath: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  bin?: string;
  cols?: number;
  rows?: number;
  onData?: (chunk: string) => void;
  onExit?: (info: { exitCode: number; signal?: number }) => void;
  workspaceTrustAuthorization?: WorkspaceTrustAuthorization;
}

export class PtySession {
  private pty: IPty | null = null;
  private buffer = "";
  private cols: number;
  private rows: number;
  private exited = false;
  private exitCode: number | null = null;
  private lastDataAt = 0;
  private pendingScreenWrites = 0;
  private screenGeneration = 0;
  private screenRows: string[];
  private rowGenerations: number[];
  private sensitiveEnvValues: string[] = [];
  private ready = false;
  private screenDisposed = false;
  private readonly screen: Terminal;
  private readonly opts: PtySessionOptions;

  constructor(opts: PtySessionOptions) {
    this.opts = opts;
    this.cols = opts.cols ?? 160;
    this.rows = opts.rows ?? 50;
    this.screen = new Terminal({ cols: this.cols, rows: this.rows, scrollback: 0 });
    this.screenRows = Array.from({ length: this.rows }, () => "");
    this.rowGenerations = Array.from({ length: this.rows }, () => 0);
  }

  get pid(): number {
    return this.pty?.pid ?? -1;
  }

  async start(): Promise<void> {
    if (this.pty) throw new Error("PtySession already started");

    const bin = this.opts.bin ?? "claude";
    const args = ["--verbose", "--settings", this.opts.settingsPath, ...(this.opts.extraArgs ?? [])];
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    // Drop any inherited 1M-context override BEFORE applying the caller's env, so a
    // CLAUDE_CODE_DISABLE_1M_CONTEXT sitting in cockpit's own environment can't pin
    // every session to 200k and defeat a 1m pick. The caller sets it per-session
    // via opts.env (200k → "1"; 1m → absent), which is applied on top here.
    delete env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    // The interactive CLI interposes a resume picker ("❯ Resume from summary
    // (recommended)" / "Resume full session as-is") when the transcript is older
    // than 70 minutes and estimated above 100k tokens. Cockpit types keystrokes
    // blind, so the trailing Enter of the first send lands on that menu and
    // confirms the highlighted default, which executes /compact — the message is
    // swallowed and the session compacts (the "magic /compact" bug). Both
    // thresholds are env-overridable, so push them out of reach and the picker
    // never renders; cockpit always resumes the full session and drives
    // compaction itself.
    env.CLAUDE_CODE_RESUME_THRESHOLD_MINUTES = "999999999";
    env.CLAUDE_CODE_RESUME_TOKEN_THRESHOLD = "999999999";
    Object.assign(env, this.opts.env ?? {});
    this.sensitiveEnvValues = Object.entries(env)
      .filter(([key, value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value.length >= 4)
      .map(([, value]) => value);

    const spawnFile = process.platform === "darwin" ? "/bin/zsh" : bin;
    const spawnArgs = process.platform === "darwin" ? ["-l", "-c", `exec ${[bin, ...args].map(shellQuote).join(" ")}`] : args;

    let diagInfo = `platform=${process.platform}, file=${spawnFile}, cwd=${this.opts.cwd}`;
    try {
      const exists = existsSync(spawnFile);
      diagInfo += `, exists=${exists}`;
      if (exists) {
        const real = realpathSync(spawnFile);
        const stat = statSync(real);
        const mode = `0${(stat.mode & 0o7777).toString(8)}`;
        diagInfo += `, realpath=${real}, mode=${mode}, size=${stat.size}`;
      }
    } catch (e) {
      diagInfo += `, diagError=${e instanceof Error ? e.message : String(e)}`;
    }
    console.log(`[pty-session] spawn diagnostic: ${diagInfo}`);
    console.log(`[pty-session] spawn args: ${JSON.stringify(spawnArgs).slice(0, 500)}`);
    console.log(`[pty-session] PATH: ${env.PATH?.split(":").slice(0, 10).join(":")}`);

    try {
      this.pty = spawn(spawnFile, spawnArgs, {
        name: "xterm-256color",
        cols: this.cols,
        rows: this.rows,
        cwd: this.opts.cwd,
        env,
      });
    } catch (err) {
      console.error(`[pty-session] spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`[pty-session] full diagnostic: ${diagInfo}`);
      throw err;
    }

    this.pty.onData((data) => {
      this.buffer += data;
      this.lastDataAt = Date.now();
      if (this.buffer.length > 64 * 1024) this.buffer = this.buffer.slice(-32 * 1024);
      this.pendingScreenWrites++;
      this.screen.write(data, () => {
        this.pendingScreenWrites--;
        this.recordScreenWrite();
      });
      this.opts.onData?.(data);
    });

    this.pty.onExit((info) => {
      this.exited = true;
      this.ready = false;
      this.exitCode = info.exitCode;
      this.opts.onExit?.(info);
      this.pty = null;
      this.disposeScreen();
    });

    await this.handleTrustDialog();
    await this.waitForReplReady();
    this.ready = true;
  }

  async sendText(text: string): Promise<void> {
    const pty = this.requirePty();
    const clearGeneration = await this.waitForReadyInputScreen();
    this.requireReadyInputGeneration(clearGeneration);
    pty.write("\x15");

    await sleep(CLEAR_TO_TEXT_DELAY_MS);
    const textGeneration = await this.waitForReadyInputScreen();
    this.requireReadyInputGeneration(textGeneration);
    // Frame multi-line input as an explicit bracketed paste (\e[200~ … \e[201~) so the
    // REPL keeps every embedded newline as literal content. Written raw, a multi-line
    // burst races the REPL's heuristic paste detection and gets mis-submitted — most
    // often as "/compact" — losing the message and firing a compaction (this was the
    // reported bug). The claude REPL buffers everything between the markers into one
    // literal pasted key (verified in the 2.1.216 binary), so slash/newline parsing
    // never runs on it. Single-line text keeps the exact prior path, which the send
    // tests already prove works.
    pty.write(text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text);

    await sleep(TEXT_TO_ENTER_DELAY_MS);
    const enterGeneration = await this.waitForReadyInputScreen();
    this.requireReadyInputGeneration(enterGeneration);
    pty.write("\r");
  }

  sendSlash(command: string): void {
    const c = command.startsWith("/") ? command : `/${command}`;
    this.requirePty().write(`${c}\r`);
  }

  sendKey(key: string): void {
    this.requirePty().write(key);
  }

  resize(cols: number, rows: number): void {
    if (!this.pty) return;
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    this.screen.resize(cols, rows);
    this.screenGeneration++;
    this.screenRows = this.readScreenRows();
    this.rowGenerations = Array.from({ length: rows }, () => this.screenGeneration);
    this.pty.resize(cols, rows);
  }

  kill(signal?: string): void {
    this.ready = false;
    if (!this.pty) {
      this.disposeScreen();
      return;
    }
    try {
      this.pty.kill(signal);
    } catch {
      // already dead
    }
    this.pty = null;
    this.disposeScreen();
  }

  private requirePty(): IPty {
    if (!this.pty) throw new Error("PtySession not started or already exited");
    return this.pty;
  }

  private async waitForReadyInputScreen(): Promise<number> {
    const deadline = Date.now() + SEND_SCREEN_SETTLE_TIMEOUT_MS;
    while (this.pendingScreenWrites > 0 && Date.now() < deadline) {
      await sleep(REPL_POLL_MS);
    }
    const generation = this.screenGeneration;
    this.requireReadyInputGeneration(generation);
    return generation;
  }

  private requireReadyInputGeneration(generation: number): void {
    if (this.pendingScreenWrites > 0 || this.screenGeneration !== generation) {
      throw new Error("Claude terminal screen changed before input could be sent");
    }
    if (this.trustDialog()) throw new UntrustedWorkspaceError(this.opts.cwd);
    if (this.trustDialogMayBeRendering()) throw new UntrustedWorkspaceError(this.opts.cwd);
    if (this.blockingDialogIsCurrent()) throw new Error("Claude CLI is waiting on an interactive dialog");
    if (!this.ready || !this.replIsReady()) throw new Error("Claude REPL is not ready for input");
  }

  private readScreenRows(): string[] {
    const active = this.screen.buffer.active;
    return Array.from({ length: this.screen.rows }, (_, row) => active.getLine(row)?.translateToString(true) ?? "");
  }

  private recordScreenWrite(): void {
    const rows = this.readScreenRows();
    const generation = ++this.screenGeneration;
    this.rowGenerations = rows.map((line, row) => (line === this.screenRows[row] ? (this.rowGenerations[row] ?? 0) : generation));
    this.screenRows = rows;
  }

  private rowRangeGeneration(start: number, end: number): number {
    return Math.max(0, ...this.rowGenerations.slice(start, end + 1));
  }

  private currentScreen(): string {
    return this.readScreenRows().join("\n").trimEnd();
  }

  private screenLines(value = this.currentScreen()): string[] {
    return value.split("\n");
  }

  private flatScreen(value = this.currentScreen()): string {
    return value.replace(/\s+/g, "").toLowerCase();
  }

  private isTrustDialogFragment(value: string): boolean {
    const flat = this.flatScreen(value);
    return (
      flat.includes("quicksafetycheck:isthisaproject") ||
      (flat.includes("accessingworkspace:") && (flat.includes("no,exit") || flat.includes("yes,itrustthisfolder")))
    );
  }

  private lastMeaningfulRow(lines: readonly string[]): number {
    for (let index = lines.length - 1; index >= 0; index--) {
      if (lines[index].trim()) return index;
    }
    return -1;
  }

  private decisionFooterStart(lines: readonly string[], end: number): number | null {
    for (let start = Math.max(0, end - 2); start <= end; start++) {
      const flat = lines
        .slice(start, end + 1)
        .join("")
        .replace(/\s+/g, "")
        .toLowerCase();
      if (/enterto[a-z]/.test(flat) && flat.endsWith("esctocancel")) return start;
    }
    return null;
  }

  private decisionBlocks(value = this.currentScreen()): DecisionDialogBlock[] {
    const lines = this.screenLines(value);
    const end = this.lastMeaningfulRow(lines);
    const blocks: DecisionDialogBlock[] = [];
    let blockStart = 0;

    for (let row = 0; row <= end; row++) {
      const footerStart = this.decisionFooterStart(lines, row);
      if (footerStart === null) continue;
      blocks.push({ lines, start: blockStart, end: row });
      blockStart = row + 1;
    }
    return blocks;
  }

  private currentDecisionBlock(value = this.currentScreen()): DecisionDialogBlock | null {
    const lines = this.screenLines(value);
    const end = this.lastMeaningfulRow(lines);
    const blocks = this.decisionBlocks(value);
    for (let index = blocks.length - 1; index >= 0; index--) {
      if (blocks[index].end === end) return blocks[index];
    }
    return null;
  }

  private replEditor(value = this.currentScreen()): ReplEditor | null {
    const lines = this.screenLines(value);
    const end = this.lastMeaningfulRow(lines);
    if (end < 0) return null;

    const separator = (line: string) => {
      const trimmed = line.trim();
      return trimmed.length >= 3 && /^[─━═┄┅┈┉]+$/u.test(trimmed);
    };

    let promptRow = -1;
    for (let index = end; index >= 0; index--) {
      if (/^\s*❯(?:\s|$)/u.test(lines[index]) && separator(lines[index - 1] ?? "")) {
        promptRow = index;
        break;
      }
    }
    if (promptRow < 0) return null;

    let lowerSeparatorRow = -1;
    for (let index = end; index > promptRow; index--) {
      if (separator(lines[index])) {
        lowerSeparatorRow = index;
        break;
      }
    }
    const cursorRow = this.screen.buffer.active.cursorY;
    if (lowerSeparatorRow < 0 || cursorRow < promptRow || cursorRow >= lowerSeparatorRow) return null;

    const footer = lines
      .slice(lowerSeparatorRow + 1, end + 1)
      .join("")
      .replace(/\s+/g, "")
      .toLowerCase();
    if (!footer.includes("shift+tabtocycle") && !footer.includes("manualmodeon") && !footer.includes("pasteagaintoexpand")) {
      return null;
    }

    return {
      end: lowerSeparatorRow,
      generation: this.rowRangeGeneration(promptRow - 1, end),
      start: promptRow - 1,
    };
  }

  private blockingDialogIsCurrent(value = this.currentScreen()): boolean {
    if (this.currentDecisionBlock(value)) return true;
    const editor = this.replEditor(value);
    return (
      editor !== null &&
      this.decisionBlocks(value).some(
        (block) => block.end < editor.start && this.rowRangeGeneration(block.start, block.end) >= editor.generation,
      )
    );
  }

  private newerTrustContentIsVisible(value: string, editor: ReplEditor): boolean {
    const lines = this.screenLines(value);
    const end = this.lastMeaningfulRow(lines);
    for (let row = 0; row <= end; row++) {
      const line = this.flatScreen(lines[row]);
      if (!line.includes("accessingworkspace:") && !line.includes("quicksafetycheck:isthisaproject")) continue;
      if (row >= editor.start && row <= editor.end) continue;
      const regionEnd = row < editor.start ? editor.start - 1 : end;
      if (this.rowRangeGeneration(row, regionEnd) >= editor.generation) return true;
    }
    return false;
  }

  private replIsReady(value = this.currentScreen()): boolean {
    const editor = this.replEditor(value);
    return editor !== null && !this.blockingDialogIsCurrent(value) && !this.newerTrustContentIsVisible(value, editor);
  }

  private trustDialog(value = this.currentScreen()): WorkspaceTrustDialog | null {
    const currentBlock = this.currentDecisionBlock(value);
    if (currentBlock) return this.parseTrustDialog(currentBlock);

    const editor = this.replEditor(value);
    if (!editor) return null;
    const currentBlocks = this.decisionBlocks(value).filter(
      (block) => block.end < editor.start && this.rowRangeGeneration(block.start, block.end) >= editor.generation,
    );
    for (let index = currentBlocks.length - 1; index >= 0; index--) {
      const dialog = this.parseTrustDialog(currentBlocks[index]);
      if (dialog) return dialog;
    }
    return null;
  }

  private parseTrustDialog(block: DecisionDialogBlock): WorkspaceTrustDialog | null {
    const lines = block.lines.slice(block.start, block.end + 1);
    const modal = lines.join("\n");
    const flat = this.flatScreen(modal);
    const accessAt = flat.indexOf("accessingworkspace:");
    const questionAt = flat.indexOf("quicksafetycheck:isthisaprojectyoucreatedoroneyoutrust?");
    const noAt = flat.indexOf("no,exit");
    const yesAt = flat.indexOf("yes,itrustthisfolder");
    const enterAt = flat.lastIndexOf("entertoconfirm");
    const cancelAt = flat.lastIndexOf("esctocancel");
    const lastChoiceEnd = Math.max(noAt + "no,exit".length, yesAt + "yes,itrustthisfolder".length);
    if (
      accessAt < 0 ||
      questionAt <= accessAt ||
      noAt <= questionAt ||
      yesAt <= questionAt ||
      enterAt <= Math.max(noAt, yesAt) ||
      cancelAt <= enterAt ||
      flat.slice(lastChoiceEnd, enterAt) !== ""
    ) {
      return null;
    }

    const selectedNo = /❯\s*(?:\d+\.\s*)?no,\s*exit/i.test(modal);
    const selectedYes = /❯\s*(?:\d+\.\s*)?yes,\s*i\s*trust\s*this\s*folder/i.test(modal);
    if (selectedNo === selectedYes) return null;

    const accessLine = lines.findIndex((line) => /accessing\s*workspace\s*:/i.test(line));
    if (accessLine < 0) return null;

    const pathParts: string[] = [];
    const colonAt = lines[accessLine].indexOf(":");
    const sameLine = colonAt >= 0 ? lines[accessLine].slice(colonAt + 1).trim() : "";
    if (sameLine) pathParts.push(sameLine);
    for (let index = accessLine + 1; index < lines.length; index++) {
      if (/quick\s*safety\s*check/i.test(lines[index])) break;
      const part = lines[index].trim();
      if (part) pathParts.push(part);
    }
    const directory = pathParts.join("").trim();
    if (!directory) return null;

    return { directory, selection: selectedYes ? "yes" : "no" };
  }

  private trustDialogMayBeRendering(): boolean {
    const value = this.currentScreen();
    const editor = this.replEditor(value);
    if (editor && this.newerTrustContentIsVisible(value, editor)) return true;

    const lines = this.screenLines(value);
    const end = this.lastMeaningfulRow(lines);
    return this.isTrustDialogFragment(lines.slice(Math.max(0, end - 9), end + 1).join("\n"));
  }

  private trustDialogIsAuthorized(dialog: WorkspaceTrustDialog): boolean {
    const authorization = this.opts.workspaceTrustAuthorization;
    if (!authorization || !path.isAbsolute(dialog.directory)) return false;
    try {
      return realpathSync(dialog.directory) === authorization.directory && authorization.isStillAuthorized();
    } catch {
      return false;
    }
  }

  private requireAuthorizedTrustDialog(selection?: TrustDialogSelection): WorkspaceTrustDialog {
    const dialog = this.trustDialog();
    if (!dialog || (selection && dialog.selection !== selection) || !this.trustDialogIsAuthorized(dialog)) {
      throw new UntrustedWorkspaceError(this.opts.cwd);
    }
    return dialog;
  }

  private async handleTrustDialog(): Promise<void> {
    const deadline = Date.now() + TRUST_DIALOG_WINDOW_MS;
    while (Date.now() < deadline) {
      if (this.exited) return;
      if (this.pendingScreenWrites > 0) {
        await sleep(REPL_POLL_MS);
        continue;
      }
      const dialog = this.trustDialog();
      if (dialog) {
        if (!this.trustDialogIsAuthorized(dialog)) throw new UntrustedWorkspaceError(this.opts.cwd);
        await this.confirmAuthorizedTrust(dialog.selection);
        return;
      }
      if (this.replIsReady()) return;
      await sleep(REPL_POLL_MS);
    }

    if (this.trustDialogMayBeRendering()) throw new UntrustedWorkspaceError(this.opts.cwd);
  }

  private async confirmAuthorizedTrust(selection: TrustDialogSelection): Promise<void> {
    if (selection === "no") {
      this.requireAuthorizedTrustDialog("no");
      this.requirePty().write("\x1b[B");
      const selected = await this.waitForTrustSelection();
      if (selected !== "yes") throw new UntrustedWorkspaceError(this.opts.cwd);
    }

    this.requireAuthorizedTrustDialog("yes");
    this.requirePty().write("\r");
    await this.waitForTrustDialogToClear();
  }

  private async waitForTrustSelection(): Promise<TrustDialogSelection | null> {
    const deadline = Date.now() + TRUST_DIALOG_WINDOW_MS;
    while (Date.now() < deadline) {
      if (this.exited) return null;
      if (this.pendingScreenWrites === 0) {
        const dialog = this.trustDialog();
        if (dialog?.selection === "yes" && this.trustDialogIsAuthorized(dialog)) return "yes";
      }
      await sleep(REPL_POLL_MS);
    }
    return null;
  }

  private async waitForTrustDialogToClear(): Promise<void> {
    const deadline = Date.now() + TRUST_DIALOG_WINDOW_MS;
    while (Date.now() < deadline) {
      if (this.exited) return;
      if (this.pendingScreenWrites === 0) {
        if (this.replIsReady()) return;
        const dialog = this.trustDialog();
        if (dialog && !this.trustDialogIsAuthorized(dialog)) throw new UntrustedWorkspaceError(this.opts.cwd);
      }
      await sleep(REPL_POLL_MS);
    }
    throw new UntrustedWorkspaceError(this.opts.cwd);
  }

  private async waitForReplReady(): Promise<void> {
    const deadline = Date.now() + REPL_READY_TIMEOUT_MS;
    const failIfExited = () => {
      if (this.exited) {
        throw new Error(
          `claude exited during startup (code=${this.exitCode}, output=${formatStartupOutput(this.buffer, this.sensitiveEnvValues)})`,
        );
      }
    };
    while (Date.now() < deadline) {
      failIfExited();
      if (this.pendingScreenWrites === 0) {
        const dialog = this.trustDialog();
        if (dialog) {
          if (!this.trustDialogIsAuthorized(dialog)) throw new UntrustedWorkspaceError(this.opts.cwd);
          await this.confirmAuthorizedTrust(dialog.selection);
          failIfExited();
          continue;
        }
        if (this.replIsReady()) {
          await this.waitForPaintToSettle();
          failIfExited();
          if (this.pendingScreenWrites === 0 && this.replIsReady()) return;
        }
      }
      await sleep(REPL_POLL_MS);
    }
    throw new Error(
      `Timed out after ${REPL_READY_TIMEOUT_MS}ms waiting for claude REPL (output=${formatStartupOutput(this.buffer, this.sensitiveEnvValues)})`,
    );
  }

  private async waitForPaintToSettle(): Promise<void> {
    const cap = Date.now() + REPL_SETTLE_MAX_MS;
    while (Date.now() < cap) {
      if (this.exited) return;
      if (this.pendingScreenWrites === 0 && Date.now() - this.lastDataAt >= REPL_QUIET_MS) return;
      await sleep(REPL_POLL_MS);
    }
  }

  private disposeScreen(): void {
    if (this.screenDisposed) return;
    this.screenDisposed = true;
    this.screen.dispose();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellQuote(s: string): string {
  if (!/[\s"'\\$`!#&|;()<>]/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}
