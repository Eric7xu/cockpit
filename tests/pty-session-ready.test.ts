// Startup-readiness tests. The REPL paints in bursts and cockpit used to sleep
// a flat 2s after the first bytes; readiness now waits for the paint to go
// quiet, so these cases pin both the "don't return mid-paint" and the "don't
// wait longer than needed" halves of that trade.
import { beforeEach, describe, expect, it, vi } from "vitest";

type DataHandler = (chunk: string) => void;
type ExitHandler = (info: { exitCode: number; signal?: number }) => void;

let dataHandler: DataHandler | null = null;
let exitHandler: ExitHandler | null = null;

const mockPty = {
  write: vi.fn(),
  onData: vi.fn((cb: DataHandler) => {
    dataHandler = cb;
  }),
  onExit: vi.fn((cb: ExitHandler) => {
    exitHandler = cb;
  }),
  resize: vi.fn(),
  kill: vi.fn(),
  pid: 4242,
};

vi.mock("node-pty", () => ({ spawn: vi.fn(() => mockPty) }));
vi.mock("node:fs", () => ({
  existsSync: () => true,
  realpathSync: (p: string) => p,
  statSync: () => ({ mode: 0o755, size: 100 }),
}));

import { PtySession, type PtySessionOptions } from "@/server/pty-session";

function newSession(overrides: Partial<PtySessionOptions> = {}): PtySession {
  dataHandler = null;
  exitHandler = null;
  return new PtySession({ cwd: "/tmp", settingsPath: "/tmp/settings.json", bin: "/bin/claude", ...overrides });
}

/** A complete current REPL screen, including its stable input footer. */
const REPL_SCREEN =
  "\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ \r\n────────────────\r\n bypass permissions on (shift+tab to cycle) · ← for agents\x1b[2A";
const MANUAL_REPL_SCREEN =
  "\x1b[2J\x1b[H\r\n\r\n\r\n────────────────\r\n❯ \r\n────────────────\r\n ⏸ manual mode on · ? for shortcuts · ← for agents\x1b[2A";

function emit(chunk: string): void {
  dataHandler?.(chunk);
}

beforeEach(() => {
  mockPty.write.mockClear();
});

describe("PtySession startup readiness", () => {
  it("waits for the paint to go quiet before reporting ready", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      // Let start() reach its first poll so the data handler is registered.
      await vi.advanceTimersByTimeAsync(0);

      emit(REPL_SCREEN);
      let settled = false;
      void started.then(
        () => {
          settled = true;
        },
        () => undefined,
      );

      // Still painting: more output keeps arriving inside the quiet window.
      await vi.advanceTimersByTimeAsync(200);
      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(200);
      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(false);

      // Output stops: the quiet gap elapses and startup completes.
      await vi.advanceTimersByTimeAsync(400);
      await started;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns well before the old flat settle when the REPL paints in one burst", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(REPL_SCREEN);

      let settled = false;
      void started.then(
        () => {
          settled = true;
        },
        () => undefined,
      );

      // The flat sleep this replaced was 2000ms; a quiet REPL is ready far sooner.
      await vi.advanceTimersByTimeAsync(600);
      expect(settled).toBe(true);
      await started;
    } finally {
      vi.useRealTimers();
    }
  });

  it("recognizes the complete manual-mode editor footer", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(MANUAL_REPL_SCREEN);

      await vi.advanceTimersByTimeAsync(600);
      await expect(started).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up waiting for quiet at the cap when output never stops", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(REPL_SCREEN);

      let settled = false;
      void started.then(
        () => {
          settled = true;
        },
        () => undefined,
      );

      // A REPL that chatters forever must not stall the spawn: keep it noisy
      // past the cap and startup still completes.
      for (let i = 0; i < 30; i++) {
        emit(REPL_SCREEN);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(settled).toBe(true);
      await started;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when the CLI exits during startup", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      const assertion = expect(started).rejects.toThrow(/exited during startup/);
      await vi.advanceTimersByTimeAsync(0);

      emit(REPL_SCREEN);
      exitHandler?.({ exitCode: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("sanitizes and redacts useful startup errors", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({
        env: {
          OPENROUTER_API_KEY: "sk-or-v1-live-secret",
          ANTHROPIC_AUTH_TOKEN: "opaque-auth-token-value",
        },
      });
      const started = session.start().catch((error: unknown) => error as Error);
      await vi.advanceTimersByTimeAsync(0);

      emit(
        `${"startup-noise ".repeat(300)}\x1b]0;Claude Code\x07\x1b[31m0;C1 secret title32m────────────\nAuthentication failed: invalid credentials\nANTHROPIC_API_KEY=sk-ant-secret-value\nANTHROPIC_AUTH_TOKEN: colon-secret\nOpenRouter rejected API key sk-or-v1-live-secret\nAuth token opaque-auth-token-value expired\n{"clientSecret":"json-secret"}\nAuthorization: Basic header-secret\x1b[0m`,
      );
      exitHandler?.({ exitCode: 1 });
      await vi.advanceTimersByTimeAsync(1000);

      const result = await started;
      expect(result).toBeInstanceOf(Error);
      if (!(result instanceof Error)) throw new Error("expected startup to fail");
      expect(result.message).toContain("Authentication failed: invalid credentials");
      expect(result.message).toContain("ANTHROPIC_API_KEY=[REDACTED]");
      expect(result.message).toContain("ANTHROPIC_AUTH_TOKEN:[REDACTED]");
      expect(result.message).toContain("clientSecret:[REDACTED]");
      expect(result.message).toContain("Authorization: [REDACTED]");
      expect(result.message).not.toContain("sk-ant-secret-value");
      expect(result.message).not.toContain("colon-secret");
      expect(result.message).not.toContain("json-secret");
      expect(result.message).not.toContain("header-secret");
      expect(result.message).not.toContain("sk-or-v1-live-secret");
      expect(result.message).not.toContain("opaque-auth-token-value");
      expect(result.message).not.toContain("C1 secret title");
      expect(result.message).not.toContain("\x1b");
      expect(result.message).not.toContain("");
      expect(result.message).not.toContain("");
      expect(result.message).not.toContain("");
      expect(result.message).not.toContain("────────────");
      expect(result.message.length).toBeLessThanOrEqual(1100);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PtySession workspace trust", () => {
  const TRUST_DIALOG_NO_SELECTED =
    "\x1b[2J\x1b[H\x1b[?25l────────────\nAccessingworkspace:\n/tmp\n\nQuicksafetycheck:Isthisaprojectyoucreatedoroneyoutrust?\n\n❯No,exit\nYes,Itrustthisfolder\n\nEntertoconfirm·Esctocancel\n";
  const TRUST_DIALOG_YES_SELECTED =
    "\x1b[2J\x1b[H\x1b[?25l────────────\nAccessingworkspace:\n/tmp\n\nQuicksafetycheck:Isthisaprojectyoucreatedoroneyoutrust?\n\nNo,exit\n❯Yes,Itrustthisfolder\n\nEntertoconfirm·Esctocancel\n";
  const AUTHORIZATION = {
    directory: "/tmp",
    isStillAuthorized: () => true,
  };

  it("refuses the default No selection without sending input when the directory is unauthorized", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      started.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      emit(TRUST_DIALOG_NO_SELECTED);
      await vi.advanceTimersByTimeAsync(250);

      await expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
      expect(mockPty.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a selected Yes without sending input when the directory is unauthorized", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      started.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      emit(TRUST_DIALOG_YES_SELECTED);
      await vi.advanceTimersByTimeAsync(250);

      await expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
      expect(mockPty.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a chunked dialog to be complete before refusing it", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      started.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);

      const splitAt = TRUST_DIALOG_NO_SELECTED.indexOf("Entertoconfirm");
      emit(TRUST_DIALOG_NO_SELECTED.slice(0, splitAt));
      await vi.advanceTimersByTimeAsync(400);
      expect(mockPty.write).not.toHaveBeenCalled();

      emit(TRUST_DIALOG_NO_SELECTED.slice(splitAt));
      await vi.advanceTimersByTimeAsync(250);
      await expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
      expect(mockPty.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a trust dialog that appears after the initial detection window", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      const failure = expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
      await vi.advanceTimersByTimeAsync(5100);

      emit(TRUST_DIALOG_NO_SELECTED);
      await vi.advanceTimersByTimeAsync(250);

      await failure;
      expect(mockPty.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not mistake unrelated trust or Yes text for the workspace dialog", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit("Welcome. Trust settings loaded. Yes, startup can continue.".padEnd(140, "-"));
      await vi.advanceTimersByTimeAsync(700);

      let settled = false;
      void started.then(
        () => {
          settled = true;
        },
        () => undefined,
      );
      expect(settled).toBe(false);
      expect(mockPty.write).not.toHaveBeenCalled();

      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(700);
      await expect(started).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not answer or type through an unrelated startup dialog", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      const failure = expect(started).rejects.toThrow(/exited during startup/);
      await vi.advanceTimersByTimeAsync(0);
      emit("Allow this extension?\n❯ No\nYes, allow once\nEnter to confirm · Esc to cancel".padEnd(140, "-"));
      await vi.advanceTimersByTimeAsync(6000);

      let settled = false;
      void started.then(
        () => {
          settled = true;
        },
        () => undefined,
      );
      expect(settled).toBe(false);
      expect(mockPty.write).not.toHaveBeenCalled();

      exitHandler?.({ exitCode: 1 });
      await vi.advanceTimersByTimeAsync(100);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves from No to Yes and confirms only for an explicitly authorized directory", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(TRUST_DIALOG_NO_SELECTED);
      await vi.advanceTimersByTimeAsync(250);
      expect(mockPty.write).toHaveBeenCalledTimes(1);
      expect(mockPty.write).toHaveBeenLastCalledWith("\x1b[B");

      emit(TRUST_DIALOG_YES_SELECTED);
      await vi.advanceTimersByTimeAsync(250);
      expect(mockPty.write).toHaveBeenCalledTimes(2);
      expect(mockPty.write).toHaveBeenLastCalledWith("\r");

      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(700);
      await expect(started).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("confirms an already-selected Yes only for an explicitly authorized directory", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(TRUST_DIALOG_YES_SELECTED);
      await vi.advanceTimersByTimeAsync(250);
      expect(mockPty.write).toHaveBeenCalledTimes(1);
      expect(mockPty.write).toHaveBeenLastCalledWith("\r");

      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(700);
      await expect(started).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recognizes the numbered workspace trust dialog", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(
        "\x1b[2J\x1b[HAccessing workspace: /tmp\nQuick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit\nEnter to confirm · Esc to cancel",
      );
      await vi.advanceTimersByTimeAsync(250);

      expect(mockPty.write).toHaveBeenCalledTimes(1);
      expect(mockPty.write).toHaveBeenLastCalledWith("\r");

      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(700);
      await expect(started).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an authorized session when the dialog names a different directory", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      started.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      emit(TRUST_DIALOG_YES_SELECTED.replace("/tmp", "/untrusted/other"));
      await vi.advanceTimersByTimeAsync(250);

      await expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
      expect(mockPty.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks authorization before confirming a changed selection", async () => {
    vi.useFakeTimers();
    try {
      let authorized = true;
      const session = newSession({
        workspaceTrustAuthorization: {
          directory: "/tmp",
          isStillAuthorized: () => authorized,
        },
      });
      const started = session.start();
      started.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      emit(TRUST_DIALOG_NO_SELECTED);
      await vi.advanceTimersByTimeAsync(250);
      expect(mockPty.write).toHaveBeenLastCalledWith("\x1b[B");

      authorized = false;
      emit(TRUST_DIALOG_YES_SELECTED);
      await vi.advanceTimersByTimeAsync(5500);

      await expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError" });
      expect(mockPty.write).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not act on trust text erased before an unrelated dialog", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      const failure = expect(started).rejects.toThrow(/exited during startup/);
      await vi.advanceTimersByTimeAsync(0);
      emit(`${TRUST_DIALOG_YES_SELECTED}\x1b[2J\x1b[HEnable this extension?\n❯ Yes\nNo\nEnter to confirm · Esc to cancel`);
      await vi.advanceTimersByTimeAsync(6000);

      expect(mockPty.write).not.toHaveBeenCalled();
      exitHandler?.({ exitCode: 1 });
      await vi.advanceTimersByTimeAsync(100);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not combine a stale trust dialog with a newer decision dialog", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      const failure = expect(started).rejects.toThrow(/exited during startup/);
      await vi.advanceTimersByTimeAsync(0);
      emit(`${TRUST_DIALOG_YES_SELECTED}\nEnable this extension?\n❯ Yes\nNo\nEnter to confirm · Esc to cancel`);
      await vi.advanceTimersByTimeAsync(6000);

      expect(mockPty.write).not.toHaveBeenCalled();
      exitHandler?.({ exitCode: 1 });
      await vi.advanceTimersByTimeAsync(100);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not complete stale partial trust text with another dialog's footer", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession({ workspaceTrustAuthorization: AUTHORIZATION });
      const started = session.start();
      const failure = expect(started).rejects.toMatchObject({ name: "UntrustedWorkspaceError", cwd: "/tmp" });
      await vi.advanceTimersByTimeAsync(0);
      const partialTrust = TRUST_DIALOG_YES_SELECTED.slice(0, TRUST_DIALOG_YES_SELECTED.indexOf("Entertoconfirm"));
      emit(`${partialTrust}Enable this extension?\n❯ Yes\nNo\nEnter to confirm · Esc to cancel`);
      await vi.advanceTimersByTimeAsync(6000);

      expect(mockPty.write).not.toHaveBeenCalled();
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["cycle footer", REPL_SCREEN],
    ["manual footer", MANUAL_REPL_SCREEN],
  ])("does not treat an old %s as ready after a new dialog starts rendering", async (_name, screen) => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      const failure = expect(started).rejects.toThrow(/exited during startup/);
      await vi.advanceTimersByTimeAsync(0);
      emit(`${screen}\x1b[HAccessing workspace: /tmp\nQuick safety check:`);
      await vi.advanceTimersByTimeAsync(1000);

      let settled = false;
      void started.then(
        () => {
          settled = true;
        },
        () => undefined,
      );
      expect(settled).toBe(false);
      expect(mockPty.write).not.toHaveBeenCalled();

      exitHandler?.({ exitCode: 1 });
      await vi.advanceTimersByTimeAsync(100);
      await failure;
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks text when a trust dialog appears after initial readiness", async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const started = session.start();
      await vi.advanceTimersByTimeAsync(0);
      emit(REPL_SCREEN);
      await vi.advanceTimersByTimeAsync(700);
      await started;

      emit(TRUST_DIALOG_YES_SELECTED);
      await vi.advanceTimersByTimeAsync(0);

      await expect(session.sendText("run the job")).rejects.toMatchObject({ name: "UntrustedWorkspaceError" });
      expect(mockPty.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
