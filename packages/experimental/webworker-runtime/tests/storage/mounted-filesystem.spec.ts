import { expect, test } from 'vitest'
import { promises } from '../../src/node/builtin_modules/implemented/fs.ts'
import { hostFileSystem } from '../../src/shell/fs-access.ts'
import { setActiveVfs } from '../../src/storage/active.ts'
import { MemoryVfs } from '../../src/storage/memory.ts'

test('shell and Node promise operations see the same asynchronously supplied files', async () => {
  const image = new MemoryVfs()
  const persistent = new MemoryVfs()
  persistent.seedDirectory('/dsh/workspace')
  // Keep the image empty at the mount. Synchronous reads therefore fail if a
  // consumer accidentally uses them instead of going through the backend.
  Object.assign(image.promises, persistent.promises)
  setActiveVfs(image)
  try {
    await promises.writeFile('/dsh/workspace/report.txt', 'first', { flag: 'wx' })
    const shell = hostFileSystem()
    expect(await shell.list('/dsh/workspace')).toEqual([{ name: 'report.txt', directory: false }])
    await shell.writeText('/dsh/workspace/report.txt', ' second', true)
    await shell.rename('/dsh/workspace/report.txt', '/dsh/workspace/moved.txt')
    expect(await promises.readFile('/dsh/workspace/moved.txt', 'utf8')).toBe('first second')
    expect(await shell.stat('/dsh/workspace/report.txt')).toBeUndefined()
    await expect(promises.writeFile('/dsh/workspace/moved.txt', 'overwrite', { flag: 'ax' }))
      .rejects.toMatchObject({ code: 'EEXIST' })
    expect(image.existsSync('/dsh/workspace/moved.txt')).toBe(false)
  } finally {
    setActiveVfs(new MemoryVfs())
  }
})
