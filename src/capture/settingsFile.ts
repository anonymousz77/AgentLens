/**
 * Editing an agent's JSON settings file without disturbing what the user
 * wrote (docs/designs/capture.md §4.3): indentation, key order, line endings
 * and a leading byte-order mark are kept; writes are atomic and serialised by
 * a lock file next to the settings file; invalid JSON aborts and changes
 * nothing.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class SettingsFileError extends Error {
  constructor(
    message: string,
    readonly file: string
  ) {
    super(message);
    this.name = "SettingsFileError";
  }
}

export interface JsonDocument {
  value: Record<string, unknown>;
  /** Whether the file existed before. */
  existed: boolean;
  format: { indent: string; eol: string; bom: boolean; finalNewline: boolean };
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

function detectIndent(text: string): string {
  const m = /^[{[][^\S\r\n]*\r?\n([ \t]+)\S/m.exec(text) ?? /\r?\n([ \t]+)"/.exec(text);
  return m?.[1] ?? "  ";
}

export function readJsonDocument(file: string): JsonDocument {
  if (!fs.existsSync(file)) {
    return { value: {}, existed: false, format: { indent: "  ", eol: "\n", bom: false, finalNewline: true } };
  }
  const raw = fs.readFileSync(file, "utf8");
  const bom = raw.charCodeAt(0) === 0xfeff;
  const text = bom ? raw.slice(1) : raw;
  if (text.trim() === "") {
    return { value: {}, existed: true, format: { indent: "  ", eol: "\n", bom, finalNewline: true } };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new SettingsFileError(`${file} is not valid JSON (${(e as Error).message}); nothing was changed`, file);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SettingsFileError(`${file} does not hold a JSON object; nothing was changed`, file);
  }
  return {
    value: value as Record<string, unknown>,
    existed: true,
    format: { indent: detectIndent(text), eol: text.includes("\r\n") ? "\r\n" : "\n", bom, finalNewline: /\n$/.test(text) },
  };
}

export function serialise(doc: JsonDocument): string {
  let out = JSON.stringify(doc.value, null, doc.format.indent);
  if (doc.format.eol === "\r\n") out = out.replace(/\n/g, "\r\n");
  if (doc.format.finalNewline) out += doc.format.eol;
  return (doc.format.bom ? "﻿" : "") + out;
}

/** Writes through a temporary file in the same directory, then renames over the target. */
export function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn` holding an exclusive lock file next to `file`. */
export function withFileLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.skry-lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // released between the two calls
      }
      if (Date.now() > deadline) throw new SettingsFileError(`${file} is locked by another skry hooks command`, file);
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Reads, edits and writes back one settings file under its lock. `edit`
 * returns false to leave the file untouched; a file that did not exist is
 * never created for an edit that changed nothing.
 */
export function editJsonFile(file: string, edit: (value: Record<string, unknown>) => boolean): boolean {
  return withFileLock(file, () => {
    const doc = readJsonDocument(file);
    const before = serialise(doc);
    if (!edit(doc.value)) return false;
    const after = serialise(doc);
    if (after === before && doc.existed) return false;
    writeAtomic(file, after);
    return true;
  });
}
