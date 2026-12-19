import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleFunction } from '../src/runtime/node/bundle-function'

describe('bundleFunction runtime env preservation', () => {
  test('does not constant-fold host NODE_ENV or tenant process.env reads during deploy bundling', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'sc-lite-bundle-env-'))
    const entryPath = join(scratch, 'index.ts')
    const previousNodeEnv = process.env['NODE_ENV']
    const previousTenantFlag = process.env['TENANT_RUNTIME_MODE']
    let outPath: string | undefined
    try {
      process.env['NODE_ENV'] = 'production'
      process.env['TENANT_RUNTIME_MODE'] = 'build-host-leak'
      await writeFile(
        entryPath,
        `
          export default {
            fetch() {
              return Response.json({
                nodeEnv: process.env.NODE_ENV ?? 'unset',
                mode: process.env.TENANT_RUNTIME_MODE ?? 'dynamic',
                bunEnv: Bun.env.NODE_ENV ?? 'unset',
                bunMode: Bun.env.TENANT_RUNTIME_MODE ?? 'dynamic',
                metaEnv: import.meta.env.NODE_ENV ?? 'unset',
                metaMode: import.meta.env.TENANT_RUNTIME_MODE ?? 'dynamic',
              })
            }
          }
        `,
        'utf8'
      )

      outPath = await bundleFunction(entryPath, 'env-guard')
      const bundledCode = await readFile(outPath, 'utf8')

      expect(bundledCode).toContain('process.env.NODE_ENV')
      expect(bundledCode).toContain('process.env.TENANT_RUNTIME_MODE')
      expect(bundledCode).toContain('Bun.env.NODE_ENV')
      expect(bundledCode).toContain('Bun.env.TENANT_RUNTIME_MODE')
      expect(bundledCode).toContain('import.meta.env.NODE_ENV')
      expect(bundledCode).toContain('import.meta.env.TENANT_RUNTIME_MODE')
      expect(bundledCode).not.toContain('"production"')
      expect(bundledCode).not.toContain('build-host-leak')
    } finally {
      if (previousNodeEnv === undefined) delete process.env['NODE_ENV']
      else process.env['NODE_ENV'] = previousNodeEnv
      if (previousTenantFlag === undefined) delete process.env['TENANT_RUNTIME_MODE']
      else process.env['TENANT_RUNTIME_MODE'] = previousTenantFlag
      await rm(scratch, { recursive: true, force: true })
      if (outPath) await rm(outPath, { force: true }).catch(() => {})
    }
  })
})
