import { browser } from 'wxt/browser';
import { type BackupConfig, requiredAccess } from '../background/backup/scheduler';
import { dropboxTarget } from './dropbox';
import { type BackupTarget, oxicloudTarget, s3Target, webdavTarget } from './targets';

/** The one place a config becomes a target; `local` is the Downloads target (needs browser APIs). */
export function makeTarget(cfg: BackupConfig, local: () => BackupTarget): BackupTarget {
  switch (cfg.target) {
    case 'webdav':
      return webdavTarget(cfg.webdav);
    case 'oxicloud': {
      const access = requiredAccess(cfg);
      return oxicloudTarget(cfg.oxicloud, async () =>
        browser.permissions.contains(access as never),
      );
    }
    case 's3':
      return s3Target(cfg.s3);
    case 'dropbox':
      return dropboxTarget(cfg.dropbox);
    default:
      return local();
  }
}
