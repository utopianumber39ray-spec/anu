import { isAbsolute, relative, resolve } from 'node:path'

export class HermesPermissionError extends Error {
  override readonly name = 'HermesPermissionError'
}

export interface HermesPermissionScope {
  readonly workspace: string
  readonly hermesHome: string
}

const FILE_TOOLS = new Set(['read_file', 'write_file', 'patch', 'search_files', 'edit_file', 'glob', 'grep', 'image'])
const WEB_TOOLS = new Set(['web_search', 'web_fetch', 'web_extract', 'browser'])
const COMMAND_TOOLS = new Set(['terminal', 'execute_code'])

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) strings(item, out)
  }
  return out
}

function inside(path: string, root: string): boolean {
  const absolute = resolve(path)
  return absolute === root || absolute.startsWith(`${root}/`)
}

/** Scope every tool call to one user's workspace and Hermes home. */
export function enforceHermesPermission(tool: string, input: unknown, scope: HermesPermissionScope): void {
  const workspace = resolve(scope.workspace)
  const hermesHome = resolve(scope.hermesHome)
  const values = strings(input)

  if (FILE_TOOLS.has(tool)) {
    for (const value of values) {
      if (!isAbsolute(value)) continue
      if (value.includes('\0')) throw new HermesPermissionError(`NUL in path for ${tool}`)
      if (!inside(value, workspace) && !inside(value, hermesHome)) {
        throw new HermesPermissionError(`${tool} cannot access ${value}: outside this user's workspace`)
      }
    }
  }

  if (COMMAND_TOOLS.has(tool)) {
    for (const value of values) {
      if (value.includes('\0')) throw new HermesPermissionError(`NUL in command for ${tool}`)
      if (value.includes('..')) throw new HermesPermissionError(`${tool} cannot traverse with ..`)
      const absolute = value.match(/(?:^|\s)(\/[^\s'";|&]+)/g) ?? []
      for (const match of absolute) {
        const candidate = match.trim()
        if (!inside(candidate, workspace) && !inside(candidate, hermesHome)) {
          throw new HermesPermissionError(`${tool} cannot access ${candidate}: outside this user's workspace`)
        }
      }
    }
  }

  if (WEB_TOOLS.has(tool)) {
    for (const value of values) {
      if (/^https?:\/\//i.test(value) && !/^https:\/\//i.test(value)) {
        throw new HermesPermissionError(`${tool} requires https`)
      }
    }
  }
}
