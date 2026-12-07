// Types only: the handful of Node built-ins this worker uses, declared so `tsc --noEmit` passes
// without installing @types/node (Orca ships no Node typings, and this repo commits no
// node_modules). Erased at run time — there is no runtime effect.

declare const process: {
  platform: string
  pid: number
  env: Record<string, string | undefined>
  resourcesPath?: string
  cwd(): string
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    env?: Record<string, string | undefined>
    timeout?: number
    maxBuffer?: number
    windowsHide?: boolean
    stdio?: 'pipe' | 'inherit' | 'ignore' | readonly ('pipe' | 'inherit' | 'ignore')[]
  }
  export interface ExecFileError extends Error {
    code?: number | string
    killed?: boolean
    signal?: string
  }
  export function execFileSync(file: string, args: readonly string[], options?: ExecFileOptions): string
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void
  ): { kill?: (signal?: string) => boolean }
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string, encoding: 'utf8'): void
  export function renameSync(from: string, to: string): void
  export function unlinkSync(path: string): void
  export function mkdirSync(path: string, options: { recursive: true }): string | undefined
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string
  }
  export default path
}

declare module 'node:os' {
  const os: {
    homedir(): string
    tmpdir(): string
  }
  export default os
}

declare module 'node:crypto' {
  const crypto: {
    randomBytes(size: number): { toString(encoding: 'hex'): string }
    createHash(algorithm: string): { update(data: string): { digest(encoding: 'hex'): string } }
  }
  export default crypto
}
