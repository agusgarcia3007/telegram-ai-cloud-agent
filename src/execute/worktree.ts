import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { run, runOrThrow } from "../util/proc";
import { log } from "../logger";

export interface Worktree {
  path: string;
  branch: string;
  repoPath: string;
}

async function resolveStartPoint(repoPath: string, base: string): Promise<string> {
  // Con remoto, arrancamos de origin/<base> para no heredar commits locales sin pushear.
  const remote = await run(["git", "-C", repoPath, "rev-parse", "--verify", `origin/${base}`]);
  if (remote.code === 0) return `origin/${base}`;

  const local = await run(["git", "-C", repoPath, "rev-parse", "--verify", base]);
  if (local.code === 0) return base;

  throw new Error(`no encontré la rama base "${base}" en ${repoPath} (ni local ni en origin)`);
}

export async function createWorktree(
  repoPath: string,
  worktreesDir: string,
  taskId: string,
  base: string,
): Promise<Worktree> {
  await mkdir(worktreesDir, { recursive: true });

  const check = await run(["git", "-C", repoPath, "rev-parse", "--is-inside-work-tree"]);
  if (check.code !== 0) throw new Error(`${repoPath} no es un repo git`);

  // Mejor esfuerzo: si no hay red o no hay remoto, seguimos con lo que haya local.
  const fetched = await run(["git", "-C", repoPath, "fetch", "origin", base], { timeoutMs: 60_000 });
  if (fetched.code !== 0) log.debug("fetch falló, sigo con el estado local", { repoPath, base });

  const startPoint = await resolveStartPoint(repoPath, base);
  const branch = `mandado/${taskId}`;
  const path = join(worktreesDir, taskId);

  await runOrThrow(["git", "-C", repoPath, "worktree", "add", path, "-b", branch, startPoint], {
    timeoutMs: 120_000,
  });

  log.info("worktree creado", { path, branch, startPoint });
  return { path, branch, repoPath };
}

export async function removeWorktree(worktree: Worktree): Promise<void> {
  const removed = await run(
    ["git", "-C", worktree.repoPath, "worktree", "remove", "--force", worktree.path],
    { timeoutMs: 60_000 },
  );
  if (removed.code !== 0) {
    log.warn("no pude borrar el worktree", { path: worktree.path, stderr: removed.stderr.trim() });
    return;
  }
  // La rama ya vive en el PR; el branch local no hace falta más.
  await run(["git", "-C", worktree.repoPath, "branch", "-D", worktree.branch]);
}

/** true si el worktree tiene commits por encima del punto de partida. */
export async function hasCommits(worktree: Worktree, startRef: string): Promise<boolean> {
  const result = await run([
    "git",
    "-C",
    worktree.path,
    "rev-list",
    "--count",
    `${startRef}..HEAD`,
  ]);
  if (result.code !== 0) return false;
  return Number(result.stdout.trim()) > 0;
}
