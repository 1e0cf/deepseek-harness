/**
 * Resolution options for filesystem calls in the Session's current directory.
 * Non-agent calls leave directory defaults to the filesystem provider.
 * @module @deepseek-ai/dsh-tool-fs/session-cwd
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { FsResolveOptions } from '@deepseek-ai/dsh-fs'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-working-directory'

/**
 * Resolve the current directory, the shell-visible variable environment, and cancellation for a filesystem call.
 * The environment layers the scrubbed system environment under the managed `DSH_*` snapshot, mirroring the
 * environment a bash call runs with; local path expansion may reference any variable it carries.
 * @param ctx - context containing the working-directory and optional shell-environment services.
 * @param exec - tool execution supplying the agent and cancellation.
 * @returns filesystem resolution options for this call.
 */
export async function sessionResolveOptions(
  ctx: Context,
  exec: ToolExecution,
): Promise<FsResolveOptions> {
  const cwd = exec.agent === undefined
    ? undefined
    : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const shellEnv = ctx.get('shellEnv')
  const env = { ...scrubbedParentEnv(), ...shellEnv?.collect(exec) }
  return { ...cwd !== undefined ? { cwd } : {}, env, signal: exec.signal }
}
