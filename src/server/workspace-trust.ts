import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { getClaudeUserConfigFile } from "@/server/paths";

/**
 * Record exact-directory authorization for Claude's workspace-trust prompt.
 *
 * The CLI stores the user's decision in `~/.claude.json` under
 * `projects[dir].hasTrustDialogAccepted`. Cockpit uses the same entry both to
 * avoid the prompt and, if the CLI still renders it, to decide whether the PTY
 * may deliberately select "Yes, I trust this folder". A missing entry never
 * authorizes keyboard input.
 */

/** Return the canonical directory identity covered by the stored grant. */
export function getTrustedDirectory(dir: string): string | null {
  let canonicalDir: string;
  try {
    canonicalDir = realpathSync(path.resolve(dir));
  } catch {
    return null;
  }

  const file = getClaudeUserConfigFile();
  if (!existsSync(file)) return null;
  try {
    const config = JSON.parse(readFileSync(file, "utf-8")) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    return config.projects?.[canonicalDir]?.hasTrustDialogAccepted === true ? canonicalDir : null;
  } catch {
    return null;
  }
}

/** Whether the CLI already trusts the current identity of `dir`. */
export function isDirectoryTrusted(dir: string): boolean {
  return getTrustedDirectory(dir) !== null;
}

/**
 * Record trust for a directory, on the user's say-so.
 *
 * Two callers, both of which are that say-so: the "Trust this directory"
 * button on a session that could not start, and a scheduled job about to run
 * in a directory its author chose. Neither is cockpit deciding for itself, so
 * there is no fence here — the caller owns the decision.
 *
 * A job used to be fenced to cockpit's own scratchpads, on the reasoning that
 * a job's own cwd points at the user's real code. That was the wrong line: a
 * job runs unattended, so refusing to start leaves it failing every run with
 * nobody to answer, and configuring the job to run an agent with tools in that
 * directory is a far larger grant than trust already.
 */
export function trustDirectory(dir: string): boolean {
  return writeTrustEntry(dir);
}

/**
 * Replace `file` with `data`, atomically where the filesystem allows it.
 *
 * The CLI owns this file and writes it whenever it likes, so cockpit is one of
 * two uncoordinated writers. A rename is the only way to make cockpit's half
 * indivisible: a reader sees the old file or the new one, never a half-written
 * one.
 *
 * The fallback exists because rename onto `~/.claude.json` fails EBUSY when the
 * path is its own mount, which it is inside this project's dev container. There
 * the write is truncate-then-write, and a reader landing in that window sees a
 * broken file — which is exactly what happened on 2026-09-01: the quarantined
 * copy is a complete document with the tail of a longer previous write still
 * attached, and the CLI reset itself, losing eleven trusted directories. So the
 * fallback fsyncs and, above all, is only reached when rename genuinely cannot
 * work rather than being the default it used to be.
 */
function writeConfigSafely(file: string, data: string): boolean {
  const tmp = `${file}.cockpit-tmp-${process.pid}`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean up */
    }
  }
  // Rename is unavailable (EBUSY on a mount-point config). Write in place and
  // flush, so the window where a concurrent reader could see a short file is as
  // small as the platform allows.
  try {
    const fd = openSync(file, "w");
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function writeTrustEntry(dir: string): boolean {
  const file = getClaudeUserConfigFile();
  if (!existsSync(file)) return false;

  try {
    const config = JSON.parse(readFileSync(file, "utf-8")) as {
      projects?: Record<string, Record<string, unknown>>;
    };
    const key = realpathSync(path.resolve(dir));
    if (!config.projects) config.projects = {};
    const projects = config.projects;
    const existing = projects[key];
    if (existing?.hasTrustDialogAccepted === true) return false;

    // Merge rather than replace: an entry can already exist carrying the CLI's
    // own per-project state (allowed tools, MCP server choices, last-run
    // stats), and only the trust flag is ours to set.
    projects[key] = { ...(existing ?? {}), hasTrustDialogAccepted: true };

    return writeConfigSafely(file, `${JSON.stringify(config, null, 2)}\n`);
  } catch {
    // A config we cannot read or write is not worth failing a spawn over; the
    // job proceeds and, at worst, hits the dialog as before.
    return false;
  }
}
