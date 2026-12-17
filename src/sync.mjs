import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expandHome } from './providers/magpie.mjs';

export function syncReportToDrive(filePath, config) {
  const results = [];

  // Optional local folder export (e.g., Obsidian vault, iCloud, Dropbox, mounted Drive)
  if (config.sync?.localDir) {
    try {
      const destDir = expandHome(config.sync.localDir);
      fs.mkdirSync(destDir, { recursive: true });
      const destFile = path.join(destDir, path.basename(filePath));
      fs.copyFileSync(filePath, destFile);
      results.push(`local:${destFile}`);
    } catch (err) {
      return { synced: false, reason: `local copy failed: ${err.message}` };
    }
  }

  // Optional rclone sync
  if (config.sync?.enableRclone) {
    const remote = config.sync.rcloneRemote || 'gdrive:Trendshift精选';
    try {
      execFileSync('rclone', ['copy', filePath, remote], {
        encoding: 'utf8',
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      results.push(remote);
    } catch (err) {
      return {
        synced: results.length > 0,
        remote,
        reason: err.stderr?.toString() || err.message,
      };
    }
  }

  if (results.length === 0) {
    return { synced: false, reason: 'sync disabled in config' };
  }
  return { synced: true, remote: results.join(', ') };
}
