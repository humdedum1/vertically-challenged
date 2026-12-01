<script lang="ts">
import { browser } from 'wxt/browser';
import {
  type BackupConfig,
  type BackupStatus,
  CONFIG_KEY,
  DEFAULT_CONFIG,
  type Interval,
  parseConfig,
  parseStatus,
  prepareSave,
  RETENTION_ERROR_PREFIX,
  STATUS_KEY,
  type TargetKind,
} from '../../../background/backup/scheduler';
import {
  authUrl,
  codeFromRedirect,
  DROPBOX_ORIGINS,
  exchangeCode,
  newPkce,
} from '../../../backup/dropbox';
import { isPlainHttp } from '../../../backup/targets';
import { FIREFOX } from '../../../shared/browser-urls';
import { FRAMED, FRAMED_NOTE } from '../../api';
import Button from '../../components/controls/Button.svelte';
import Field from '../../components/controls/Field.svelte';
import Select from '../../components/controls/Select.svelte';
import TextInput from '../../components/controls/TextInput.svelte';

/** Shared with the manual backup in BackupCard; saved with these settings. */
let { passphrase }: { passphrase: string } = $props();

let cfg = $state<BackupConfig>(structuredClone(DEFAULT_CONFIG));
let status = $state<BackupStatus>({});
let error = $state('');
let running = $state(false);
let saved = $state(false);

$effect(() => {
  const read = async (config: boolean) => {
    const s = await browser.storage.local.get([CONFIG_KEY, STATUS_KEY]);
    // Status changes while a run is going must not wipe fields the user is typing.
    if (config) cfg = parseConfig(s[CONFIG_KEY]);
    status = parseStatus(s[STATUS_KEY]);
  };
  void read(true);
  const on = (c: Record<string, unknown>, area: string) =>
    area === 'local' && void read(CONFIG_KEY in c);
  browser.storage.onChanged.addListener(on);
  return () => browser.storage.onChanged.removeListener(on);
});

/** Runs on a click, because permission requests need a user gesture. */
async function save(next: BackupConfig, manual = false): Promise<void> {
  error = '';
  saved = false;
  try {
    // Synchronous up to the request, so the click still authorizes the prompt.
    const { config, access } = prepareSave(next, passphrase, manual);
    if (access && !(await browser.permissions.request(access as never)))
      throw new Error('Permission was not granted, so nothing was saved');
    await browser.storage.local.set({ [CONFIG_KEY]: config });
    saved = true;
  } catch (err) {
    error = err instanceof Error ? err.message : 'Couldn’t save the backup settings';
  }
}

async function connectDropbox(): Promise<void> {
  error = '';
  saved = false;
  try {
    const appKey = cfg.dropbox.appKey.trim();
    if (!appKey) throw new Error('Enter your Dropbox app key first');
    if (
      !(await browser.permissions.request({
        permissions: FIREFOX ? [] : ['identity'],
        origins: DROPBOX_ORIGINS,
      }))
    )
      throw new Error('Permission was not granted');
    const redirect = browser.identity.getRedirectURL();
    const p = await newPkce();
    const back = await browser.identity.launchWebAuthFlow({
      url: authUrl(appKey, redirect, p.challenge, p.state),
      interactive: true,
    });
    if (!back) throw new Error('Dropbox sign-in was cancelled');
    const refreshToken = await exchangeCode(
      appKey,
      codeFromRedirect(back, p.state),
      p.verifier,
      redirect,
    );
    await save({ ...cfg, dropbox: { appKey, refreshToken } });
  } catch (err) {
    error = err instanceof Error ? err.message : 'Couldn’t connect to Dropbox';
  }
}

async function runNow(): Promise<void> {
  running = true;
  error = '';
  try {
    // Ask from this click even when scheduling is off, then run with the saved form.
    await save(cfg, true);
    if (error) return;
    const r: BackupStatus = await browser.runtime.sendMessage({ type: 'runBackup' });
    if (r?.error) error = r.error;
  } catch (err) {
    error = err instanceof Error ? err.message : 'Backup failed';
  } finally {
    running = false;
  }
}

const last = $derived(status.at ? new Date(status.at).toLocaleString() : 'never');
const problem = $derived.by(() => {
  const text = error || status.error || '';
  if (text.startsWith(RETENTION_ERROR_PREFIX)) return `Backup saved. ${text}`;
  return error || (text && `Last run failed: ${text}`);
});
const redirectUri = browser.identity?.getRedirectURL?.() ?? '';
const insecure = $derived(
  (cfg.target === 'webdav' && isPlainHttp(cfg.webdav.url)) ||
    (cfg.target === 'oxicloud' && isPlainHttp(cfg.oxicloud.server)) ||
    (cfg.target === 's3' && isPlainHttp(cfg.s3.endpoint)),
);
const remote = $derived(cfg.target !== 'downloads');
</script>

<div class="auto" data-sf-group>
  {#if FRAMED}
    <p class="hint">{FRAMED_NOTE}</p>
  {:else}
    <Field label="Where to save" for="vc-backup-target">
      <Select id="vc-backup-target" value={cfg.target} onchange={(v) => (cfg.target = v as TargetKind)}>
        <option value="downloads">Downloads folder</option>
        <option value="webdav">WebDAV (Nextcloud, ownCloud…)</option>
        <option value="oxicloud">OxiCloud</option>
        <option value="s3">S3-compatible (AWS, R2, B2, MinIO…)</option>
        <option value="dropbox">Dropbox</option>
      </Select>
    </Field>
  {/if}

  {#if cfg.target === 'webdav'}
    <Field label="Folder URL" for="vc-wd-url">
      <TextInput id="vc-wd-url" label="WebDAV folder URL" placeholder="https://cloud.example.com/remote.php/dav/files/me/Backups" mono value={cfg.webdav.url} oninput={(v) => (cfg.webdav.url = v)} />
    </Field>
    <Field label="User" for="vc-wd-user">
      <TextInput id="vc-wd-user" label="WebDAV user" value={cfg.webdav.user} oninput={(v) => (cfg.webdav.user = v)} />
    </Field>
    <Field label="Password (use an app password)" for="vc-wd-pass">
      <TextInput id="vc-wd-pass" secret label="WebDAV password" value={cfg.webdav.password} oninput={(v) => (cfg.webdav.password = v)} />
    </Field>
  {:else if cfg.target === 'oxicloud'}
    <Field label="Server" for="vc-oxi-server">
      <TextInput id="vc-oxi-server" label="OxiCloud server" placeholder="https://cloud.example.com" mono value={cfg.oxicloud.server} oninput={(v) => (cfg.oxicloud.server = v)} />
    </Field>
    <Field label="Username" for="vc-oxi-user">
      <TextInput id="vc-oxi-user" label="OxiCloud username" value={cfg.oxicloud.user} oninput={(v) => (cfg.oxicloud.user = v)} />
    </Field>
    <Field label="App password (Profile → App Passwords)" for="vc-oxi-pass">
      <TextInput id="vc-oxi-pass" secret label="OxiCloud app password" value={cfg.oxicloud.password} oninput={(v) => (cfg.oxicloud.password = v)} />
    </Field>
    <Field label="Folder in your drive" for="vc-oxi-folder">
      <TextInput id="vc-oxi-folder" label="OxiCloud folder" value={cfg.oxicloud.folder} oninput={(v) => (cfg.oxicloud.folder = v)} />
    </Field>
  {:else if cfg.target === 'dropbox'}
    <p class="hint">
      Create an “App folder” app at dropbox.com/developers/apps (scoped access, permissions
      files.content.write and files.content.read), add <code>{redirectUri}</code> as a redirect URI,
      then paste its app key. Backups go to Apps/&lt;your app&gt; only.
    </p>
    <Field label="Dropbox app key" for="vc-db-key">
      <TextInput id="vc-db-key" label="Dropbox app key" mono value={cfg.dropbox.appKey} oninput={(v) => (cfg.dropbox.appKey = v)} />
    </Field>
    {#if !FRAMED}
      <div class="row">
        <Button onclick={connectDropbox}>{cfg.dropbox.refreshToken ? 'Reconnect Dropbox' : 'Connect Dropbox'}</Button>
        <span class="hint">{cfg.dropbox.refreshToken ? 'Connected' : 'Not connected'}</span>
      </div>
    {/if}
  {:else if cfg.target === 's3'}
    <Field label="Endpoint" for="vc-s3-endpoint">
      <TextInput id="vc-s3-endpoint" label="S3 endpoint" placeholder="https://s3.eu-west-1.amazonaws.com" mono value={cfg.s3.endpoint} oninput={(v) => (cfg.s3.endpoint = v)} />
    </Field>
    <Field label="Region (use auto for R2)" for="vc-s3-region">
      <TextInput id="vc-s3-region" label="S3 region" value={cfg.s3.region} oninput={(v) => (cfg.s3.region = v)} />
    </Field>
    <Field label="Bucket" for="vc-s3-bucket">
      <TextInput id="vc-s3-bucket" label="S3 bucket" value={cfg.s3.bucket} oninput={(v) => (cfg.s3.bucket = v)} />
    </Field>
    <Field label="Folder (optional)" for="vc-s3-prefix">
      <TextInput id="vc-s3-prefix" label="S3 folder prefix" value={cfg.s3.prefix} oninput={(v) => (cfg.s3.prefix = v)} />
    </Field>
    <Field label="Access key" for="vc-s3-access">
      <TextInput id="vc-s3-access" label="S3 access key" mono value={cfg.s3.accessKey} oninput={(v) => (cfg.s3.accessKey = v)} />
    </Field>
    <Field label="Secret key" for="vc-s3-secret">
      <TextInput id="vc-s3-secret" secret label="S3 secret key" mono value={cfg.s3.secretKey} oninput={(v) => (cfg.s3.secretKey = v)} />
    </Field>
  {/if}

  <Field label="How often" for="vc-backup-interval">
    <Select id="vc-backup-interval" value={cfg.interval} onchange={(v) => (cfg.interval = v as Interval)}>
      <option value="off">Off</option>
      <option value="daily">Daily</option>
      <option value="weekly">Weekly</option>
    </Select>
  </Field>
  {#if cfg.target === 'oxicloud'}
    <p class="hint">
      OxiCloud keeps every copy: old backups are never deleted automatically. Remove them in
      OxiCloud when you no longer need them.
    </p>
  {:else if remote}
    <Field label="Copies to keep" for="vc-backup-keep">
      <Select id="vc-backup-keep" value={String(cfg.keep)} onchange={(v) => (cfg.keep = Number(v))}>
        {#each [3, 7, 14, 30] as n}<option value={String(n)}>{n}</option>{/each}
      </Select>
    </Field>
    {#if cfg.target === 'webdav'}
      <p class="hint">
        Deleting old copies needs a server that enforces <span class="nowrap">If-Match</span> on DELETE. A server that ignores
        it can delete a changed or replaced item without warning. For OxiCloud, choose the OxiCloud
        target and remove old copies yourself.
      </p>
    {:else if cfg.target === 's3'}
      <p class="hint">
        Old copies are deleted automatically only on Amazon S3 (an
        <span class="nowrap">s3.&lt;region&gt;.amazonaws.com</span> endpoint), which
        enforces <span class="nowrap">If-Match</span> on DELETE. Other S3-compatible services keep
        every copy and show a warning; remove old copies there yourself.
      </p>
    {/if}
  {/if}

  {#if insecure}
    <p class="error" role="alert">
      This address uses http://, so your login and backup travel unencrypted. Use https:// unless
      the server is on a network you fully trust, and set a passphrase.
    </p>
  {/if}
  <details class="how">
    <summary>How automatic backups work</summary>
    <p class="hint">
      {#if remote}
        Only the server you choose is contacted; the browser asks permission for that address
        alone.
        {#if cfg.target === 'oxicloud'}
          Old copies stay on the server until you delete them.
        {:else if cfg.target === 'webdav'}
          After a successful backup, cleanup deletes only copies uploaded since this browser was
          started, with the same settings and login, that still hold exactly what was sent and open
          with the current passphrase: the oldest, beyond the number to keep. Copies from before a
          browser restart or extension update, with an earlier passphrase, changed on the server or
          without a clear owner stay until you remove them by hand, with a warning.
          Nothing is deleted when the listing is incomplete, a copy is dated after the run, or
          there are too many or too large copies to check. Each deletion needs the strong <span class="nowrap">ETag</span> the
          download returned, unchanged and with no redirect; otherwise the copy stays and a
          warning shows, though deletions already made stay made. The server must also enforce
          <span class="nowrap">If-Match</span>, as noted above.
        {:else}
          After a successful backup, cleanup deletes only copies uploaded since this browser was
          started, with the same settings and login, that still hold exactly what was sent and open
          with the current passphrase: the oldest, beyond the number to keep, and only if each is
          still the revision it read. Copies from before a browser restart or extension update, with
          an earlier passphrase, changed on the server or without a clear owner stay until you remove
          them by hand, with a warning. Nothing is deleted when the listing is incomplete (S3 checks one
          page of up to 1,000 files), a copy is dated after the run, or there are too many or too
          large copies to check.
        {/if}
        Without a passphrase the server can read every saved URL.
      {:else}
        Saved to Downloads/Vertically Challenged Backups. Browsers can’t delete old files for you.
      {/if}
      Unchanged data is skipped. Credentials and the passphrase stay on this device in plain form,
      and are never synced or included in a backup.
    </p>
  </details>

  {#if !FRAMED}
    <div class="row">
      <Button variant="primary" onclick={() => save(cfg)}>Save schedule</Button>
      <Button disabled={running} onclick={runNow}>{running ? 'Backing up…' : 'Back up now'}</Button>
    </div>
  {/if}
  <p class="hint" role="status">{saved ? 'Saved. ' : ''}Last backup: {last}{status.name ? ` (${status.name})` : ''}</p>
  {#if status.cleanup && !problem}
    <p class="hint">Cleanup of old copies has not finished. If it was interrupted, the next backup repeats it.</p>
  {/if}
  <p class="error" role="alert">{problem}</p>
</div>

<style>
  .auto { display: flex; flex-direction: column; gap: var(--gap); }
  .row { display: flex; flex-wrap: wrap; gap: 8px; }
  .hint, .error { margin: 0; font-size: calc(var(--font-size) - 1px); color: var(--mOnSurfaceVariant); }
  .error { color: var(--mError); }
  .error:empty { display: none; }
  .nowrap { white-space: nowrap; }
  .how summary { cursor: pointer; font-size: calc(var(--font-size) - 1px); color: var(--mOnSurfaceVariant); }
  .how p { margin-top: 6px; }
</style>
