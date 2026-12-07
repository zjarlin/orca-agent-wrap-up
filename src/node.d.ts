// Types only: the handful of Node built-ins this worker uses, declared so `tsc --noEmit` passes
// without installing @types/node (Orca ships no Node typings, and this repo commits no
// node_modules). Erased at run time — there is no runtime effect.

declare const process: {
  platform: string
  env: Record<string, string | undefined>
  resourcesPath?: string
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    env?: Record<string, string | undefined>
    timeout?: number
    maxBuffer?: number
    windowsHide?: boolean
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string
  }
  export default path
}
