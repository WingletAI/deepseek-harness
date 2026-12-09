import * as fs from 'node:fs/promises'

/**
 * Publish a synced file without replacing the destination. The caller syncs the containing directory.
 * @param staged - synced temporary file, which may be moved
 * @param destination - final path in the same directory
 */
export async function publishSyncedFilePosix(staged: string, destination: string): Promise<void> {
  if (Object.hasOwn(fs, 'renameExclusive')) {
    const { renameExclusive } = fs as typeof fs & { renameExclusive: typeof fs.rename }
    try {
      await renameExclusive(staged, destination)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOTSUP') throw error
    }
  }
  await fs.link(staged, destination)
}
