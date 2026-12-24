// SPDX-License-Identifier: MPL-2.0
// Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// BoJ Server — Runtime abstraction layer
//
// Provides a unified interface for Bun, Deno, and Node.js environments.
// Supports the "Bun > Deno/pnpm > npm/yarn" hierarchy while maintaining
// compatibility with Node-only MCP clients like Glama.

import { writeSync as writeFdSync } from "node:fs";

const isBun = typeof globalThis.Bun !== "undefined";
const isDeno = typeof globalThis.Deno !== "undefined";

/** @type {{ get: (name: string) => string|undefined }} */
export const env = {
  get(name) {
    if (isDeno) return globalThis.Deno.env.get(name);
    // @ts-ignore: process is global in Node
    return typeof process !== "undefined" ? process.env[name] : undefined;
  }
};

/** Current process id, portable across Deno and Node. */
export const pid = isDeno
  ? globalThis.Deno.pid
  : (typeof process !== "undefined" ? process.pid : 0);

const encoder = new TextEncoder();

/**
 * Write every byte. One write may take only part of the buffer (a pipe holds
 * 64 KiB) or, on a non-blocking descriptor, none of it (EAGAIN).
 * @param {(chunk: Uint8Array) => number} write one write, returning the bytes taken
 * @param {Uint8Array} buf
 */
export function writeAllSync(write, buf) {
  let sent = 0;
  while (sent < buf.length) {
    try {
      sent += write(buf.subarray(sent));
    } catch (e) {
      if (e?.code !== "EAGAIN" && e?.name !== "WouldBlock") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // reader is behind: wait 5 ms
    }
  }
}

export const stdout = {
  /** @param {Uint8Array|string} data */
  writeSync(data) {
    const buf = typeof data === "string" ? encoder.encode(data) : data;
    if (isDeno) {
      writeAllSync((b) => globalThis.Deno.stdout.writeSync(b), buf);
    } else if (typeof process !== "undefined") {
      writeAllSync((b) => writeFdSync(process.stdout.fd, b), buf);
    }
  }
};

export const stderr = {
  /** @param {Uint8Array|string} data */
  writeSync(data) {
    const buf = typeof data === "string" ? encoder.encode(data) : data;
    if (isDeno) {
      writeAllSync((b) => globalThis.Deno.stderr.writeSync(b), buf);
    } else if (typeof process !== "undefined") {
      writeAllSync((b) => writeFdSync(process.stderr.fd, b), buf);
    }
  }
};

export { isBun, isDeno };
