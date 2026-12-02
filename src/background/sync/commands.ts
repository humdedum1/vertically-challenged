/**
 * Panel commands for sync: acting on another device's workspaces and sessions, forgetting a
 * device, renaming this one. Another device's document is re-read from sync storage, so a
 * command acts on what is published now, not on what the panel last showed.
 */

import { isEmptyLayout } from '../../shared/layout';
import type { SyncMessage } from '../../shared/protocol';
import { layoutFromSaved, type SyncDoc } from '../../shared/sync';
import { readSync } from '../../shared/sync-store';
import type { PinManager } from '../pins/pin-manager';
import type { SessionLayouts } from '../sessions';
import type { SyncPublisher } from './publisher';

export interface SyncCommandDeps {
  publisher: SyncPublisher;
  pins: PinManager;
  syncArea: { get(keys: null): Promise<Record<string, unknown>> };
  createWindow(): Promise<{ id?: number }>;
  restoreSession: (
    session: SyncDoc['sessions'][number],
    target: 'newWindow' | 'currentWindow',
    windowId: number,
    discard: boolean,
    layouts?: SessionLayouts,
  ) => Promise<string>;
  keepSession(session: SyncDoc['sessions'][number]): Promise<void>;
  restoreDiscarded(): Promise<boolean>;
}

const GONE = 'That device no longer shares it';
const INCOGNITO = "Workspaces can't be added to an incognito window";

async function docOf(deps: SyncCommandDeps, deviceId: string): Promise<SyncDoc | null> {
  const me = await deps.publisher.device();
  if (deviceId === me.id) return null;
  const { docs } = await readSync(await deps.syncArea.get(null));
  return docs.find((d) => d.device.id === deviceId) ?? null;
}

/** Runs a sync command; returns a message for the panel's toast, or null. */
export async function runSyncCommand(
  msg: SyncMessage,
  deps: SyncCommandDeps,
): Promise<string | null> {
  switch (msg.type) {
    case 'syncWorkspace': {
      const ws = (await docOf(deps, msg.deviceId))?.workspaces.find(
        (w) => w.id === msg.workspaceId,
      );
      if (!ws) return GONE;
      await deps.pins.loaded;
      if (msg.action === 'apply' && deps.pins.layoutOf(msg.windowId).incognito) return INCOGNITO;
      const ordinary = ws.window.tabs.filter((t) => !t.pinned);
      const snapshot = {
        id: ws.id,
        name: ws.name,
        createdAt: Date.now(),
        windows: [ws.window],
      };
      const restoreOrdinary = async (windowId: number): Promise<void> => {
        if (ordinary.length)
          await deps.restoreSession(
            { ...snapshot, windows: [{ tabs: ordinary, groups: ws.window.groups }] },
            'currentWindow',
            windowId,
            await deps.restoreDiscarded(),
            deps.pins,
          );
      };
      const layout = layoutFromSaved(ws.window, ws.name);
      const hasSetup = !isEmptyLayout(layout);
      if (!hasSetup && !ordinary.length) return `“${ws.name}” has nothing that can be opened here`;
      if (msg.action === 'keep') {
        const result = hasSetup ? await deps.pins.importSetup(layout) : null;
        if (result === 'full')
          return 'Window setups is full. Free a slot before keeping this workspace.';
        if (hasSetup && result === null) return `“${ws.name}” could not be kept here`;
        if (ordinary.length) await deps.keepSession(snapshot);
        const savedIn = hasSetup ? ['Window setups'] : [];
        if (ordinary.length) savedIn.push('Saved sessions');
        return `Kept “${ws.name}” in ${savedIn.join(' and ')}`;
      }
      const windowId = msg.action === 'open' ? (await deps.createWindow())?.id : msg.windowId;
      if (windowId === undefined) return `“${ws.name}” could not be opened here`;
      const refused = hasSetup ? await deps.pins.useWorkspace(layout, windowId, msg.action) : null;
      if (refused === 'full') return 'This window has no room for all of those pinned tabs';
      if (refused === 'incognito') return INCOGNITO;
      if (refused === 'unavailable') return `“${ws.name}” could not be opened here`;
      await restoreOrdinary(windowId);
      return msg.action === 'apply' ? `Added “${ws.name}” to this window` : null;
    }
    case 'syncSession': {
      const session = (await docOf(deps, msg.deviceId))?.sessions.find(
        (s) => s.id === msg.sessionId,
      );
      if (!session) return GONE;
      if (msg.action === 'keep') {
        await deps.keepSession(session);
        return `Kept “${session.name}” in Saved sessions`;
      }
      await deps.pins.loaded;
      return deps.restoreSession(
        session,
        msg.action,
        msg.windowId,
        await deps.restoreDiscarded(),
        deps.pins,
      );
    }
    case 'syncForget':
      await deps.publisher.forget(msg.deviceId);
      return null;
    case 'syncRename':
      await deps.publisher.rename(msg.name);
      return null;
    case 'syncNow':
      await deps.publisher.now();
      return null;
  }
}
