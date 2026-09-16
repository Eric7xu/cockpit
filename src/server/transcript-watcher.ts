import { existsSync, type FSWatcher, watch } from "node:fs";
import type { ChatMessage } from "@/types";
import { getTranscriptPath, loadTranscript, resolveTranscriptPath } from "./transcript";

const DEBOUNCE_MS = 250;
const POLL_INTERVAL_MS = 500;

export class TranscriptWatcher {
  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSize = 0;
  private stopped = false;
  private filePath: string;

  constructor(
    private readonly sessionId: string,
    private readonly cwd: string,
    private readonly onUpdate: (messages: ChatMessage[], lastUsage: { used: number; total: number } | null) => void,
  ) {
    this.filePath = resolveTranscriptPath(sessionId, cwd) ?? getTranscriptPath(sessionId, cwd);
  }

  start(): void {
    if (existsSync(this.filePath)) {
      this.watchWithInotify();
    } else {
      this.watchWithPoll();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    await this.reload();
  }

  private watchWithInotify(): void {
    try {
      this.watcher = watch(this.filePath, () => this.scheduleReload());
    } catch {
      this.watchWithPoll();
    }
  }

  private watchWithPoll(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.stopped) return;
      const resolved = resolveTranscriptPath(this.sessionId, this.cwd);
      if (!resolved) return;
      this.filePath = resolved;
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      this.watchWithInotify();
      this.scheduleReload();
    }, POLL_INTERVAL_MS);
  }

  private scheduleReload(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reload(), DEBOUNCE_MS);
  }

  private async reload(): Promise<void> {
    try {
      const result = await loadTranscript(this.sessionId, this.cwd, { tailLines: 150 });
      if (result.totalSize !== this.lastSize) {
        this.lastSize = result.totalSize;
        this.onUpdate(result.messages, result.lastUsage);
      }
    } catch {
      if (!this.stopped) {
        this.timer = setTimeout(() => this.reload(), 100);
      }
    }
  }
}
