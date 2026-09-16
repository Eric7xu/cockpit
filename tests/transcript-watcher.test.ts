import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockWatch = vi.fn();
const mockExistsSync = vi.fn();

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    watch: mockWatch,
    existsSync: mockExistsSync,
  };
});

const mockLoadTranscript = vi.fn();
const mockGetTranscriptPath = vi.fn().mockReturnValue("/tmp/test-transcript.jsonl");
const mockResolveTranscriptPath = vi.fn().mockReturnValue(null);

vi.mock("@/server/transcript", () => ({
  loadTranscript: mockLoadTranscript,
  getTranscriptPath: mockGetTranscriptPath,
  resolveTranscriptPath: mockResolveTranscriptPath,
}));

describe("TranscriptWatcher", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockResolveTranscriptPath.mockReset().mockReturnValue(null);
    mockLoadTranscript.mockResolvedValue({ messages: [], totalSize: 0, lastUsage: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses inotify when file exists", async () => {
    mockExistsSync.mockReturnValue(true);
    mockWatch.mockReturnValue({ close: vi.fn() });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(mockWatch).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await watcher.stop();
  });

  it("falls back to polling when file does not exist", async () => {
    mockExistsSync.mockReturnValue(false);
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(vi.getTimerCount()).toBe(1);
    expect(mockWatch).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("falls back to polling when watch throws", async () => {
    mockExistsSync.mockReturnValue(true);
    mockWatch.mockImplementation(() => {
      throw new Error("ENOSPC");
    });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(vi.getTimerCount()).toBe(1);
    await watcher.stop();
  });

  it("debounces reload on change events", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    mockLoadTranscript.mockResolvedValue({ messages: [{ id: "1" }], totalSize: 100, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();

    changeCallback!();
    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);

    expect(onUpdate).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });

  it("calls onUpdate when transcript size changes", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    const messages = [{ id: "1", role: "user" }];
    mockLoadTranscript.mockResolvedValue({ messages, totalSize: 500, lastUsage: { used: 10, total: 100 } });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();

    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);

    expect(onUpdate).toHaveBeenCalledWith(messages, { used: 10, total: 100 });
    await watcher.stop();
  });

  it("does not call onUpdate when size unchanged", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    mockLoadTranscript.mockResolvedValue({ messages: [], totalSize: 0, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();

    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);

    expect(onUpdate).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("retries on reload error", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    mockLoadTranscript
      .mockRejectedValueOnce(new Error("read fail"))
      .mockResolvedValue({ messages: [{ id: "1" }], totalSize: 100, lastUsage: null });
    const onUpdate = vi.fn();
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();

    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(150);

    expect(onUpdate).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });

  it("stop cleans up the poll timer", async () => {
    mockExistsSync.mockReturnValue(false);
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(vi.getTimerCount()).toBe(1);

    await watcher.stop();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("polling resolves and watches a transcript created at a fallback path", async () => {
    mockExistsSync.mockReturnValue(false);
    mockResolveTranscriptPath.mockReturnValueOnce(null).mockReturnValue("/tmp/redirected/session.jsonl");
    mockWatch.mockReturnValue({ close: vi.fn() });

    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    await vi.advanceTimersByTimeAsync(500);

    expect(mockResolveTranscriptPath).toHaveBeenLastCalledWith("sess-1", "/tmp");
    expect(mockWatch).toHaveBeenCalledWith("/tmp/redirected/session.jsonl", expect.any(Function));
    await watcher.stop();
  });
});
