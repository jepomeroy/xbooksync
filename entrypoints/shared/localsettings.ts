import type { Unwatch, WatchCallback } from 'wxt/utils/storage'
import { SortFolders, SortOrder, StorageBackend, type BookmarkEntry, type SyncErrorType } from './types'

/**
 * Typed accessors for every persisted setting.
 *
 * `storage` is auto-imported by WXT. Defining each key once here keeps the popup
 * and the background worker reading the same key under the same type — the
 * string literals are otherwise easy to drift apart. Each item carries a
 * fallback so a read before {@link setDefaultSettings} has run still yields a
 * usable value.
 */

/** Active settings watchers, keyed by the caller-chosen name passed to {@link registerSettingsWatcher}. */
const watchers = new Map<string, Unwatch>()

/**
 * Every storage key this extension owns, declared once.
 *
 * `satisfies` keeps each entry checked against WXT's `area:name` shape while
 * `as const` preserves the literals, so {@link SettingsKey} is the exact union
 * rather than `string`. Anything taking a key — watchers, batch writes — should
 * be typed against that union so a misspelled key is a compile error instead of
 * a listener that silently never fires.
 */
export const SettingsKeys = {
    storage: 'local:storage',
    sorted: 'local:sortBookmarks',
    sortOrder: 'local:sortOrder',
    sortFolders: 'local:sortFolders',
    syncEnabled: 'local:syncEnabled',
    notificationsEnabled: 'local:notificationsEnabled',
    syncRate: 'local:syncRate',
    syncLastError: 'local:syncLastError',
    lastSyncDate: 'local:lastSyncDateTime',
    lastSyncValue: 'local:lastSyncValue',
    baseBookmarks: 'local:baseBookmarks',
    syncStateTarget: 'local:syncStateTarget',
} as const satisfies Record<string, StorageItemKey>

/** Union of the keys in {@link SettingsKeys}. */
export type SettingsKey = (typeof SettingsKeys)[keyof typeof SettingsKeys]

/** Which sync target the bookmark tree is written to. */
export const storageSetting = storage.defineItem<StorageBackend>(SettingsKeys.storage, {
    fallback: StorageBackend.GitHubRepo,
})

/** Sort direction; ignored unless {@link sortedSetting} is on. */
export const sortOrderSetting = storage.defineItem<SortOrder>(SettingsKeys.sortOrder, {
    fallback: SortOrder.Ascending,
})

/** Folders ahead of bookmarks, or both interleaved; ignored unless {@link sortedSetting} is on. */
export const sortFoldersSetting = storage.defineItem<SortFolders>(SettingsKeys.sortFolders, {
    fallback: SortFolders.FoldersFirst,
})

/**
 * Whether the browser's bookmarks are re-sorted at the end of every sync pass —
 * see `sortIfEnabled` in `entrypoints/bookmarks/sort.ts`.
 */
export const sortedSetting = storage.defineItem<boolean>(SettingsKeys.sorted, {
    fallback: false,
})

/**
 * Master switch. Checked on each alarm tick and by the popup's sync button, so
 * turning it off stops both — but it does not cancel the alarm, which keeps
 * firing and returning early.
 */
export const syncEnableSetting = storage.defineItem<boolean>(SettingsKeys.syncEnabled, {
    fallback: true,
})

/**
 * Notifications switch. Checked on each tick if there is a {@link syncLastErrorSetting} value,
 * then notifications on Chrome can be disabled and not displayed. The extension badge is still
 * displayed.
 */
export const notificationsEnableSetting = storage.defineItem<boolean>(SettingsKeys.notificationsEnabled, {
    fallback: true,
})

/**
 * Seconds between automatic syncs.
 *
 * Converted to the alarm's `periodInMinutes` and floored at 30s, the shortest
 * period the browsers honor — see `getTickPeriodInMinutes` in
 * `entrypoints/bookmarks/alarm.ts`.
 */
export const syncRateSetting = storage.defineItem<number>(SettingsKeys.syncRate, {
    fallback: 900,
    // Carries the value over from the pre-rename `local:syncrate` key. WXT's
    // versioned `migrations` only run when this item's own key already holds a
    // value, so they can't move one between keys; `init` runs exactly when the
    // new key is empty. Idempotent, so it's safe for every context to run it.
    init: async () => {
        const legacy = await storage.getItem<number>('local:syncrate')
        await storage.removeItem('local:syncrate')
        return legacy ?? 900
    },
})

/** Last Sync error encountered */
export const syncLastErrorSetting = storage.defineItem<SyncErrorType | null>(SettingsKeys.syncLastError, {
    fallback: null,
})

/**
 * ISO timestamp of the last sync that changed something; a pass with nothing to do leaves it alone.
 * A null valule means no sync has occurred for the current adapter
 * */
export const syncLastSyncDateSetting = storage.defineItem<string | null>(SettingsKeys.lastSyncDate, {
    // default to null
    fallback: null,
})

/**
 * Version token the sync target was last seen at — a GitHub blob SHA today,
 * an ETag or hash for other targets.
 *
 * Opaque here: only the adapter that issued it interprets it. Empty means the
 * target has never been read, which every adapter treats as "fetch everything".
 */
export const syncLastSyncValueSetting = storage.defineItem<string>(SettingsKeys.lastSyncValue, {
    fallback: '',
})

/**
 * Tree as of the last successful sync — the common ancestor both sides are
 * diffed against.
 *
 * Null before the first sync, which makes both diffs pure additions and so
 * merges the two trees rather than deleting either.
 */
export const syncBaseBookmarks = storage.defineItem<BookmarkEntry | null>(SettingsKeys.baseBookmarks, {
    fallback: null,
})

/**
 * Which target {@link syncBaseBookmarks} and {@link syncLastSyncValueSetting}
 * were recorded against — a `StorageAdapter.targetId`.
 *
 * The other two describe one specific target and mean nothing anywhere else, but
 * nothing about their *contents* says which one. This is that missing half, and
 * it is what makes stale state detectable instead of merely improbable: clearing
 * the pair before repointing the extension narrows the window in which a sync
 * pass can re-record them against the target it is already talking to, but no
 * ordering closes it, because the pass in question started before the user
 * touched anything. Written together with the pair it labels; a pass that finds
 * a label other than its own discards all three rather than diffing against
 * them.
 *
 * Empty means "belongs to nobody", which every target reads as state it cannot
 * use. That is the fallback, so a profile that synced before this key existed
 * re-merges once rather than trusting a base of unknown provenance.
 */
export const syncStateTargetSetting = storage.defineItem<string>(SettingsKeys.syncStateTarget, {
    fallback: '',
})

/**
 * GitHub storage settings.
 *
 * Kept separate from {@link SettingsKeys} because they are target-specific
 * rather than app-wide, and shared by both the GH Repo and GH Gist storage
 * types — the token buys access to both.
 */

export const GitHubSettingsKeys = {
    ghAuthToken: 'local:ghAuthToken',
    ghAuthTokenExpiresAt: 'local:ghAuthTokenExpiresAt',
    ghRefreshToken: 'local:ghRefreshToken',
    ghRefreshTokenExpiresAt: 'local:ghRefreshTokenExpiresAt',
    ghGist: 'local:ghGist',
    ghRepo: 'local:ghRepo',
} as const satisfies Record<string, StorageItemKey>

/** Union of the keys in {@link GitHubSettingsKeys}. */
export type GitHubSettingsKey = (typeof GitHubSettingsKeys)[keyof typeof GitHubSettingsKeys]

/**
 * GitHub App user-to-server token, from the device flow in `gh-app-auth.ts`.
 *
 * Empty means signed out, which is what the options page keys its Login /
 * Remove Token button off. A non-empty token still reaches no repos until the
 * app is installed on an account — see `fetchGitHubRepos`.
 */
export const ghAuthToken = storage.defineItem<string>(GitHubSettingsKeys.ghAuthToken, {
    fallback: '',
})

/**
 * When {@link ghAuthToken} stops working, as epoch milliseconds.
 *
 * A number rather than a `Date` because extension storage round-trips through
 * JSON, which would hand a `Date` back as a string. Null means the token does
 * not expire — the app has token expiration turned off — or that it predates
 * this key, in which case the first 401 is what triggers a refresh.
 */
export const ghAuthTokenExpiresAt = storage.defineItem<number | null>(GitHubSettingsKeys.ghAuthTokenExpiresAt, {
    fallback: null,
})

/**
 * Refresh token issued alongside {@link ghAuthToken}, used to replace it once
 * it expires (8 hours for a GitHub App user token).
 *
 * Single use: each refresh returns a new one and invalidates both the old
 * refresh token and the old access token. Empty when the app issues
 * non-expiring tokens, since GitHub then sends no refresh token at all.
 */
export const ghRefreshToken = storage.defineItem<string>(GitHubSettingsKeys.ghRefreshToken, {
    fallback: '',
})

/** When {@link ghRefreshToken} stops working, as epoch milliseconds (6 months after issue); null if unknown. */
export const ghRefreshTokenExpiresAt = storage.defineItem<number | null>(GitHubSettingsKeys.ghRefreshTokenExpiresAt, {
    fallback: null,
})

/** GitHub Gist ID used as the sync target, when the Gist storage type is selected. */
export const ghGist = storage.defineItem<string>(GitHubSettingsKeys.ghGist, {
    fallback: '',
})

/** Repo to sync to, as `owner/name`. Empty until the user picks one from the options page. */
export const ghRepo = storage.defineItem<string>(GitHubSettingsKeys.ghRepo, {
    fallback: '',
})

/**
 * Forgets what was synced, without touching what it was synced to.
 *
 * {@link syncBaseBookmarks} and {@link syncLastSyncValueSetting} describe one
 * specific target: the base is the tree that target held at the last successful
 * pass, and the version is the revision it was at. Neither means anything
 * against a different target, and carrying them across is actively harmful —
 * the sync loop would read "in the base but not on the target" as a deletion
 * and remove those bookmarks from the browser.
 *
 * Clearing all three puts the next pass back in its first-run state, where both
 * diffs are pure additions and the two trees merge rather than either deleting
 * the other.
 *
 * {@link syncStateTargetSetting} goes with them because it describes them: state
 * that no longer exists belongs to nobody, and leaving a stale label behind would
 * let a pass against that target adopt a base written by a later pass against
 * another one.
 */
export const resetSyncState = async () => {
    await syncLastSyncValueSetting.setValue('')
    await syncBaseBookmarks.setValue(null)
    await syncStateTargetSetting.setValue('')
}

/**
 * Points syncing at a different Gist.
 *
 * The order matters: {@link ghGist} is watched, and writing it is what makes
 * `Storage` rebuild its adapter around the new gist. Clearing the old gist's
 * sync state first means the rebuilt adapter is not handed an ancestor belonging
 * to somewhere else — reversing these two steps hands it one directly.
 *
 * It is not sufficient on its own, though, and was never meant to be read that
 * way. A sync pass already in flight holds the old adapter and the old base in
 * memory, and finishes by re-recording both after this function returns; the
 * adapter rebuild is queued and asynchronous, so a pass starting *after* this
 * one returns can still be handed the outgoing adapter. Neither is closed by
 * ordering two writes. What covers them is {@link syncStateTargetSetting}: such
 * a pass labels what it records with the target it actually used, and the next
 * pass discards state labelled for anywhere else.
 *
 * @param gist - Target gist's ID, or `''` to select none.
 */
export const selectSyncGist = async (gist: string) => {
    await resetSyncState()
    await ghGist.setValue(gist)
}

/**
 * Points syncing at a different repository.
 *
 * The order matters: {@link ghRepo} is watched, and writing it is what makes
 * `Storage` rebuild its adapter around the new repo. Clearing the old repo's
 * sync state first means the rebuilt adapter is not handed an ancestor belonging
 * to somewhere else — reversing these two steps hands it one directly.
 *
 * It is not sufficient on its own, though, and was never meant to be read that
 * way. A sync pass already in flight holds the old adapter and the old base in
 * memory, and finishes by re-recording both after this function returns; the
 * adapter rebuild is queued and asynchronous, so a pass starting *after* this
 * one returns can still be handed the outgoing adapter. Neither is closed by
 * ordering two writes. What covers them is {@link syncStateTargetSetting}: such
 * a pass labels what it records with the target it actually used, and the next
 * pass discards state labelled for anywhere else.
 *
 * @param repo - Target repository as `owner/name`, or `''` to select none.
 */
export const selectSyncRepo = async (repo: string) => {
    await resetSyncState()
    await ghRepo.setValue(repo)
}

/**
 * Clears the local GitHub connection: tokens, repo, gist, and the sync state
 * that described them.
 *
 * Local only — the grant on GitHub's side and the app installation both remain,
 * so logging back in needs no re-authorization.
 *
 * The sync state goes first, for the same ordering reason as
 * {@link selectSyncRepo} — and with the same caveat: it narrows the window
 * rather than closing it, and {@link syncStateTargetSetting} is what actually
 * closes it. Note this also drops the base when the user reconnects to the
 * *same* repo or gist, where it was still accurate — the cost is that a bookmark
 * deleted locally while disconnected returns from the target instead of
 * propagating as a deletion. That is the safe direction to be wrong in.
 */
export const disconnectGitHub = async () => {
    await resetSyncState()
    await ghAuthToken.removeValue()
    await ghAuthTokenExpiresAt.removeValue()
    await ghRefreshToken.removeValue()
    await ghRefreshTokenExpiresAt.removeValue()
    await ghRepo.removeValue()
    await ghGist.removeValue()
}

/**
 * Install-time value for each setting.
 *
 * Typed as a total `Record` over {@link SettingsKey}, so adding a key to
 * {@link SettingsKeys} without seeding it here fails to compile.
 */
const defaultSettings: Record<SettingsKey, unknown> = {
    [SettingsKeys.storage]: StorageBackend.None,
    [SettingsKeys.sorted]: false,
    [SettingsKeys.sortOrder]: SortOrder.Ascending,
    [SettingsKeys.sortFolders]: SortFolders.FoldersFirst,
    [SettingsKeys.syncEnabled]: true,
    [SettingsKeys.notificationsEnabled]: import.meta.env.BROWSER === 'chrome' ? true : false, // chrome-only
    [SettingsKeys.syncRate]: 900,
    [SettingsKeys.syncLastError]: null,
    [SettingsKeys.lastSyncDate]: null,
    [SettingsKeys.lastSyncValue]: '',
    [SettingsKeys.baseBookmarks]: null,
    [SettingsKeys.syncStateTarget]: '',
}

/**
 * Development-only seed values for the GitHub settings, so a freshly installed
 * unpacked build syncs without going through the device flow first.
 *
 * {@link setDefaultSettings} writes these only under `import.meta.env.DEV`, so a
 * release build never seeds them and a fresh install cannot start out pointed at
 * whatever is baked in here. That gate — not remembering to blank the values
 * before a release — is what keeps them out of a shipped build.
 *
 * They still reach a real profile in dev, and a token left below is still baked
 * into every `.output` bundle, so treat this as a file that holds a live
 * credential even though it must never carry one into a commit.
 */
const debugGitHubSettings: Record<GitHubSettingsKey, unknown> = {
    // DO NOT COMMIT this with the ghAuthToken set!!!
    // Change it to a blank and paste it in from a locally stored location
    [GitHubSettingsKeys.ghAuthToken]: '',
    [GitHubSettingsKeys.ghAuthTokenExpiresAt]: null,
    [GitHubSettingsKeys.ghRefreshToken]: '',
    [GitHubSettingsKeys.ghRefreshTokenExpiresAt]: null,
    [GitHubSettingsKeys.ghGist]: '',
    [GitHubSettingsKeys.ghRepo]: 'jepomeroy/bookmarks-testing',
}

/**
 * Marks that {@link setDefaultSettings} has already seeded this profile, so
 * defaults are applied once rather than overwritten on each update.
 *
 * Deliberately outside {@link SettingsKeys}: it is bookkeeping rather than a
 * user setting, and listing it there would oblige {@link defaultSettings} to
 * seed it — which would mean writing the flag as part of the batch it guards.
 */
const initialized: StorageItemKey = 'local:initialized'

/**
 * Seeds every setting with its default. Called from the background worker's
 * `onInstalled` handler.
 *
 * Seeds once per profile, not once per install: `onInstalled` also fires on
 * extension update, so the {@link initialized} flag is what keeps an update from
 * resetting settings the user has since configured. Clearing that flag — or
 * clearing extension storage — makes the next call seed again.
 *
 * Written as one `setItems` batch rather than per-item `setValue` calls so a
 * half-initialized settings state can't be observed. The GitHub block is a
 * second batch and the flag a third write, so the three are not atomic with
 * respect to each other: a failure partway through leaves the flag unset, and
 * the next call re-seeds from the top.
 */
export const setDefaultSettings = async () => {
    // get init state
    const init = await storage.getItem<boolean>(initialized)

    // Default the backend to GH and the sync rate to 30s for DEV
    if (import.meta.env.DEV) {
        storageSetting.setValue(StorageBackend.GitHubRepo)
        syncRateSetting.setValue(30)
    }

    // Check if default should be applied, do so only if they've never been set
    // Otherwise, this would overwrite existing setting
    if (init == null || init == false) {
        await storage.setItems(
            Object.entries(defaultSettings).map(([key, value]) => ({ key: key as SettingsKey, value })),
        )

        // If this is dev, set configured debugging values
        if (import.meta.env.DEV) {
            await storage.setItems(
                Object.entries(debugGitHubSettings).map(([key, value]) => ({ key: key as GitHubSettingsKey, value })),
            )
        }

        await storage.setItem<boolean>(initialized, true)
    }
}

/**
 * Subscribes to changes on a stored setting, keyed by a caller-chosen name so it
 * can later be unregistered.
 *
 * One watcher per name, enforced by dropping any existing one first: the map
 * holds the only handle that can stop a subscription, so overwriting an entry
 * rather than unregistering it would leave that watcher firing forever with no
 * way to reach it. Replacing in place also makes re-registration safe for
 * callers that rebuild around a changed setting — the `Storage` singleton
 * re-registers under the same names on every adapter rebuild, and relies on the
 * swap here being a swap rather than a second live subscription.
 *
 * The unregister and the register are one synchronous pair, so no storage event
 * can be delivered between them and a re-registration drops nothing.
 *
 * @typeParam T - Type stored under `setting`; the callback receives `T | null`,
 * null being what a cleared key reports.
 * @param name - Unique name for this subscription, passed back to
 * {@link unregisterSettingsWatcher}.
 * @param setting - Key to watch, from {@link SettingsKeys} or
 * {@link GitHubSettingsKeys}.
 * @param callback - Invoked with the new and old values on every change.
 */
export const registerSettingsWatcher = <T>(
    name: string,
    setting: StorageItemKey,
    callback: WatchCallback<T | null>,
) => {
    unregisterSettingsWatcher(name)

    const unwatch = storage.watch<T>(setting, callback)
    watchers.set(name, unwatch)
}

/**
 * Removes a settings watcher previously registered under `name` via
 * {@link registerSettingsWatcher}.
 *
 * @param name - Name the watcher was registered under. An unknown name is a
 * no-op, so this is safe to call unconditionally from cleanup paths.
 */
export const unregisterSettingsWatcher = (name: string) => {
    const unwatch = watchers.get(name)

    if (unwatch) {
        unwatch()
        watchers.delete(name)
    }
}
