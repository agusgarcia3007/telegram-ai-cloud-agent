import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, hasCommits, removeWorktree } from "./worktree";
import { run, runOrThrow } from "../util/proc";

const root = await mkdtemp(join(tmpdir(), "mandado-test-"));
const repo = join(root, "repo");

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function initRepo(): Promise<void> {
  await runOrThrow(["git", "init", "-q", "-b", "main", repo]);
  await runOrThrow(["git", "-C", repo, "config", "user.email", "test@example.com"]);
  await runOrThrow(["git", "-C", repo, "config", "user.name", "test"]);
  await Bun.write(join(repo, "README.md"), "hola\n");
  await runOrThrow(["git", "-C", repo, "add", "-A"]);
  await runOrThrow(["git", "-C", repo, "commit", "-qm", "inicial"]);
}

await initRepo();

test("crea el worktree en una rama nueva y lo limpia después", async () => {
  const worktree = await createWorktree(repo, join(root, "worktrees"), "t1", "main");

  expect(worktree.branch).toBe("mandado/t1");
  expect(await Bun.file(join(worktree.path, "README.md")).exists()).toBe(true);

  const branch = await run(["git", "-C", worktree.path, "rev-parse", "--abbrev-ref", "HEAD"]);
  expect(branch.stdout.trim()).toBe("mandado/t1");

  expect(await hasCommits(worktree, "main")).toBe(false);
  await Bun.write(join(worktree.path, "nuevo.txt"), "x\n");
  await runOrThrow(["git", "-C", worktree.path, "add", "-A"]);
  await runOrThrow(["git", "-C", worktree.path, "commit", "-qm", "cambio"]);
  expect(await hasCommits(worktree, "main")).toBe(true);

  await removeWorktree(worktree);
  expect(await Bun.file(join(worktree.path, "README.md")).exists()).toBe(false);

  const branches = await run(["git", "-C", repo, "branch", "--list", "mandado/t1"]);
  expect(branches.stdout.trim()).toBe("");
});

test("falla claro cuando la rama base no existe", async () => {
  await expect(createWorktree(repo, join(root, "worktrees"), "t2", "no-existe")).rejects.toThrow(
    /no encontré la rama base/,
  );
});

test("falla claro cuando el path no es un repo git", async () => {
  await expect(createWorktree(root, join(root, "worktrees"), "t3", "main")).rejects.toThrow(
    /no es un repo git/,
  );
});
