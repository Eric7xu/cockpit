import { afterEach, describe, expect, it, vi } from "vitest";

const writes: string[] = [];
const mockPty = {
  write: vi.fn((data: string) => writes.push(data)),
  onData: vi.fn(),
  onExit: vi.fn(),
  resize: vi.fn(),
  kill: vi.fn(),
  pid: 999,
};

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => mockPty),
}));

import { spawn } from "node-pty";
import { PtySession } from "@/server/pty-session";

async function markReady(session: PtySession): Promise<void> {
  const internals = session as unknown as {
    ready: boolean;
    screen: { write: (value: string, callback: () => void) => void };
    recordScreenWrite: () => void;
  };
  internals.ready = true;
  await new Promise<void>((resolve) => {
    internals.screen.write(
      "\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ \r\n────────────────\r\n bypass permissions on (shift+tab to cycle) · ← for agents\x1b[2A",
      resolve,
    );
  });
  internals.recordScreenWrite();
}

async function paintScreen(session: PtySession, value: string): Promise<void> {
  const internals = session as unknown as {
    screen: { write: (text: string, callback: () => void) => void };
    recordScreenWrite: () => void;
  };
  await new Promise<void>((resolve) => {
    internals.screen.write(value, resolve);
  });
  internals.recordScreenWrite();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PtySession.sendText", () => {
  it("sends Ctrl+U before text to clear stale input", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });

    // Inject the mock PTY directly so we skip start() lifecycle
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);

    writes.length = 0;
    await session.sendText("hello");

    expect(writes[0]).toBe("\x15");
    expect(writes[1]).toBe("hello");
    expect(writes[2]).toBe("\r");
    expect(writes).toHaveLength(3);
  });

  it("submits workspace marker text when it is active editor input", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = "Accessing workspace: explain this marker";
    writes.length = 0;
    const sent = session.sendText(text);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", text]);

    const painting = paintScreen(
      session,
      `\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ ${text}\r\n────────────────\r\n bypass permissions on (shift+tab to cycle)\x1b[2A`,
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await sent;
    expect(writes).toEqual(["\x15", text, "\r"]);
  });

  it("submits text when the manual-mode footer contracts during editing", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    writes.length = 0;
    const sent = session.sendText("hello");
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", "hello"]);

    const painting = paintScreen(
      session,
      "\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ hello\r\n────────────────\r\n ⏸ manual mode on\x1b[2A",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await sent;
    expect(writes).toEqual(["\x15", "hello", "\r"]);
  });

  it("submits long input after the editor wraps onto continuation rows", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = "a".repeat(200);
    writes.length = 0;
    const sent = session.sendText(text);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", text]);

    const painting = paintScreen(
      session,
      `\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ ${text}\r\n────────────────\r\n bypass permissions on (shift+tab to cycle)\x1b[2A`,
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await sent;
    expect(writes).toEqual(["\x15", text, "\r"]);
  });

  it("does not mistake separator-like wrapped input for the editor border", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = `${"x".repeat(158)}────`;
    writes.length = 0;
    const sent = session.sendText(text);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", text]);

    const painting = paintScreen(
      session,
      `\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ ${text}\r\n────────────────\r\n bypass permissions on (shift+tab to cycle)\x1b[2A`,
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await sent;
    expect(writes).toEqual(["\x15", text, "\r"]);
  });

  it("does not mistake prompt-like wrapped input for the real prompt row", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = `${"x".repeat(158)}❯ copied`;
    writes.length = 0;
    const sent = session.sendText(text);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", text]);

    const painting = paintScreen(
      session,
      `\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ ${text}\r\n────────────────\r\n bypass permissions on (shift+tab to cycle)\x1b[2A`,
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await sent;
    expect(writes).toEqual(["\x15", text, "\r"]);
  });

  it("frames multi-line text as a bracketed paste and submits its collapsed editor state", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = "first line\n\nsecond line";
    writes.length = 0;
    const sent = session.sendText(text);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);

    const painting = paintScreen(
      session,
      "\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ [Pasted text #1 +2 lines] \r\n────────────────\r\n paste again to expand\x1b[2A",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await sent;
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`, "\r"]);
  });
  it("does not submit a stale collapsed paste after a trust dialog repaints above it", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = "first line\n\nsecond line";
    writes.length = 0;
    const sent = session.sendText(text);
    void sent.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);

    let painting = paintScreen(
      session,
      `\x1b[2J\x1b[H${"\r\n".repeat(10)}────────────────\r\n❯ [Pasted text #1 +2 lines] \r\n────────────────\r\n paste again to expand\x1b[2A`,
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    painting = paintScreen(
      session,
      "\x1b[HAccessing workspace: /tmp\r\nQuick safety check: Is this a project you created or one you trust?\r\n  1. No, exit\r\n❯ 2. Yes, I trust this folder\r\nEnter to confirm · Esc to cancel\x1b[12;1H",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    expect((session as unknown as { trustDialog: () => unknown }).trustDialog()).toMatchObject({ directory: "/tmp", selection: "yes" });
    await vi.runAllTimersAsync();

    await expect(sent).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);
  });

  it("does not submit when a trust dialog and stale editor repaint in one chunk", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    const text = "first line\n\nsecond line";
    writes.length = 0;
    const sent = session.sendText(text);
    void sent.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);

    const painting = paintScreen(
      session,
      "\x1b[2J\x1b[HAccessing workspace: /tmp\r\nQuick safety check: Is this a project you created or one you trust?\r\n  1. No, exit\r\n❯ 2. Yes, I trust this folder\r\nEnter to confirm · Esc to cancel\x1b[11;1H────────────────\r\n❯ [Pasted text #1 +2 lines] \r\n────────────────\r\n paste again to expand\x1b[2A",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    expect((session as unknown as { trustDialog: () => unknown }).trustDialog()).toMatchObject({ directory: "/tmp", selection: "yes" });
    await vi.runAllTimersAsync();

    await expect(sent).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);
  });

  it("does not submit while trust choices repaint below stale trust headers", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    let painting = paintScreen(
      session,
      "\x1b[2J\x1b[HAccessing workspace: /tmp\r\nQuick safety check: Is this a project you created or one you trust?",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    painting = paintScreen(
      session,
      "\x1b[11;1H────────────────\r\n❯ [Pasted text #1 +2 lines] \r\n────────────────\r\n paste again to expand\x1b[2A",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;

    const text = "first line\n\nsecond line";
    writes.length = 0;
    const sent = session.sendText(text);
    void sent.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);

    painting = paintScreen(session, "\x1b[3;1H  1. No, exit\r\n❯ 2. Yes, I trust this folder\x1b[12;1H");
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.runAllTimersAsync();

    await expect(sent).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);
  });

  it("does not submit when trust choices appear before the safety question", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    let painting = paintScreen(session, "\x1b[2J\x1b[HAccessing workspace: /tmp");
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    painting = paintScreen(
      session,
      "\x1b[11;1H────────────────\r\n❯ [Pasted text #1 +2 lines] \r\n────────────────\r\n paste again to expand\x1b[2A",
    );
    await vi.advanceTimersByTimeAsync(0);
    await painting;

    const text = "first line\n\nsecond line";
    writes.length = 0;
    const sent = session.sendText(text);
    void sent.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);

    painting = paintScreen(session, "\x1b[3;1H  1. No, exit\r\n❯ 2. Yes, I trust this folder\x1b[12;1H");
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.runAllTimersAsync();

    await expect(sent).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
    expect(writes).toEqual(["\x15", `\x1b[200~${text}\x1b[201~`]);
  });

  it("waits for a pending terminal paint before typing", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    const internals = session as unknown as { pty: typeof mockPty; pendingScreenWrites: number };
    internals.pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();
    internals.pendingScreenWrites = 1;

    writes.length = 0;
    const sent = session.sendText("hello");
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toEqual([]);

    internals.pendingScreenWrites = 0;
    await vi.advanceTimersByTimeAsync(1000);
    await sent;
    expect(writes).toEqual(["\x15", "hello", "\r"]);
  });

  it("does not type text when a dialog starts during the clear-line delay", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    writes.length = 0;
    const sent = session.sendText("do not leak this");
    void sent.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(["\x15"]);

    const painting = paintScreen(session, "\x1b[HAllow this extension?");
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(30);

    await expect(sent).rejects.toThrow(/not ready for input/);
    expect(writes).toEqual(["\x15"]);
  });

  it("does not press Enter when a dialog starts after the text is painted", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });
    (session as unknown as { pty: typeof mockPty }).pty = mockPty;
    await markReady(session);
    vi.useFakeTimers();

    writes.length = 0;
    const sent = session.sendText("do not submit this");
    void sent.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(30);
    expect(writes).toEqual(["\x15", "do not submit this"]);

    const painting = paintScreen(session, "\x1b[HAllow this extension?");
    await vi.advanceTimersByTimeAsync(0);
    await painting;
    await vi.advanceTimersByTimeAsync(300);

    await expect(sent).rejects.toThrow(/not ready for input/);
    expect(writes).toEqual(["\x15", "do not submit this"]);
  });
});

describe("PtySession.start spawn env", () => {
  it("suppresses the CLI resume picker via threshold overrides", async () => {
    const session = new PtySession({
      cwd: "/tmp",
      settingsPath: "/tmp/fake-settings.json",
    });

    const startPromise = session.start();
    // spawn and the onExit registration run synchronously inside start(); flag
    // the process as exited so the trust-dialog/REPL-ready waits bail out fast.
    const onExit = mockPty.onExit.mock.calls.at(-1)?.[0] as (info: { exitCode: number }) => void;
    onExit({ exitCode: 0 });
    await expect(startPromise).rejects.toThrow("exited during startup");

    const spawnOpts = vi.mocked(spawn).mock.calls.at(-1)?.[2] as { env: Record<string, string> };
    // Out-of-reach thresholds keep the "Resume from summary" picker from ever
    // rendering — its default option runs /compact, eating the first message
    // typed into it (see pty-session.ts start()).
    expect(spawnOpts.env.CLAUDE_CODE_RESUME_THRESHOLD_MINUTES).toBe("999999999");
    expect(spawnOpts.env.CLAUDE_CODE_RESUME_TOKEN_THRESHOLD).toBe("999999999");
  });
});
