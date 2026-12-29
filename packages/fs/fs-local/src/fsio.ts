/**
 * The shared file operations run on this machine with its native publication hooks, plus the local-only windowed and
 * streamed reads. Streams decode incrementally, so they apply the text rules of {@link fileOperation} chunk by chunk.
 * @module @deepseek-ai/dsh-fs-local/fsio
 */

import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { basename } from 'node:path'
import { homedir } from 'node:os'
import { FsError, type FsTargetKey, fsErrorFromErrno } from '@deepseek-ai/dsh-fs'
import {
  fileOperation, fileOperationError,
  type FileOperationHooks, type FileOperationRequest, type FileOperationResults,
} from '@deepseek-ai/dsh-util-file-operations'
import { copyFileDaclWin32, replaceFileWin32 } from './win32.ts'

/** A resolved local path: the absolute path shown to callers and its realpath identity. */
export interface LocalTarget {
  /** Absolute path (symlinks not resolved) — used for display. */
  displayPath: string
  /** Realpath identity — used as the stable target key and the I/O path. */
  targetKey: FsTargetKey
}

/**
 * The private staging directory of one publication: this process and a fresh UUID, so two writers of the same target
 * never stage into one directory.
 * @param path - the publication target.
 * @returns the directory name, relative to the target's directory.
 */
function stagingDirectoryName(path: string): string {
  return `.${basename(path)}.${process.pid}.${randomUUID()}.tmpdir`
}

/**
 * The staged file inside {@link stagingDirectoryName}.
 * @param path - the publication target.
 * @returns the file name, relative to the staging directory.
 */
function stagingFileName(path: string): string {
  return `${basename(path)}.tmp`
}

/**
 * Run one shared file operation on this machine. Win32 security-preserving replacement and this process's staging
 * names are the local defaults; `hooks` override them and supply test hooks.
 * @param request - the operation.
 * @param signal - cancels the operation at its checkpoints (`FS_ABORTED`).
 * @param hooks - native publication steps and test hooks.
 * @returns the operation's result.
 * @throws FsError for every filesystem failure; defects reject unchanged.
 */
export async function localFileOperation<R extends FileOperationRequest>(
  request: R, signal?: AbortSignal, hooks: FileOperationHooks = {},
): Promise<FileOperationResults[R['op']]> {
  try {
    return await fileOperation(request, {
      fs, path, platform: process.platform, cwd: process.cwd(),
      hooks: {
        tempDirName: stagingDirectoryName, tempName: stagingFileName,
        copyFileDacl: copyFileDaclWin32, replaceFile: replaceFileWin32, ...hooks,
      },
      ...signal === undefined ? {} : { signal },
    })
  } catch (error) {
    throw fileOperationError(error)
  }
}

/**
 * Replace a leading `~` with the host user's home directory in a caller-supplied path.
 * `~/` is recognized on every platform and `~\` only on Windows; `~user` and later `~`
 * segments stay literal. The rest of the spelling is kept so parent traversal still resolves physically.
 * @param requested - requested path from a model, plugin, or other caller; never a directory entry name.
 * @returns the path with its home prefix replaced, or `requested` unchanged.
 */
export function expandHomePrefix(requested: string): string {
  /* v8 ignore next -- Native Windows tests cover the `~\` prefix; POSIX keeps it literal. */
  if (requested === '~' || requested.startsWith('~/') || (process.platform === 'win32' && requested.startsWith('~\\'))) return `${homedir()}${requested.slice(1)}`
  return requested
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Expand `$NAME` and `${NAME}` references in a requested path against an explicit variable environment.
 * A reference to an unset or empty variable fails with `FS_VARIABLE_UNSET` instead of substituting an empty
 * string. `\$` produces a literal `$`; a lone `$` not followed by a name or `{` stays literal.
 * @param requested - requested path whose variable references expand.
 * @param env - variable environment for this call.
 * @returns the path with known variable references replaced.
 * @throws FsError `FS_VARIABLE_UNSET` for an unset/empty variable or a malformed `${...}` reference.
 */
export function expandPathVariables(requested: string, env: Readonly<Record<string, string>>): string {
  let expanded = ''
  let index = 0
  while (index < requested.length) {
    const char = requested[index] as string
    if (char === '\\' && requested[index + 1] === '$') {
      expanded += '$'
      index += 2
      continue
    }
    if (char !== '$') {
      expanded += char
      index += 1
      continue
    }
    const next = index + 1
    let name: string
    let end: number
    if (requested[next] === '{') {
      const close = requested.indexOf('}', next + 1)
      if (close === -1) throw new FsError(`malformed variable reference in "${requested}": missing }`, 'FS_VARIABLE_UNSET')
      name = requested.slice(next + 1, close)
      end = close + 1
      if (!VARIABLE_NAME.test(name)) {
        throw new FsError(`malformed variable reference "$${requested.slice(index + 1, end)}" in path; use $NAME or \${NAME}`, 'FS_VARIABLE_UNSET')
      }
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(requested.slice(next))
      if (match === null) {
        expanded += '$'
        index += 1
        continue
      }
      name = match[0]
      end = next + name.length
    }
    const value = Object.hasOwn(env, name) ? env[name] : undefined
    if (value === undefined) throw new FsError(`variable $${name} is not set`, 'FS_VARIABLE_UNSET')
    if (value.length === 0) throw new FsError(`variable $${name} is empty`, 'FS_VARIABLE_UNSET')
    expanded += value
    index = end
  }
  return expanded
}

/**
 * Rewrite a requested path for the local backend: a leading `~` becomes the home directory, then
 * `$NAME`/`${NAME}` references expand against `env` when the caller supplied one. Without an explicit
 * environment the variable syntax stays literal, preserving the backend's old path behaviour for callers
 * that do not ask for expansion.
 * @param requested - requested path from a model, plugin, or other caller.
 * @param env - variable environment for this call, or undefined to leave `$` syntax literal.
 * @returns the rewritten path.
 */
export function expandPathPrefix(requested: string, env?: Readonly<Record<string, string>>): string {
  const home = expandHomePrefix(requested)
  return env === undefined ? home : expandPathVariables(home, env)
}

function throwIfAborted(signal: AbortSignal | undefined, verb: string): void {
  if (signal?.aborted) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

// --- Windowed and streamed reads ---

async function statRegularFile(target: LocalTarget, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal, 'read')
  let info
  try {
    info = await fs.stat(target.targetKey)
  } catch (error: unknown) {
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
  if (!info.isFile()) throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
}

/**
 * Read the bytes at `[offset, offset + length)` of a regular file with no
 * decoding or binary rejection. The window is the bound: the stream opens at
 * `offset` and closes after `length` bytes, so no more than the window is ever
 * buffered whatever the file's size; a window at or past the end is empty.
 * @param target - the resolved file to read.
 * @param range - `offset`, the 0-based first byte, and `length`, the largest byte count.
 * @param signal - aborts the read (`FS_ABORTED`).
 * @returns the window's bytes, at most `length` long.
 */
export async function readByteWindow(
  target: LocalTarget,
  range: { offset: number; length: number },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  await statRegularFile(target, signal)
  if (range.length === 0) return new Uint8Array(0)
  const stream = createReadStream(target.targetKey, {
    start: range.offset,
    end: range.offset + range.length - 1,
    ...signal ? { signal } : {},
  })
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk)
      bytes += chunk.length
    }
  } catch (error: unknown) {
    /* v8 ignore next -- a mid-stream abort needs cancellation racing an active read; pre-abort is deterministic. */
    if (isAbortError(error)) throw new FsError('read aborted', 'FS_ABORTED')
    /* v8 ignore next -- needs a permission fault after a successful stat; Windows chmod cannot deny reads, POSIX covers it. */
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
  return Buffer.concat(chunks, bytes)
}

/**
 * Stream a whole regular UTF-8 text file as decoded text chunks: the text rules of a whole-file read (regular-file
 * check, NUL rejection in the leading sample, UTF-8 validation) applied across chunks by the shared text operation,
 * never holding the whole file.
 * @param target - the resolved file to stream.
 * @param signal - aborts the stream, including between chunks (`FS_ABORTED`).
 * @returns decoded text chunks in file order; chunk boundaries carry no meaning.
 */
export async function* streamWholeText(target: LocalTarget, signal?: AbortSignal): AsyncIterable<string> {
  await statRegularFile(target, signal)
  const stream = createReadStream(target.targetKey, signal ? { signal } : {})
  // The chunking stays local; the sample and UTF-8 rules are the shared per-step text operation.
  let tail: Uint8Array = new Uint8Array(0)
  let offset = 0
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const step = await localFileOperation({ op: 'text', bytes: chunk, tail, offset, final: false, display: target.displayPath })
      tail = step.tail
      offset += chunk.length
      yield step.text
    }
    // A character split across the end of the file is incomplete text, which this final step rejects.
    yield (await localFileOperation({ op: 'text', bytes: new Uint8Array(0), tail, offset, final: true, display: target.displayPath })).text
  } catch (error: unknown) {
    /* v8 ignore next -- a mid-stream abort needs cancellation racing an active read; pre-abort is caught by throwIfAborted. */
    if (isAbortError(error)) throw new FsError('read aborted', 'FS_ABORTED')
    /* v8 ignore next -- needs a permission fault after a successful stat; Windows chmod cannot deny reads, POSIX covers it. */
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
}
