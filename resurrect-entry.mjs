// Guard the exact history, then hand control to the unmodified Pi CLI in this terminal.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function hasSession(file, id) {
  let fd;
  try {
    fd = openSync(file, "r");
    if (!fstatSync(fd).isFile()) return false;
    const buffer = Buffer.alloc(65536);
    const length = readSync(fd, buffer);
    const end = buffer.subarray(0, length).indexOf(10);
    if (end < 0) return false;
    const header = JSON.parse(buffer.toString("utf8", 0, end));
    return header?.type === "session" && header.id === id;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const [cli, id, file, agentDir, sessionDir] = process.argv.slice(2);
if (!cli || !id || !file || !isAbsolute(file) || !agentDir || !hasSession(file, id)) {
  console.error("pi-stage: нет сохранённой истории для восстановления этой панели.");
  process.exitCode = 1;
} else {
  // Resurrection is a normal Pi startup, never a continuation of the stage launch ticket.
  delete process.env.PI_STAGE_SOURCE_ID;
  delete process.env.PI_STAGE_NAME;
  const packageDir = fileURLToPath(new URL(".", import.meta.url));
  process.argv = [process.execPath, cli, "--agent-dir", agentDir, "-e", packageDir,
    ...(sessionDir ? ["--session-dir", sessionDir] : []), "--session", file];
  await import(pathToFileURL(cli).href);
}
