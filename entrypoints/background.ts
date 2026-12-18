import {
    BookmarkEvent,
    BookmarkType,
    Status,
    SyncErrorKind,
    SyncNowMessage,
    type BookmarkEntry,
    type DiffResultType,
    type FlatBookmarks,
    type LocalBookmarkEntry,
    type MessageResponse,
    type SelfWrite,
    type StorageAdapter,
} from '@/entrypoints/shared/types'
import {
    notificationsEnableSetting,
    registerSettingsWatcher,
    resetSyncState,
    setDefaultSettings,
    SettingsKeys,
    syncBaseBookmarks,
    syncLastErrorSetting,
    syncLastSyncDateSetting,
    syncLastSyncValueSetting,
    syncStateTargetSetting,
    unregisterSettingsWatcher,
} from '@/entrypoints/shared/localsettings'

import { Alarm, TickAlarmName } from './bookmarks/alarm'
import { Bookmarks } from './bookmarks/bookmarks'
import { Storage } from './bookmarks/storage'
import { applyRemote, diffBase, emptyDiffResult, hasModifications } from './bookmarks/sync'
import {
    AppNotInstalledError,
    GitHubApiError,
    RemoteFileMissingError,
    RemoteTargetMissingError,
} from './bookmarks/gh-utils'
import { EmptyRemoteError, NotConfiguredError } from '@/entrypoints/shared/types'
import { syncErrorMessage } from '@/entrypoints/shared/syncutils'
import { t } from '@/entrypoints/shared/i18n'
import { SyncService } from './bookmarks/sync-service'
import { sortIfEnabled } from './bookmarks/sort'

/**
 * Background service worker.
 *
 * Listeners are registered synchronously at the top level: MV3 tears the worker
 * down when idle and replays events into a fresh one, so anything registered
 * inside an async callback would miss events after the first suspend.
 */

/**
 * One side of a three-way comparison — the local browser, or the sync target —
 * in the three forms the merge needs it.
 *
 * @typeParam T - Node type of this side's tree. The local side is
 * `LocalBookmarkEntry`, since it carries the browser node ids the apply pass
 * addresses; the remote side is plain `BookmarkEntry`.
 */
export type SyncSide<T extends BookmarkEntry = BookmarkEntry> = {
    /** The tree itself. */
    tree: Bookmarks<T>
    /** {@link tree} flattened, for keyed lookups during apply. */
    flat: FlatBookmarks<T>
    /** What this side changed relative to the base snapshot. */
    diff: DiffResultType
    /**
     * Version token this side was read at. Remote side only, and only when the
     * read actually returned content — an unchanged read leaves it undefined.
     */
    version?: string
}

/**
 * Shape check for a payload read back from a sync target, before it's adopted
 * as the remote tree.
 *
 * `fromXbsBookmarks` takes its input as-is with no validation — by design, for
 * the base-snapshot case where the input is our own previously-written output.
 * The remote read is different: it's someone else's file, possibly hand-edited
 * or truncated, and adopting a malformed shape flattens to an empty tree, which
 * diffs as "everything was removed" and drives `removeTree` for real. This is
 * the check standing between that and actual data loss.
 *
 * @param value - Parsed JSON from a target read.
 * @returns Whether it's usable as a bookmark tree root: a folder whose children
 * include both anchors.
 */
const isValidRemoteTree = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false

    const { type, children } = value as BookmarkEntry
    if (type !== BookmarkType.folder || !Array.isArray(children)) return false

    const hasBookmarkBar = children.some(c => c && typeof c === 'object' && c.type === BookmarkType.bookmarkbar)
    const hasOther = children.some(c => c && typeof c === 'object' && c.type === BookmarkType.other)

    return hasBookmarkBar && hasOther
}

/**
 * Reads the browser's current bookmark tree and diffs it against the base.
 *
 * @param baseMap - Flattened base snapshot from the last successful sync.
 * @returns The local side of the comparison. `version` is never set: the local
 * tree has no version token, only the sync target does.
 */
const checkLocal = async (baseMap: FlatBookmarks): Promise<SyncSide<LocalBookmarkEntry>> => {
    // browser's current bookmark tree.
    const local: Bookmarks<LocalBookmarkEntry> = new Bookmarks<LocalBookmarkEntry>()
    const [root] = await browser.bookmarks.getTree()
    if (root) {
        local.fromBrowser(root)
    }
    const flat = local.flatten()

    return { tree: local, flat, diff: diffBase(baseMap, flat) }
}

/**
 * Reads the sync target and diffs it against the base.
 *
 * @param adapter - Adapter for the configured target.
 * @param baseMap - Flattened base snapshot from the last successful sync.
 * @returns The remote side of the comparison. When the target is still at the
 * version last seen, this is an empty tree with an empty diff and no `version` —
 * indistinguishable from "remote has no changes", which is exactly how the
 * caller treats it.
 */
export const checkRemote = async (adapter: StorageAdapter, baseMap: FlatBookmarks): Promise<SyncSide> => {
    const lastChange = await syncLastSyncValueSetting.getValue()
    const readData = await adapter.read(lastChange)

    if (!readData.changed) {
        return { tree: new Bookmarks(), flat: new Map(), diff: emptyDiffResult() }
    }

    const remote: Bookmarks = new Bookmarks()
    if (readData.content === '') {
        // No file on the target at all. Coherent only when we have no base
        // either — the genuine first run against an empty target, which the
        // local-only branch then populates. With a base in hand it means the
        // recorded state and the target disagree, and letting the empty tree
        // through would diff as a removal of every bookmark and apply it.
        if (baseMap.size > 0) throw new EmptyRemoteError()
    } else {
        const parsed: unknown = JSON.parse(readData.content)
        if (!isValidRemoteTree(parsed)) {
            throw new Error('[xbooksync] remote content is not a valid bookmark tree')
        }

        remote.fromXbsBookmarks(parsed as BookmarkEntry)
    }

    const flat = remote.flatten()
    return { tree: remote, flat, diff: diffBase(baseMap, flat), version: readData.blobVersion }
}

/**
 * Re-reads the browser's bookmark tree, with no diff.
 *
 * Used after {@link applyRemote} has mutated the tree, to capture the merged
 * result — the pre-apply tree from {@link checkLocal} is stale by then, and the
 * new nodes' ids exist only in the browser.
 */
const readLocal = async (): Promise<Bookmarks<LocalBookmarkEntry>> => {
    const local: Bookmarks<LocalBookmarkEntry> = new Bookmarks<LocalBookmarkEntry>()
    const [root] = await browser.bookmarks.getTree()
    if (root) {
        local.fromBrowser(root)
    }

    return local
}

/**
 * Hands back the base snapshot if it describes `targetId`, and discards the
 * stored sync state if it describes anywhere else.
 *
 * The base and the version token are only meaningful against the target they
 * were recorded from — carried across to another, "in the base but not on the
 * target" reads as a deletion and `applyRemote` performs it. `selectSyncRepo`
 * and `disconnectGitHub` clear them before repointing the extension, but that
 * only covers state that was already stored when the user acted. It cannot cover
 * a pass that was *already running*: it holds its adapter and its base in memory,
 * and re-records both when it finishes, minutes later and against the old target.
 * Nor can it cover a pass that starts in the gap before `Storage` finishes
 * rebuilding, which is handed the outgoing adapter with the state already
 * cleared. Both end with state describing one target while the extension syncs
 * with another.
 *
 * So rather than trying to win those races, every pass labels what it records
 * with the target it actually used, and this refuses to adopt a label that isn't
 * ours. A refused base becomes a null one, which is the first-run state: both
 * diffs are pure additions, the trees merge, and nothing is deleted.
 *
 * @param targetId - `targetId` of the adapter this pass will use. `''` — a
 * targetless adapter — neither claims the state nor invalidates it, so the base
 * is passed through untouched: such an adapter reads nothing and refuses to
 * write, and a profile idling on it would otherwise throw away a base that is
 * still correct for the target it names.
 * @returns The base to diff against, or null if there is none to be had.
 */
const claimSyncState = async (targetId: string): Promise<BookmarkEntry | null> => {
    const base = await syncBaseBookmarks.getValue()
    if (!targetId) return base

    if ((await syncStateTargetSetting.getValue()) === targetId) return base

    // Labelled for somewhere else, or from before this key existed. Discarded
    // rather than merely ignored, so the version token goes with it — `checkRemote`
    // reads that itself, and a token from another target either 304s a read that
    // should have returned everything or fails every write as a conflict.
    if (base !== null || (await syncLastSyncValueSetting.getValue()) !== '') await resetSyncState()

    return null
}

/**
 * Records the outcome of a pass that changed something: what was synced, when,
 * and — the point of the label — where.
 *
 * The label is written first so the state is never briefly attributed to the
 * wrong target. A pass cut short after it lands leaves a label over a base that
 * predates it, which the next pass either recognizes as its own (and the base
 * was already correct for it) or discards; the reverse order would leave a fresh
 * base under whatever label happened to be there.
 *
 * @param targetId - The adapter this pass actually read and wrote, not whatever
 * is configured by the time this runs — the two differ precisely in the cases
 * {@link claimSyncState} exists to catch.
 * @param version - Version token the target is now at, or undefined to leave the
 * stored one alone.
 * @param content - Serialized tree that is now on the target, stored verbatim as
 * the next base so it is in the same canonical form that was written.
 * @param at - ISO timestamp for the pass.
 */
const recordSyncState = async ({
    targetId,
    version,
    content,
    at,
}: {
    targetId: string
    version: string | undefined
    content: string
    at: string
}): Promise<void> => {
    await syncStateTargetSetting.setValue(targetId)
    if (version !== undefined) await syncLastSyncValueSetting.setValue(version)
    await syncLastSyncDateSetting.setValue(at)
    await syncBaseBookmarks.setValue(JSON.parse(content) as BookmarkEntry)
}

/**
 * One sync pass: three-way merge between the browser, the sync target, and the
 * base snapshot recorded at the end of the last successful pass.
 *
 * Diffing both sides against that common ancestor is what distinguishes a real
 * edit from a stale copy, and gives four cases:
 *
 * - neither side changed — nothing to do;
 * - local only — push the browser's tree to the target;
 * - remote only — apply the target's tree to the browser;
 * - both — apply remote onto local, then push the merged result back.
 *
 * Whichever branch ran, the pass ends by sorting the browser's tree if sorting
 * is on — after any apply, so only what survived the merge is moved, and on the
 * no-change branch too, so a hand-reordered folder is re-sorted on the next tick.
 *
 * Every branch that changes something ends by recording the new version token,
 * the timestamp, and a fresh base snapshot; getting that base wrong is what
 * would make the next pass misread an old edit as a new one.
 *
 * Failures propagate: an adapter that throws aborts the pass with the stored
 * version and base untouched, so the next tick retries from the same state.
 *
 * The adapter is read once, at the top, and everything below is relative to that
 * one — including what gets recorded at the end. A pass that outlives a change of
 * target finishes honestly against the target it started with and says so, rather
 * than half-completing against one and being filed under the other; the next pass
 * is what notices, in {@link claimSyncState}.
 */
export const runSync = async (onSelfWrite?: (write: SelfWrite) => void): Promise<void> => {
    const now = new Date().toISOString()
    const adapter = (await Storage.instance()).getStorageAdapter()
    const targetId = adapter.targetId

    // base bookmarks from the last sync — if it was a sync with this target.
    const baseSnapshot = await claimSyncState(targetId)
    const base = new Bookmarks()
    if (baseSnapshot) base.fromXbsBookmarks(baseSnapshot)

    const baseMap = base.flatten()
    const localSync = await checkLocal(baseMap)
    const remoteSync = await checkRemote(adapter, baseMap)

    if (!hasModifications(localSync.diff) && !hasModifications(remoteSync.diff)) {
        // Both sides still match the base. Nothing to write, and crucially
        // nothing to record either — leaving the stored version and base alone
        // keeps the next pass comparing against the same ancestor. Falls through
        // to the sort below, which still runs.
    } else if (hasModifications(localSync.diff) && !hasModifications(remoteSync.diff)) {
        // Local-only: the browser is ahead, so push it and let the conditional
        // write reject if the target moved between the read above and here.
        const lastChange = await syncLastSyncValueSetting.getValue()
        const content = localSync.tree.getContent()
        const currVersion = await adapter.write(content, remoteSync.version ?? lastChange)

        await recordSyncState({ targetId, version: currVersion, content, at: now })
    } else if (!hasModifications(localSync.diff) && hasModifications(remoteSync.diff)) {
        // Remote-only: the browser still matches the base, so the target's tree
        // can be applied wholesale. This is the case applyRemote's preconditions
        // are written for.
        await applyRemote({
            diff: remoteSync.diff,
            remoteFlat: remoteSync.flat,
            localFlat: localSync.flat,
            baseFlat: baseMap,
            localRoot: localSync.tree.getBookmarks(),
            onSelfWrite: onSelfWrite,
        })

        // The remote tree is what the browser now holds, so it becomes the next
        // base — re-serialized rather than stored as parsed, so the shape comes
        // from `getContent` here as it does in every other branch instead of
        // from whatever the target happened to hold. The version is always set:
        // this branch is only reached on a changed read.
        await recordSyncState({
            targetId,
            version: remoteSync.version,
            content: remoteSync.tree.getContent(),
            at: now,
        })
    } else {
        // Both sides changed. Fold the remote diff into the local tree, then
        // push the result — so the write carries local edits the target hasn't
        // seen as well as the remote ones just applied.
        //
        // Note this resolves conflicts in the remote's favour without saying so:
        // applyRemote's preconditions don't hold here (see its doc comment), so
        // a node edited locally and removed remotely is removed, and a node
        // edited on both sides takes the remote title.
        await applyRemote({
            diff: remoteSync.diff,
            remoteFlat: remoteSync.flat,
            localFlat: localSync.flat,
            baseFlat: baseMap,
            localRoot: localSync.tree.getBookmarks(),
            onSelfWrite: onSelfWrite,
        })

        // applyRemote mutated the browser directly, so the tree read before it
        // is stale — only a re-read has the merged result and the created ids.
        const merged = await readLocal()

        // Based on the version just read, not the one last written: the target
        // moved, and passing the stale token would make the write fail.
        const content = merged.getContent()
        const currVersion = await adapter.write(content, remoteSync.version)

        await recordSyncState({ targetId, version: currVersion, content, at: now })
    }

    // Sort once, after every branch: any applyRemote has already run, so deleted
    // nodes are gone and created ones are in place. Runs on the no-change branch
    // too, so a sorted tree the user reordered by hand is re-sorted without
    // waiting for an edit. Order isn't part of the diff, so the base recorded
    // above stays valid.
    await sortIfEnabled(onSelfWrite)
}

/**
 * Sorts a failed pass's error into the kind the popup, badge and notification
 * are keyed on.
 *
 * Exported for tests.
 *
 * @param error - Whatever the pass threw.
 */
export const classifySyncError = (error: unknown): SyncErrorKind => {
    if (error instanceof RemoteFileMissingError) return SyncErrorKind.RemoteMissing
    if (error instanceof RemoteTargetMissingError) return SyncErrorKind.RemoteMissing
    if (error instanceof EmptyRemoteError) return SyncErrorKind.RemoteMissing
    if (error instanceof NotConfiguredError) return SyncErrorKind.NotConfigured
    if (error instanceof AppNotInstalledError) return SyncErrorKind.AuthRequired

    if (error instanceof GitHubApiError) {
        if (error.status === 401 || error.status === 403) return SyncErrorKind.AuthRequired
        if (error.status === 409 || error.status === 422) return SyncErrorKind.Conflict
        if (error.status >= 500) return SyncErrorKind.ServerError
        return SyncErrorKind.Unknown
    }

    if (error instanceof TypeError) return SyncErrorKind.Network

    return SyncErrorKind.Unknown
}

/**
 * Sets the extension icon's badge, on whichever action API this build's
 * manifest exposes.
 *
 * Chrome's MV3 manifest declares `action`; Firefox's MV2 manifest — this
 * project's Firefox build target, see `.output/firefox-mv2*` — declares
 * `browser_action` instead, so the runtime object is `browser.browserAction`.
 * Same methods either way, just under a different name, which is why
 * `browser.action.setBadgeText` throws "browser.action is undefined" on
 * Firefox.
 *
 * @param text - Badge text; `''` clears it.
 * @param color - Badge background color; ignored when `text` is `''`.
 */
const setBadge = async (text: string, color: string): Promise<void> => {
    const action = browser.action ?? browser.browserAction
    await action.setBadgeText({ text })
    if (text) await action.setBadgeBackgroundColor({ color })
}

/**
 * Badge shown on the extension icon for a sync failure.
 *
 * Blank for {@link SyncErrorKind.Conflict}: a stale-SHA write conflict just
 * means another browser synced first, which is expected under normal
 * multi-device use and resolves itself on the next tick — badging it would
 * train the user to ignore the badge.
 *
 * Blank for {@link SyncErrorKind.NotConfigured} too, for the same reason from
 * the other end: a profile that has not been pointed at a target yet has not
 * failed at anything, and every tick until setup would badge it.
 *
 * @param kind - Classification from {@link classifySyncError}.
 */
const badgeForErrorKind = (kind: SyncErrorKind): { text: string; color: string } => {
    switch (kind) {
        case SyncErrorKind.RemoteMissing:
        case SyncErrorKind.Unknown:
            return { text: '!', color: '#dc2626' }
        case SyncErrorKind.AuthRequired:
        case SyncErrorKind.Network:
        case SyncErrorKind.ServerError:
            return { text: '!', color: '#f59e0b' }
        case SyncErrorKind.Conflict:
        case SyncErrorKind.NotConfigured:
            return { text: '', color: '#00000000' }
    }
}

/**
 * Whether the extension's icon is pinned to the visible toolbar, as opposed to
 * sitting behind the puzzle-piece overflow menu where the badge set above is
 * easy to miss.
 *
 * Chrome-only: `getUserSettings` has no Firefox equivalent, so there's no
 * signal there — default to "assume pinned" and rely on the badge alone.
 */
const isPinned = async (): Promise<boolean> => {
    if (!import.meta.env.CHROME) return true

    const { isOnToolbar } = await browser.action.getUserSettings()
    return isOnToolbar
}

/**
 * Tells the user how a pass went: the stored error the popup renders, the badge
 * on the icon, and — when the icon is easy to miss — a notification.
 *
 * Handed to {@link SyncService}, which calls it once per pass. Reporting lives
 * here rather than in the service because all three channels are background
 * worker territory; the service needs the failure only to time its cooldown.
 *
 * @param error - What the pass threw, or null when it succeeded. Should not
 * throw — the service catches and logs a reporter that does, but a failure here
 * still costs the user the badge and the stored error the popup renders.
 */
const reportSyncOutcome = async (error: unknown): Promise<void> => {
    if (error === null) {
        await syncLastErrorSetting.setValue(null)
        await setBadge('', '')
        return
    }

    const kind = classifySyncError(error)
    console.error(`[xbooksync] sync failed: ${kind}`, error)

    await syncLastErrorSetting.setValue({
        kind,
        message: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
    })

    // Badged regardless of the notifications setting: that switch governs the
    // OS-level popup, which is the intrusive half. The badge is the quiet
    // indicator the popup's error banner pairs with, and a user who turned
    // notifications off still needs some sign that syncing is failing.
    const badge = badgeForErrorKind(kind)
    await setBadge(badge.text, badge.color)

    // The badge is easy to miss when the icon isn't pinned to the toolbar — fall
    // back to a notification for the kinds that were worth badging in the first
    // place. Conflicts stay silent either way; see badgeForErrorKind.
    if (!badge.text || !(await notificationsEnableSetting.getValue()) || (await isPinned())) return

    browser.notifications.create({
        type: 'basic',
        iconUrl: browser.runtime.getURL('/icons/128.png'),
        title: t('syncFailedTitle'),
        message: syncErrorMessage(kind),
    })
}

const syncService = new SyncService(runSync, reportSyncOutcome)
const alarm = new Alarm(() => syncService.request('alarm'))

export default defineBackground(() => {
    // On first install
    browser.runtime.onInstalled.addListener(handleSetup)

    // On browser start
    browser.runtime.onStartup.addListener(handleStartup)

    // On message from popup
    browser.runtime.onMessage.addListener(handleMessages)

    // On every scheduled tick
    browser.alarms.onAlarm.addListener(alarm.handleTickAlarm)

    // Cleanup any settings watcher
    browser.runtime.onSuspend.addListener(async () => {
        unregisterSettingsWatcher(TickAlarmName)
        const storage = await Storage.instance()
        storage.cleanup()
    })

    // Sync on any change to bookmarks
    // The node is passed on: a create is recognized as our own by what was
    // created, since its id did not exist when the pass recorded it.
    browser.bookmarks.onCreated.addListener((id, node) => syncService.onBookmarkEvent(BookmarkEvent.created, id, node))
    browser.bookmarks.onChanged.addListener(id => syncService.onBookmarkEvent(BookmarkEvent.changed, id))
    browser.bookmarks.onMoved.addListener(id => syncService.onBookmarkEvent(BookmarkEvent.moved, id))
    browser.bookmarks.onRemoved.addListener(id => syncService.onBookmarkEvent(BookmarkEvent.removed, id))

    // An HTML import fires onCreated per node. Chrome brackets the burst
    // with these two so observers can sit it out rather than pushing — and
    // recording as the base — a half-imported tree. These listeners are not
    // available in Firefox
    browser.bookmarks.onImportBegan?.addListener(() => syncService.onImportBegan())
    browser.bookmarks.onImportEnded?.addListener(() => syncService.onImportEnded())

    // Not just on install: a worker revived by any event re-runs this, which is
    // what repairs the alarm if it was ever lost (browser update, profile move).
    void alarm.ensureTickAlarm()

    // listen for changes to the sync rate
    void registerSettingsWatcher<number>(TickAlarmName, SettingsKeys.syncRate, (_newVal, _oldVal) => {
        alarm.resetTickAlarm()
    })
})

/**
 * Routes messages from the popup.
 *
 * {@link SyncNowMessage} is fired and forgotten — the reply says the sync was
 * *started*, not that it succeeded, since the request is deliberately not
 * awaited here. Reporting the real outcome would mean awaiting it and replying
 * from the promise, which is what the open channel below already allows for.
 *
 * @param message - The message name; anything unrecognized is answered with
 * {@link Status.Error}.
 * @param _ - Sender, unused: the popup is the only thing that messages the
 * worker, so there is nothing to distinguish.
 * @param sendResponse - Reply callback, invoked exactly once on every path.
 * @returns `true`, keeping the message channel open for an asynchronous
 * `sendResponse`. Not needed by the current synchronous path, but returning
 * false would close the channel and break the awaited variant above.
 */
const handleMessages = (
    message: string,
    _: Browser.runtime.MessageSender,
    sendResponse: (response?: MessageResponse) => void,
) => {
    // Default to Error so an unrecognized message reports failure rather than a
    // silent success.
    const response: MessageResponse = {
        status: Status.Error,
    }

    if (message === SyncNowMessage) {
        // call the bookmark sync function
        void syncService.request('manual')
        response.status = Status.Success
    }

    sendResponse(response)

    return true
}

/**
 * Restores the tick alarm at the start of each browser session.
 *
 * Alarms are session scoped — Firefox creates them for the current session
 * only, and Chrome clears them on restart unless `persistAcrossSessions` was
 * set — so last session's alarm is already gone by the time this runs.
 *
 * Registering the listener is key to running the extension:
 * profile startup fires `onStartup` but invokes no other worker events, so
 * without it nothing would start the worker to re-create the alarm and ticks
 * would stay dead until the popup happened to send a message.
 */
const handleStartup = async () => {
    await alarm.ensureTickAlarm()

    // Run the sync on startup instead of waiting until the next tick. Awaited:
    // the listener's promise settling is what tells MV3 the worker may be torn
    // down, and a floating pass here can be killed after `applyRemote` has
    // mutated bookmarks but before the base is recorded.
    await syncService.request('startup')
}

/**
 * Seeds default settings on install so the popup never renders against empty
 * storage.
 *
 * Fires on update as well as install, but {@link setDefaultSettings} seeds a
 * profile only once, so an existing profile's settings survive an update rather
 * than being overwritten with defaults.
 *
 * @param _ - Install reason and previous version, unused.
 */
const handleSetup = async (_: Browser.runtime.InstalledDetails) => {
    await setDefaultSettings()

    // Run the sync on startup instead of waiting until the next tick. Awaited
    // for the same reason as `handleStartup`.
    await syncService.request('install')
}
