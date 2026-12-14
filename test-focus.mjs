import assert from "node:assert/strict";
import childProcess, { spawn as realSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { focusStage, observeSource } from "./zellij-focus.ts";

const session = "fixture", source = "terminal_0", target = "terminal_2";
const client = (client_id, pane_id = source, mode = "normal") => ({ client_id, pane_id, mode });
const state = (clients, session_name = session) => JSON.stringify({ event: "initial_state", session_name, clients }) + "\n";
const same = state([client(1)]);
const change = '{"event":"pane_focused","client_id":1,"pane_id":"terminal_1"}\n';

const fixtures = [
  { name: "same sole client", focus: true },
  { name: "new tab uses its stable ID", tabId: "7", focus: true },
  { name: "new tab does not override a user switch", tabId: "7", event: change },
  { name: "new tab already focused by creation", tabId: "7", after: state([client(1, target)]) },
  { name: "no interactive clients", before: state([]) },
  { name: "background session placeholder", before: state([client(0, null)]) },
  { name: "another client without a focused pane", before: state([client(1), client(2, null)]) },
  { name: "already focused by creation", after: state([client(1, target)]) },
  { name: "a different sole client on the same source", after: state([client(2)]) },
  { name: "source no longer focused", after: state([client(1, "terminal_1")]) },
  { name: "client joins before latest snapshot", after: state([client(1), client(2)]) },
  { name: "changed and returned before latest snapshot", event: change },
  { name: "client ID could have been reused", event: '{"event":"client_detached","client_id":1}\n' },
  { name: "observation closed unexpectedly", eof: true },
  { name: "unrecognized response", before: "not-json\n" },
  { name: "wrong session", after: state([client(1)], "other") },
  { name: "not in a pane input mode", after: state([client(1, source, "pane")]) },
  { name: "observer CLI unavailable", error: true },
  { name: "abort", abort: true },
  { name: "invalid source session", invalid: true },
  { name: "focus CLI refusal has no retry", focus: true, refusal: true },
  { name: "focus CLI exception has no retry", focus: true, throws: true },
];

for (const fixture of fixtures) test(fixture.name, async () => {
  const observers = [], calls = [];
  childProcess.spawn = (command, args) => {
    assert.equal(command, "zellij");
    assert.deepEqual(args.slice(0, 3), ["--session", session, "events"]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => { child.stopped = true; };
    const first = observers.length === 0;
    observers.push(child);
    queueMicrotask(() => {
      if (first && fixture.error) return child.emit("error", new Error("fixture"));
      const output = (first ? fixture.before : fixture.after) ?? same;
      child.stdout.write(output.slice(0, 15));
      child.stdout.write(output.slice(15));
    });
    return child;
  };
  syncBuiltinESMExports();
  const controller = new AbortController();
  try {
    const observed = observeSource(session, source, controller.signal);
    await observed.initial;
    const id = observed.client;
    if (fixture.event) observers[0].stdout.write(fixture.event);
    if (fixture.eof) observers[0].emit("exit");
    if (fixture.abort) controller.abort();
    const pi = { async exec(command, args) {
      calls.push([command, ...args]);
      if (fixture.throws) throw new Error("fixture");
      return { code: fixture.refusal ? 2 : 0 };
    } };
    await focusStage(pi, session, source, target, observed, id, () => !fixture.invalid, controller.signal, fixture.tabId);
    const action = fixture.tabId ? ["go-to-tab-by-id", fixture.tabId] : ["focus-pane-id", target];
    assert.deepEqual(calls, fixture.focus ? [["zellij", "--session", session, "action", ...action]] : []);
    assert.ok(observers.every((child) => child.stopped));
  } finally {
    childProcess.spawn = realSpawn;
    syncBuiltinESMExports();
  }
});
