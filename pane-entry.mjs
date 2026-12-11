// Executed directly by Zellij, with only a one-use descriptor path on the command line.
import { access, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

try {
  const file = process.argv[2];
  if (!file || basename(file) !== "launch.json" || !basename(dirname(file)).startsWith("pi-stage-launch-")) throw new Error();
  const { session, parent, stageId, sourceId, name, task, cli, args, env } = JSON.parse(await readFile(file, "utf8"));
  const rawPane = process.env.ZELLIJ_PANE_ID ?? "";
  const pane = `terminal_${rawPane.replace(/^terminal_/, "")}`;
  if (!process.stdin.isTTY || !process.stdout.isTTY || session !== process.env.ZELLIJ_SESSION_NAME ||
      !/^terminal_\d+$/.test(pane) || pane === parent) throw new Error();
  // Consume the ticket before starting Pi. Restarting this command cannot acquire pane ownership.
  await rm(file);
  const directory = dirname(file);
  const receipt = join(directory, "pane");
  const permit = join(directory, "start");
  await writeFile(receipt, pane, { mode: 0o600, flag: "wx" });
  // The source must first verify that this is the exact pane it requested from Zellij.
  let authorized = false;
  for (let i = 0; i < 120; i++) {
    if (await access(permit).then(() => true, () => false)) { authorized = true; break; }
    await sleep(100);
  }
  if (!authorized) throw new Error();
  await rm(permit);
  await rm(receipt);
  await rmdir(directory).catch(() => {});
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  delete process.env.PI_INTERCOM_SESSION_ID;
  delete process.env.PI_INTERCOM_STABLE_ID;
  process.env.PI_STAGE_NAME = name;
  process.env.PI_STAGE_SOURCE_ID = sourceId;
  // In-process identity, not inherited by a manually started Pi or a nested terminal.
  Object.defineProperty(globalThis, Symbol.for("inlay/pi-stage/zellij-launch-v1"), {
    value: Object.freeze({ session, pane, stageId, sourceId }),
  });
  process.argv = [process.execPath, cli, ...args, "--", `Это чат этапа. Выполни только задание ниже; не создавай другие чаты.\n\n${task}`];
  await import(pathToFileURL(cli).href);
} catch {
  console.error("pi-stage: не удалось запустить интерактивный Pi. Панель не закрыта.");
  process.exitCode = 1;
}
