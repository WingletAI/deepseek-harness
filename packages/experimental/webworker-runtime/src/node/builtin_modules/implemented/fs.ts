/**
 * `node:fs` bridge over the worker's in-memory VFS. `MemoryVfs` owns paths,
 * bytes, the directory tree, and Node's error codes; this module adds only what
 * is Node-API-shaped and not VFS business: Buffer results, `Dirent` objects,
 * file descriptors, `mkdtemp`, access checks, watchers, streams, and the promise face.
 */
import { requireActiveVfs } from '../../../storage/active.ts'
import type {
  Vfs, VfsBigIntStats, VfsDirent, VfsFileHandle, VfsOpenFile, VfsStatOptions, VfsStats, VfsWriteOptions,
} from '../../../storage/types.ts'
import { Buffer } from 'buffer'
import { Readable, Writable } from './stream.ts'
import { dirname, join } from './path.ts'
import { abortError } from './abort-error.ts'
import {
  FSWatcher, StatWatcher, unwatchFile, watch, watchAsync, watchFile,
} from './fs-watch.ts'

const vfs = (): Vfs => requireActiveVfs()

export { FSWatcher, StatWatcher, unwatchFile, watch, watchFile }

type PathArg = string | URL | Uint8Array

const asPath = (path: PathArg): string => {
  if (typeof path === 'string') return path
  if (path instanceof URL) return decodeURIComponent(path.pathname)
  return new TextDecoder().decode(path)
}

type EncodingOption = BufferEncoding | { encoding?: BufferEncoding | null } | null | undefined

const encodingOf = (options: EncodingOption): BufferEncoding | undefined => {
  if (options === undefined || options === null) return undefined
  if (typeof options === 'string') return options
  return options.encoding ?? undefined
}

const numericMode = (mode: number | string): number =>
  typeof mode === 'string' ? Number.parseInt(mode, 8) : mode

const bytesOf = (path: string): Uint8Array => vfs().readFileSync(path) as Uint8Array

/** Share the VFS bytes rather than copying them. */
const asBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** Node `Dirent` subset returned by `readdirSync(dir, { withFileTypes: true })`. */
export class Dirent {
  /** Entry name, without its directory. */
  readonly name: string
  /** Directory this entry was listed from. */
  readonly parentPath: string
  private readonly file: boolean

  /**
   * Build one directory entry.
   * @param name - entry name.
   * @param parentPath - directory holding it.
   * @param file - whether the entry is a regular file.
   */
  constructor(name: string, parentPath: string, file: boolean) {
    this.name = name
    this.parentPath = parentPath
    this.file = file
  }

  /**
   * Entry kind, as `readdirSync` observed it.
   * @returns Whether the entry is a regular file.
   */
  isFile(): boolean {
    return this.file
  }

  /**
   * Entry kind, as `readdirSync` observed it.
   * @returns Whether the entry is a directory.
   */
  isDirectory(): boolean {
    return !this.file
  }

  /**
   * Symlink test, answered from the image's own shape.
   * @returns False — the image is materialized without symlinks.
   */
  isSymbolicLink(): boolean {
    return false
  }
}

/** Access-mode constants; the VFS has no permission model, so all bits pass. */
export const constants = {
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  COPYFILE_EXCL: 1,
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 64,
  O_EXCL: 128,
  O_TRUNC: 512,
  O_APPEND: 1024,
}

function fileOpenFlags(flags: string | number): string {
  if (typeof flags === 'string') return flags
  const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_APPEND } = constants
  switch (flags) {
    case O_RDONLY: return 'r'
    case O_RDWR: return 'r+'
    case O_WRONLY | O_CREAT | O_TRUNC: return 'w'
    case O_RDWR | O_CREAT | O_TRUNC: return 'w+'
    case O_WRONLY | O_CREAT | O_EXCL:
    case O_WRONLY | O_CREAT | O_EXCL | O_TRUNC: return 'wx'
    case O_RDWR | O_CREAT | O_EXCL:
    case O_RDWR | O_CREAT | O_EXCL | O_TRUNC: return 'wx+'
    case O_WRONLY | O_CREAT | O_APPEND: return 'a'
    case O_RDWR | O_CREAT | O_APPEND: return 'a+'
    case O_WRONLY | O_CREAT | O_APPEND | O_EXCL: return 'ax'
    case O_RDWR | O_CREAT | O_APPEND | O_EXCL: return 'ax+'
    default: throw Object.assign(new Error(`EINVAL: unsupported open flags ${flags}`), { code: 'EINVAL' })
  }
}

/**
 * Read a file.
 * @param path - file path.
 * @param options - encoding, or an options object carrying one.
 * @returns bytes, or text when an encoding is given.
 */
export function readFileSync(path: PathArg, options?: EncodingOption): Buffer | string {
  const encoding = encodingOf(options)
  const bytes = bytesOf(asPath(path))
  return encoding === undefined || encoding === 'utf8' || encoding === 'utf-8'
    ? (encoding === undefined ? asBuffer(bytes) : new TextDecoder().decode(bytes))
    : asBuffer(bytes).toString(encoding)
}

/**
 * Write a file.
 * @param path - file path.
 * @param data - bytes or text.
 * @param options - write flag and creation mode, forwarded to the VFS.
 */
export function writeFileSync(path: PathArg, data: string | Uint8Array, options?: VfsWriteOptions): void {
  vfs().writeFileSync(asPath(path), data, options)
}

/**
 * Append to a file, creating it when absent.
 * @param path - file path.
 * @param data - bytes or text.
 */
export function appendFileSync(path: PathArg, data: string | Uint8Array): void {
  vfs().appendFileSync(asPath(path), data)
}

/**
 * Whether a path exists.
 * @param path - the path.
 * @returns true when present.
 */
export function existsSync(path: PathArg): boolean {
  return vfs().existsSync(asPath(path))
}

/**
 * Stat a path.
 * @param path - the path.
 * @param options - `bigint` selects the BigInt stats the filesystem service reads.
 * @returns the stats, in the plain or BigInt shape.
 */
export function statSync(path: PathArg, options?: VfsStatOptions): VfsStats | VfsBigIntStats {
  return vfs().statSync(asPath(path), options)
}

/**
 * Read stats through Node's callback form.
 * @param path - Path to stat.
 * @param optionsOrCallback - Stat options or the completion callback.
 * @param maybeCallback - Completion callback when options are present.
 */
export function stat(
  path: PathArg,
  optionsOrCallback: VfsStatOptions | ((error: NodeJS.ErrnoException | null, stats?: VfsStats | VfsBigIntStats) => void),
  maybeCallback?: (error: NodeJS.ErrnoException | null, stats?: VfsStats | VfsBigIntStats) => void,
): void {
  const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback
  const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
  if (callback === undefined) throw new TypeError('The "callback" argument must be of type function')
  if (vfs().needsAsyncAccess?.(asPath(path)) === true) {
    const complete = callback
    void vfs().promises.stat(asPath(path), options).then(
      (result) => { complete(null, result) },
      (error: unknown) => { complete(error as NodeJS.ErrnoException) },
    )
    return
  }
  queueMicrotask(() => {
    let result: VfsStats | VfsBigIntStats
    try {
      result = statSync(path, options)
    } catch (error) {
      callback(error as NodeJS.ErrnoException)
      return
    }
    callback(null, result)
  })
}

/**
 * Change an entry's permission bits; stat reads back exactly what was set.
 * @param path - the path.
 * @param mode - new permission bits (`0o777` mask), numeric or Node's octal string form.
 */
export function chmodSync(path: PathArg, mode: number | string): void {
  vfs().chmodSync(asPath(path), numericMode(mode))
}

/**
 * Stat a path without following symlinks (the image has none).
 * @param path - the path.
 * @param options - `bigint` selects the BigInt stats the filesystem service reads.
 * @returns the stats, in the plain or BigInt shape.
 */
export function lstatSync(path: PathArg, options?: VfsStatOptions): VfsStats | VfsBigIntStats {
  return statSync(path, options)
}

/**
 * Read link stats through Node's callback form; this symlink-free VFS delegates to stat.
 * @param path - Path to stat.
 * @param optionsOrCallback - Stat options or the completion callback.
 * @param maybeCallback - Completion callback when options are present.
 */
export function lstat(
  path: PathArg,
  optionsOrCallback: VfsStatOptions | ((error: NodeJS.ErrnoException | null, stats?: VfsStats | VfsBigIntStats) => void),
  maybeCallback?: (error: NodeJS.ErrnoException | null, stats?: VfsStats | VfsBigIntStats) => void,
): void {
  stat(path, optionsOrCallback, maybeCallback)
}

/**
 * Canonical path (normalization only: the image is symlink-free).
 * @param path - the path.
 * @returns the resolved path.
 */
export function realpathSync(path: PathArg): string {
  return vfs().realpathSync(asPath(path))
}

/**
 * Resolve a UTF-8 path through Node's callback form and its native alias.
 * @param path - Path in the symlink-free VFS.
 * @param callback - Asynchronous completion with the canonical path or filesystem error.
 */
export function realpath(path: PathArg, callback: (error: NodeJS.ErrnoException | null, path?: string) => void): void {
  if (vfs().needsAsyncAccess?.(asPath(path)) === true) {
    void vfs().promises.realpath(asPath(path)).then(
      (result) => { callback(null, result) },
      (error: unknown) => { callback(error as NodeJS.ErrnoException) },
    )
    return
  }
  queueMicrotask(() => {
    let result: string
    try {
      result = realpathSync(path)
    } catch (error) {
      callback(error as NodeJS.ErrnoException)
      return
    }
    callback(null, result)
  })
}
realpath.native = realpath

/**
 * List a directory.
 * @param path - directory path.
 * @param options - `withFileTypes` selects Dirent objects.
 * @returns names, or Dirent objects.
 */
export function readdirSync(
  path: PathArg,
  options?: { withFileTypes?: boolean } | BufferEncoding | null,
): string[] | Dirent[] {
  const target = asPath(path)
  const names = vfs().readdirSync(target)
  if (typeof options !== 'object' || options === null || options.withFileTypes !== true) return names
  return names.map(name => new Dirent(name, target, vfs().statSync(`${target}/${name}`).isFile()))
}

/**
 * Create a directory.
 * @param path - directory path.
 * @param options - `recursive` creates parents.
 * @returns the first created path when recursive, else undefined.
 */
export function mkdirSync(path: PathArg, options?: { recursive?: boolean; mode?: number }): string | undefined {
  return vfs().mkdirSync(asPath(path), options)
}

/**
 * Create a uniquely named directory.
 * @param prefix - path prefix; six random characters are appended.
 * @returns the created directory path.
 */
export function mkdtempSync(prefix: string): string {
  // Not crypto.randomUUID: browsers expose that only in secure contexts.
  const suffix = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(3)), byte => byte.toString(16).padStart(2, '0')).join('')
  const target = `${prefix}${suffix}`
  vfs().mkdirSync(target, { recursive: true })
  return target
}

/**
 * Remove a file or directory.
 * @param path - the path.
 * @param options - `recursive`/`force`, as in Node.
 */
export function rmSync(path: PathArg, options?: { recursive?: boolean; force?: boolean }): void {
  vfs().rmSync(asPath(path), options)
}

/**
 * Remove a file.
 * @param path - the path.
 */
export function unlinkSync(path: PathArg): void {
  vfs().rmSync(asPath(path))
}

/**
 * Rename a path.
 * @param from - source path.
 * @param to - target path.
 */
export function renameSync(from: PathArg, to: PathArg): void {
  vfs().renameSync(asPath(from), asPath(to))
}

/**
 * Access check: existence only.
 * @param path - the path.
 */
export function accessSync(path: PathArg): void {
  vfs().realpathSync(asPath(path))
}

interface OpenFile {
  file: VfsOpenFile
  position: number
}

const openFiles = new Map<number, OpenFile>()
let nextFd = 3

/**
 * Open a file descriptor.
 * @param path - file path.
 * @param flags - Node flag string: 'r', 'w', 'a', with optional '+' and the
 * exclusive 'x' (create-only) modifier.
 * @param mode - creation permission bits.
 * @returns the descriptor.
 */
export function openSync(path: PathArg, flags: string | number = 'r', mode?: number): number {
  const target = asPath(path)
  const file = vfs().openFileSync(target, fileOpenFlags(flags), mode)
  const fd = nextFd++
  openFiles.set(fd, { file, position: 0 })
  return fd
}

const badFileDescriptor = (syscall: string): never => {
  const error = new Error(`EBADF: bad file descriptor, ${syscall}`) as Error & { code: string; syscall: string }
  error.code = 'EBADF'
  error.syscall = syscall
  throw error
}

const fileOf = (fd: number, syscall: string): OpenFile => {
  const file = openFiles.get(fd)
  if (file === undefined) return badFileDescriptor(syscall)
  return file
}

/**
 * Read from a descriptor.
 * @param fd - descriptor.
 * @param buffer - destination.
 * @param offset - destination offset.
 * @param length - byte count.
 * @param position - file position, or null to continue from the cursor.
 * @returns bytes read.
 */
export function readSync(
  fd: number,
  buffer: Uint8Array,
  offset = 0,
  length = buffer.byteLength,
  position: number | null = null,
): number {
  const file = fileOf(fd, 'read')
  const from = position ?? file.position
  const slice = file.file.read(from, length)
  buffer.set(slice, offset)
  if (position === null) file.position = from + slice.byteLength
  return slice.byteLength
}

/**
 * Write through a descriptor.
 * @param fd - descriptor.
 * @param data - bytes or text.
 * @returns bytes written.
 */
export function writeSync(fd: number, data: string | Uint8Array): number {
  const file = fileOf(fd, 'write')
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const position = file.file.append ? file.file.stat().size : file.position
  const bytesWritten = file.file.write(position, bytes)
  file.position = position + bytesWritten
  return bytesWritten
}

/**
 * Close a descriptor.
 * @param fd - descriptor.
 */
export function closeSync(fd: number): void {
  if (!openFiles.delete(fd)) fileOf(fd, 'close')
}

/**
 * Create a second name for one file identity.
 * @param from - existing path.
 * @param to - new path.
 */
export function linkSync(from: PathArg, to: PathArg): void {
  vfs().linkSync(asPath(from), asPath(to))
}

/**
 * Open file handle (`fs.FileHandle` subset): the atomic-write and durability
 * pair the storage backends use. `sync`/`datasync` settle the active VFS's
 * optional write-behind sink.
 */
export interface FileHandle {
  readonly fd: number
  readFile(options?: EncodingOption): Promise<Buffer | string>
  writeFile(data: string | Uint8Array, encoding?: BufferEncoding): Promise<void>
  write(data: string | Uint8Array): Promise<{ bytesWritten: number }>
  read(buffer: Uint8Array, offset?: number, length?: number, position?: number | null): Promise<{ bytesRead: number; buffer: Uint8Array }>
  chmod(mode: number | string): Promise<void>
  stat(options?: VfsStatOptions): Promise<VfsStats | VfsBigIntStats>
  truncate(length?: number): Promise<void>
  sync(): Promise<void>
  datasync(): Promise<void>
  close(): Promise<void>
}

/**
 * Open a file handle. Directories open read-only, which is what the durability
 * helpers do before an fsync.
 * @param path - file or directory path.
 * @param flags - Node flag string.
 * @param mode - creation permission bits.
 * @returns the handle.
 */
export function openHandleSync(path: PathArg, flags = 'r', mode?: number): FileHandle {
  const target = asPath(path)
  const directory = vfs().existsSync(target) && vfs().statSync(target).isDirectory()
  const fd = directory ? -1 : openSync(target, flags, mode)
  let closed = false
  const descriptor = (syscall: string): OpenFile => fileOf(fd, syscall)
  return {
    fd,
    readFile: async (options?: EncodingOption) => {
      if (directory) return readFileSync(target, options)
      const open = descriptor('read')
      const bytes = open.file.read(open.position, Math.max(0, open.file.stat().size - open.position))
      open.position += bytes.length
      const encoding = encodingOf(options)
      return encoding === undefined || encoding === 'utf8' || encoding === 'utf-8'
        ? (encoding === undefined ? asBuffer(bytes) : new TextDecoder().decode(bytes))
        : asBuffer(bytes).toString(encoding)
    },
    writeFile: async (data: string | Uint8Array) => {
      if (directory) writeFileSync(target, data)
      else writeSync(fd, data)
    },
    write: async (data: string | Uint8Array) => ({ bytesWritten: writeSync(fd, data) }),
    read: async (buffer: Uint8Array, offset = 0, length = buffer.byteLength, position: number | null = null) => ({
      bytesRead: readSync(fd, buffer, offset, length, position),
      buffer,
    }),
    chmod: async (mode: number | string) => {
      if (directory) chmodSync(target, mode)
      else descriptor('fchmod').file.chmod(numericMode(mode))
    },
    stat: async (options?: VfsStatOptions) => directory
      ? statSync(target, options)
      : options?.bigint === true
        ? descriptor('fstat').file.statBigInt()
        : descriptor('fstat').file.stat(),
    truncate: async (length = 0) => {
      if (directory) writeFileSync(target, new Uint8Array(length))
      else descriptor('ftruncate').file.truncate(length)
    },
    sync: async () => { await vfs().flush() },
    datasync: async () => { await vfs().flush() },
    close: async () => {
      if (closed) return
      closed = true
      if (fd !== -1) closeSync(fd)
    },
  }
}

async function openAsyncHandle(path: string, flags?: string, mode?: number): Promise<FileHandle> {
  const handle = await vfs().promises.open(path, flags, mode)
  return {
    fd: handle.fd ?? -1,
    readFile: async (options) => {
      const bytes = await handle.readFile() as Uint8Array
      const encoding = encodingOf(options)
      const buffer = asBuffer(bytes)
      return encoding === undefined ? buffer : buffer.toString(encoding)
    },
    writeFile: (data, encoding) => handle.writeFile(typeof data === 'string' && encoding !== undefined
      ? Buffer.from(data, encoding)
      : data),
    write: data => handle.write(data),
    read: async (buffer, offset = 0, length = buffer.byteLength - offset, position = null) =>
      ({ ...await readHandle(handle, path, buffer, offset, length, position), buffer }),
    chmod: mode => handle.chmod(numericMode(mode)),
    stat: options => handle.stat(options),
    truncate: length => handle.truncate(length),
    sync: () => handle.sync(),
    datasync: () => handle.datasync(),
    close: () => handle.close(),
  }
}

function readHandle(
  handle: VfsFileHandle, path: string, bytes: Uint8Array, offset: number, length: number, position: number | null,
): Promise<{ bytesRead: number }> {
  if (handle.read !== undefined) return handle.read(bytes, offset, length, position)
  return Promise.reject(Object.assign(new Error(`ENOTSUP: positioned file read, '${path}'`), { code: 'ENOTSUP' }))
}

/** Options supported by the VFS-backed read stream. */
export interface ReadStreamOptions {
  flags?: string
  encoding?: BufferEncoding | null
  autoClose?: boolean
  emitClose?: boolean
  start?: number
  end?: number
  highWaterMark?: number
  signal?: AbortSignal
}

/** Options supported by the VFS-backed write stream. */
export interface WriteStreamOptions {
  flags?: string
  encoding?: BufferEncoding | null
  mode?: number
  autoClose?: boolean
  emitClose?: boolean
  start?: number
  highWaterMark?: number
  signal?: AbortSignal
}

/** Node implements file-stream `autoClose` through the stream's `autoDestroy` state. */
const streamAutoDestroy = (autoClose: boolean | undefined): boolean => autoClose ?? true

interface FileStreamState {
  fd: number | null
  pending: boolean
}

/** Release the descriptor and abort listener shared by both file-stream directions. */
function destroyFileStream(
  stream: FileStreamState,
  handle: VfsFileHandle | undefined,
  signal: AbortSignal | undefined,
  onAbort: (() => void) | undefined,
  error: Error | null,
  callback: (error: Error | null) => void,
): void {
  signal?.removeEventListener('abort', onAbort as () => void)
  const fd = stream.fd
  stream.fd = null
  stream.pending = false
  if (handle === undefined) {
    if (fd !== null) closeSync(fd)
    callback(error)
    return
  }
  void handle.close().then(
    () => { callback(error) },
    (closeError: unknown) => { callback(error ?? closeError as Error) },
  )
}

interface ClosableFileStream {
  once(event: string, listener: () => void): unknown
  destroy(): unknown
}

/** Register an optional completion callback and explicitly destroy a file stream. */
function closeFileStream(
  stream: ClosableFileStream,
  callback?: (error?: NodeJS.ErrnoException | null) => void,
): void {
  if (callback !== undefined) stream.once('close', () => { callback(null) })
  stream.destroy()
}

/** The read-stream fields `_construct` completes. */
interface ReadDescriptorTarget {
  fd: number | null
  pending: boolean
  emit(event: string, ...args: unknown[]): boolean
}

/** Open a read stream's descriptor and announce it, completing `_construct`. */
function openReadDescriptor(
  stream: ReadDescriptorTarget, path: string, flags: string, callback: (error?: Error | null) => void,
): void {
  let fd: number
  try {
    fd = openSync(path, flags)
  } catch (error) {
    callback(error as Error)
    return
  }
  stream.fd = fd
  stream.pending = false
  callback()
  stream.emit('open', fd)
  stream.emit('ready')
}

/** Read stream over one VFS file. */
export class ReadStream extends Readable {
  /** Resolved path opened by this stream. */
  readonly path: string
  /** Open descriptor, or null before open and after close. */
  fd: number | null = null
  /** Whether the descriptor is still waiting to open. */
  pending = true
  /** Bytes delivered by this stream. */
  bytesRead = 0
  private readonly start: number
  private readonly end: number
  private readonly flags: string
  private readonly signal: AbortSignal | undefined
  private readonly onAbort: (() => void) | undefined
  private position: number
  private handle: VfsFileHandle | undefined

  constructor(path: PathArg, options: ReadStreamOptions = {}) {
    super({
      autoDestroy: streamAutoDestroy(options.autoClose),
      emitClose: options.emitClose ?? true,
      highWaterMark: options.highWaterMark ?? 64 * 1024,
    })
    this.path = asPath(path)
    this.start = options.start ?? 0
    this.end = options.end ?? Number.POSITIVE_INFINITY
    this.flags = options.flags ?? 'r'
    this.position = this.start
    this.signal = options.signal
    this.onAbort = options.signal === undefined ? undefined : () => { this.destroy(abortError(options.signal?.reason)) }
    if (options.encoding !== undefined && options.encoding !== null) this.setEncoding(options.encoding)
    options.signal?.addEventListener('abort', this.onAbort as () => void, { once: true })
  }

  override _construct(callback: (error?: Error | null) => void): void {
    if (this.start < 0 || this.end < this.start) {
      callback(new RangeError('The value of "start" is out of range'))
      return
    }
    if (this.signal?.aborted === true) {
      callback(abortError(this.signal.reason))
      return
    }
    if (vfs().needsAsyncAccess?.(this.path) === true) {
      void vfs().promises.open(this.path, this.flags).then((handle) => {
        this.handle = handle
        this.fd = handle.fd ?? -1
        this.pending = false
        callback()
        this.emit('open', this.fd)
        this.emit('ready')
      }, (error: unknown) => { callback(error as Error) })
      return
    }
    // A file a lazy archive supplies opens once its archive arrived.
    const arrival = vfs().whenReadable(this.path)
    if (arrival === undefined) {
      openReadDescriptor(this, this.path, this.flags, callback)
      return
    }
    arrival.then(
      () => { openReadDescriptor(this, this.path, this.flags, callback) },
      (error: unknown) => { callback(error as Error) },
    )
  }

  override _read(size: number): void {
    if (this.fd === null) return
    const remaining = this.end === Number.POSITIVE_INFINITY ? size : Math.min(size, this.end - this.position + 1)
    if (remaining <= 0) {
      this.push(null)
      return
    }
    const buffer = Buffer.allocUnsafe(remaining)
    if (this.handle !== undefined) {
      void readHandle(this.handle, this.path, buffer, 0, remaining, this.position).then(
        ({ bytesRead }) => { this.pushRead(buffer, bytesRead) },
        (error: unknown) => { this.destroy(error as Error) },
      )
      return
    }
    let count: number
    try {
      count = readSync(this.fd, buffer, 0, remaining, this.position)
    } catch (error) {
      this.destroy(error as Error)
      return
    }
    this.pushRead(buffer, count)
  }

  private pushRead(buffer: Buffer, count: number): void {
    if (this.destroyed) return
    if (count === 0) {
      this.push(null)
      return
    }
    this.position += count
    this.bytesRead += count
    this.push(buffer.subarray(0, count))
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    destroyFileStream(this, this.handle, this.signal, this.onAbort, error, callback)
  }

  /**
   * Close the stream and release its descriptor.
   * @param callback - Optional completion callback after `close`.
   */
  close(callback?: (error?: NodeJS.ErrnoException | null) => void): void {
    closeFileStream(this, callback)
  }
}

/** Writable stream committing chunks through the VFS file-descriptor face. */
export class WriteStream extends Writable {
  /** Resolved path opened by this stream. */
  readonly path: string
  /** Open descriptor, or null before open and after close. */
  fd: number | null = null
  /** Whether the descriptor is still waiting to open. */
  pending = true
  /** Bytes committed by this stream. */
  bytesWritten = 0
  private readonly flags: string
  private readonly mode: number | undefined
  private readonly start: number | undefined
  private readonly signal: AbortSignal | undefined
  private readonly onAbort: (() => void) | undefined

  private handle: VfsFileHandle | undefined
  private asyncPosition: number | undefined

  constructor(path: PathArg, options: WriteStreamOptions = {}) {
    super({
      autoDestroy: streamAutoDestroy(options.autoClose),
      decodeStrings: true,
      defaultEncoding: options.encoding ?? 'utf8',
      emitClose: options.emitClose ?? true,
      highWaterMark: options.highWaterMark ?? 64 * 1024,
    })
    this.path = asPath(path)
    this.flags = options.flags ?? 'w'
    this.mode = options.mode
    this.start = options.start
    this.signal = options.signal
    this.onAbort = options.signal === undefined ? undefined : () => { this.destroy(abortError(options.signal?.reason)) }
    options.signal?.addEventListener('abort', this.onAbort as () => void, { once: true })
  }

  override _construct(callback: (error?: Error | null) => void): void {
    if (this.start !== undefined && this.start < 0) {
      callback(new RangeError('The value of "start" is out of range'))
      return
    }
    if (this.signal?.aborted === true) {
      callback(abortError(this.signal.reason))
      return
    }
    if (vfs().needsAsyncAccess?.(this.path) === true) {
      void vfs().promises.open(this.path, this.flags, this.mode).then((handle) => {
        this.handle = handle
        this.asyncPosition = this.start
        this.fd = handle.fd ?? -1
        this.pending = false
        callback()
        this.emit('open', this.fd)
        this.emit('ready')
      }, (error: unknown) => { callback(error as Error) })
      return
    }
    let fd: number
    try {
      fd = openSync(this.path, this.flags, this.mode)
    } catch (error) {
      callback(error as Error)
      return
    }
    this.fd = fd
    if (this.start !== undefined) fileOf(fd, 'write').position = this.start
    this.pending = false
    callback()
    this.emit('open', fd)
    this.emit('ready')
  }

  override _write(
    chunk: string | Uint8Array,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk
    if (this.handle !== undefined) {
      void this.handle.write(data, this.asyncPosition).then(({ bytesWritten }) => {
        if (this.asyncPosition !== undefined) this.asyncPosition += bytesWritten
        this.bytesWritten += bytesWritten
        callback()
      }, (error: unknown) => { callback(error as Error) })
      return
    }
    try {
      const fd = this.fd
      if (fd === null) return badFileDescriptor('write')
      this.bytesWritten += writeSync(fd, data)
      callback()
    } catch (error) {
      callback(error as Error)
    }
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    destroyFileStream(this, this.handle, this.signal, this.onAbort, error, callback)
  }

  /**
   * Close the stream and release its descriptor.
   * @param callback - Optional completion callback after `close`.
   */
  close(callback?: (error?: NodeJS.ErrnoException | null) => void): void {
    closeFileStream(this, callback)
  }
}

/**
 * Create a Node-compatible readable file stream over the VFS.
 * @param path - File path.
 * @param options - Encoding, range, open, buffer, and abort options.
 * @returns The readable file stream.
 */
export function createReadStream(path: PathArg, options?: ReadStreamOptions | BufferEncoding): ReadStream {
  return new ReadStream(path, typeof options === 'string' ? { encoding: options } : options)
}

/**
 * Create a Node-compatible writable file stream over the VFS.
 * @param path - File path.
 * @param options - Encoding, open, buffer, and abort options.
 * @returns The writable file stream.
 */
export function createWriteStream(path: PathArg, options?: WriteStreamOptions | BufferEncoding): WriteStream {
  return new WriteStream(path, typeof options === 'string' ? { encoding: options } : options)
}

/** Open directory handle (`fs.Dir` subset): iteration plus the close pair. */
export interface Dir {
  readonly path: string
  read(): Promise<Dirent | null>
  close(): Promise<void>
  closeSync(): void
  [Symbol.asyncIterator](): AsyncIterableIterator<Dirent>
}

/**
 * Open a directory handle. Callers use it to assert "this path is a directory"
 * and to walk entries; the listing is taken once, since the VFS has no external
 * writer to race with.
 * @param path - directory path.
 * @returns the handle.
 */
export function opendirSync(path: PathArg): Dir {
  const target = asPath(path)
  const entries = readdirSync(target, { withFileTypes: true }) as Dirent[]
  let index = 0
  const next = (): Dirent | null => entries[index++] ?? null
  return {
    path: target,
    read: async () => next(),
    close: async () => { index = entries.length },
    closeSync: () => { index = entries.length },
    async *[Symbol.asyncIterator]() {
      for (let entry = next(); entry !== null; entry = next()) yield entry
    },
  }
}

/**
 * Move a file without replacement on a host mount that supports this operation.
 * @param from - source path
 * @param to - destination path
 */
export async function renameExclusive(from: PathArg, to: PathArg): Promise<void> {
  const fileSystem = vfs()
  const path = asPath(from)
  if (fileSystem.renameExclusive === undefined) {
    throw Object.assign(new Error(`ENOTSUP: renameExclusive, '${path}'`), { code: 'ENOTSUP' })
  }
  await fileSystem.renameExclusive(path, asPath(to))
}

/**
 * Promise face (`node:fs/promises`) over the same VFS. Each member answers the
 * union the VFS produces rather than Node's encoding-dependent overloads, so the
 * check here is that every name is a real `node:fs/promises` export.
 */
export const promises = {
  readFile: async (path: PathArg, options?: EncodingOption): Promise<Buffer | string> => {
    const bytes = await vfs().promises.readFile(asPath(path)) as Uint8Array
    const buffer = asBuffer(bytes)
    const encoding = encodingOf(options)
    return encoding === undefined ? buffer : buffer.toString(encoding)
  },
  writeFile: async (
    path: PathArg,
    data: string | Uint8Array,
    options?: { flag?: string; mode?: number } | BufferEncoding | null,
  ): Promise<void> => {
    const flag = typeof options === 'object' && options !== null ? options.flag : undefined
    const mode = typeof options === 'object' && options !== null ? options.mode : undefined
    await vfs().promises.writeFile(asPath(path), data, {
      ...flag === undefined ? {} : { flag },
      ...mode === undefined ? {} : { mode },
    })
  },
  appendFile: (path: PathArg, data: string | Uint8Array): Promise<void> => vfs().promises.appendFile(asPath(path), data),
  mkdir: (path: PathArg, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined> =>
    vfs().promises.mkdir(asPath(path), options),
  mkdtemp: (prefix: string): Promise<string> => vfs().promises.mkdtemp(prefix),
  readdir: async (
    path: PathArg,
    options?: { withFileTypes?: boolean } | BufferEncoding,
  ): Promise<string[] | Dirent[]> => {
    const target = asPath(path)
    if (typeof options !== 'object' || options === null || options.withFileTypes !== true) {
      return vfs().promises.readdir(target)
    }
    const entries: VfsDirent[] = await vfs().promises.readdir(target, { withFileTypes: true })
    return entries.map(entry => new Dirent(entry.name, target, entry.isFile()))
  },
  stat: (path: PathArg, options?: VfsStatOptions): Promise<VfsStats | VfsBigIntStats> => vfs().promises.stat(asPath(path), options),
  lstat: (path: PathArg, options?: VfsStatOptions): Promise<VfsStats | VfsBigIntStats> => vfs().promises.lstat(asPath(path), options),
  realpath: (path: PathArg): Promise<string> => vfs().promises.realpath(asPath(path)),
  rm: (path: PathArg, options?: { recursive?: boolean; force?: boolean }): Promise<void> => vfs().promises.rm(asPath(path), options),
  unlink: (path: PathArg): Promise<void> => vfs().promises.unlink(asPath(path)),
  rename: (from: PathArg, to: PathArg): Promise<void> => vfs().promises.rename(asPath(from), asPath(to)),
  access: (path: PathArg): Promise<void> => vfs().promises.access(asPath(path)),
  chmod: (path: PathArg, mode: number | string): Promise<void> => vfs().promises.chmod(asPath(path), numericMode(mode)),
  cp: async (from: PathArg, to: PathArg): Promise<void> => {
    const source = asPath(from)
    const target = asPath(to)
    if ((await promises.stat(source)).isDirectory()) {
      await promises.mkdir(target, { recursive: true })
      for (const name of await vfs().promises.readdir(source)) await promises.cp(`${source}/${name}`, `${target}/${name}`)
      return
    }
    await promises.mkdir(dirname(target), { recursive: true })
    await promises.writeFile(target, await promises.readFile(source) as Buffer)
  },
  // The VFS keeps both names attached to one file identity until either name is removed.
  link: (from: PathArg, to: PathArg): Promise<void> => vfs().promises.link(asPath(from), asPath(to)),
  open: async (path: PathArg, flags: string | number = 'r', mode?: number): Promise<FileHandle> => {
    const target = asPath(path)
    const access = fileOpenFlags(flags)
    if (vfs().needsAsyncAccess?.(target) === true) return await openAsyncHandle(target, access, mode)
    await vfs().whenReadable(target)
    return openHandleSync(path, access, mode)
  },
  opendir: async (path: PathArg): Promise<Dir> => {
    const target = asPath(path)
    if (vfs().needsAsyncAccess === undefined) return opendirSync(path)
    const handle = await vfs().promises.opendir(target)
    return {
      path: handle.path,
      async read(): Promise<Dirent | null> {
        const entry = await handle.read()
        if (entry === null) return null
        const stats = await vfs().promises.lstat(join(target, entry.name))
        return new Dirent(entry.name, target, stats.isFile())
      },
      close: () => handle.close(),
      closeSync: () => { throw Object.assign(new Error(`ENOTSUP: synchronous directory close, '${target}'`), { code: 'ENOTSUP' }) },
      async *[Symbol.asyncIterator]() {
        for await (const entry of handle) yield new Dirent(entry.name, target, entry.isFile())
      },
    }
  },
  truncate: (path: PathArg, length = 0): Promise<void> => vfs().promises.truncate(asPath(path), length),
  watch: watchAsync,
  constants,
} satisfies Partial<Record<keyof typeof import('node:fs/promises'), unknown>>

/** CommonJS interop marker: the worker loader hands `default` to default imports (see ./builtins.ts). */
export const __esModule = true

/**
 * Members Node declares as encoding- and option-dependent overload ladders
 * (`readFileSync` answering `Buffer` XOR `string`, `statSync` answering `Stats`
 * XOR `BigIntStats`, `mkdirSync` answering `string` XOR `void`). This module
 * answers the union its VFS actually produces from one signature, which no single
 * signature can present as all of Node's overloads; `realpath` additionally
 * carries Node's `.native` member, and `constants`, `promises`, and `Dirent` hold
 * the subsets the host tree reads.
 */
type OwnSignature =
  | 'constants' | 'promises' | 'Dirent' | 'FSWatcher' | 'StatWatcher' | 'ReadStream' | 'WriteStream'
  | 'readFileSync' | 'writeFileSync' | 'appendFileSync' | 'statSync' | 'lstatSync' | 'realpathSync' | 'realpath'
  | 'readdirSync' | 'mkdirSync' | 'mkdtempSync' | 'rmSync' | 'opendirSync'
  | 'openSync' | 'readSync' | 'writeSync' | 'stat' | 'lstat' | 'watch' | 'watchFile' | 'unwatchFile'
  | 'createReadStream' | 'createWriteStream'

/**
 * The `node:fs` declarations this module stands in for. Every other member is
 * checked against Node; `openHandleSync` is the worker's own handle opener, which
 * `promises.open` answers with and Node has no synchronous counterpart for.
 */
type NodeFace = Partial<Omit<typeof import('node:fs'), OwnSignature>>
  & Record<OwnSignature | 'openHandleSync', unknown>

/** CommonJS default export: the members `require()` hands a caller of this module. */
export default {
  constants, promises, Dirent, FSWatcher, StatWatcher, ReadStream, WriteStream,
  readFileSync, writeFileSync, appendFileSync, existsSync, statSync, stat, lstatSync, lstat, realpathSync, realpath, chmodSync,
  readdirSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, renameSync, accessSync, opendirSync,
  openHandleSync, linkSync,
  openSync, readSync, writeSync, closeSync, watch, watchFile, unwatchFile,
  createReadStream, createWriteStream,
} satisfies NodeFace
