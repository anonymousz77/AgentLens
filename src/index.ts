#!/usr/bin/env node
/**
 * Entry point. `skry hook` and `skry internal` run inside an agent's turn or
 * right after it, so they are dispatched before the rest of the command line
 * (commander, the dashboard, the judge and their dependencies) is imported
 * (docs/designs/capture.md §5.1). Both always exit 0: a hook must never fail
 * the agent, and the worker reports through the database.
 */
import { hardenProcessEnv } from "./bootstrap";

hardenProcessEnv();

const [command, ...rest] = process.argv.slice(2);

if (command === "hook") {
  const { runHook } = await import("./capture/hook");
  await runHook(rest, process.stdin);
  process.exit(0);
} else if (command === "internal" && rest[0] === "drain" && rest[1] !== undefined) {
  const { drain } = await import("./capture/worker");
  try {
    await drain(rest[1]);
  } catch {
    /* rows stay queued; the next hook starts another worker */
  }
  process.exit(0);
} else {
  await import("./cli");
}
