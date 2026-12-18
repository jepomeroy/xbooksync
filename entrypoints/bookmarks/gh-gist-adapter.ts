/**
 * {@link StorageAdapter} implementations, one per {@link StorageBackend}.
 *
 * Each adapter owns the details of talking to its target — GitHub repo or Gist,
 * GitLab repo, S3 — and hides them behind the shared interface in
 * `entrypoints/shared/types.ts`, so the sync loop never branches on target type.
 *
 * This is the GitHub Gist implementation. The bookmark tree lives in one file
 * of the gist, and the opaque version token in that interface is the gist's
 * revision: the `version` of the newest entry in its history, which every
 * edit to the gist moves.
 */

import { GitHubSettingsKeys, registerSettingsWatcher, unregisterSettingsWatcher } from '../shared/localsettings'
import type { ReadData, StorageAdapter, SyncCallback } from '../shared/types'
import {
    API_ROOT,
    fetchWithToken,
    GitHubApiError,
    RemoteFileMissingError,
    RemoteTargetMissingError,
    type TokenProvider,
} from './gh-utils'

/**
 * Largest file GitHub serves through a gist's `raw_url`, per its
 * documentation; past this a gist has to be cloned with git.
 *
 * Nothing this extension writes should approach it, but a file that large is
 * refused with a legible message rather than left to fail in a way that reads
 * as something else.
 */
const RAW_URL_MAX_BYTES = 10 * 1024 * 1024

/** One file of a gist, as `GET /gists/{id}` describes it; only the fields acted on are declared. */
interface GistFile {
    /** The file's text, cut short when {@link truncated} is set. */
    content?: string
    /**
     * True once the file passes the size the API will inline (1 MB), in which
     * case {@link content} is only a prefix and the full text has to come from
     * {@link raw_url}.
     */
    truncated?: boolean
    /** Where the full file can be fetched; pinned to this revision. */
    raw_url?: string
    /** File size in bytes. */
    size?: number
}

/** Body of `GET`/`PATCH /gists/{id}`; only the fields this adapter acts on are declared. */
interface GistResponse {
    /** Files keyed by name. A file that doesn't exist is simply absent. */
    files: Record<string, GistFile | null>
    /** Revisions, newest first. */
    history?: { version: string }[]
}

/** {@link StorageAdapter} that reads and writes the bookmark file in a GitHub Gist. */
export class GitHubGistAdapter implements StorageAdapter {
    readonly providerId: string = 'github-gist'
    /** Name, within the gist, of the file the bookmark tree is stored in. */
    private bookmarkFilename: string = 'bookmarks.json'

    /**
     * The gist this adapter reads and writes, qualified by provider so it can
     * never collide with another backend's naming.
     *
     * Empty while no gist is selected, which is the {@link StorageAdapter.targetId}
     * contract's "pointed at nothing". Every request this adapter would issue
     * without a gist is malformed anyway, so it has nothing to claim.
     */
    get targetId(): string {
        return this.gistId ? `${this.providerId}:${this.gistId}` : ''
    }

    /**
     * @param getToken - Source of the GitHub App user-to-server token, asked
     * per request so a token refreshed mid-pass is picked up — see
     * `getGitHubToken`.
     * @param gistId - ID of the target gist, from {@link ghGist}.
     *
     * The gist is captured at construction, so the `Storage` singleton rebuilds
     * this adapter rather than mutating it when that setting changes.
     */
    constructor(
        private getToken: TokenProvider,
        private gistId: string,
    ) {}

    /** API URL of the target gist. */
    private get gistUrl(): string {
        return `${API_ROOT}/gists/${this.gistId}`
    }

    /**
     * Builds fetch options carrying the API-version headers. The auth header is
     * added by `fetchWithToken`.
     */
    private getRequestInit = (): RequestInit => ({
        headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            // Belt and braces with no-store below: an empty If-None-Match stops
            // a conditional request even if something else primed the cache.
            'If-None-Match': '',
        },
        // Chrome caches GitHub's ETag and revalidates on the next call, which
        // can surface as a 304 with an empty body instead of the cached 200.
        // no-store keeps the response out of the cache so there's nothing to
        // revalidate against.
        cache: 'no-store',
    })

    /**
     * Fetches the gist, files and history included.
     *
     * @throws {RemoteTargetMissingError} On a 404: the gist was deleted, or
     * this account can't see it. That is not a first run — the gist itself is
     * what the user picked.
     * @throws {GitHubApiError} On any other error response.
     */
    private fetchGist = async (): Promise<GistResponse> => {
        const response: Response = await fetchWithToken(this.gistUrl, this.getRequestInit(), this.getToken)

        if (response.status === 404) {
            throw new RemoteTargetMissingError(`gist ${this.gistId}`)
        }

        if (!response.ok) {
            throw new GitHubApiError(response.status, response.statusText, response.url)
        }

        return (await response.json()) as GistResponse
    }

    /**
     * The gist's current revision.
     *
     * @throws If the response carries no history, since without a revision
     * there is nothing to detect a concurrent write against.
     */
    private revisionOf = (gist: GistResponse): string => {
        const version = gist.history?.[0]?.version
        if (!version) throw new Error('[xbooksync] GitHub returned a gist without a revision history')
        return version
    }

    /**
     * Reads the bookmark file's content and the gist's current revision.
     *
     * The Gist API offers no conditional read keyed on a revision, so this
     * always fetches the gist and compares revisions itself.
     *
     * @param knownVersion - Revision from the last read or write, or `''` if
     * the gist has never been read.
     * @returns The file's content and the gist's revision. A gist with no
     * bookmark file yet — such as one fresh from the options page, which holds
     * only a README — reports changed with empty content and no version, the
     * same first-run answer the repo adapter gives.
     * @throws {RemoteFileMissingError} When the file is absent but
     * `knownVersion` is set — a deletion rather than a first run.
     * @throws {RemoteTargetMissingError} When the gist itself is gone.
     * @throws {GitHubApiError} On any other error response.
     */
    async read(knownVersion: string): Promise<ReadData> {
        const gist = await this.fetchGist()
        const revision = this.revisionOf(gist)

        // Nothing in the gist has moved since we last saw it.
        if (knownVersion !== '' && knownVersion === revision) {
            return { changed: false, content: '', blobVersion: knownVersion }
        }

        const file = gist.files[this.bookmarkFilename]

        if (!file) {
            // No file and no version ever recorded: first use of this gist, so
            // an empty remote is the honest answer. No version either, so the
            // first write goes down the create path and checks the file is
            // still absent.
            if (knownVersion === '') {
                return { changed: true, content: '', blobVersion: '' }
            }

            // A known version means the file was there at the last sync and has
            // since been deleted. That reads downstream as an empty remote tree —
            // indistinguishable from the user clearing every bookmark — so
            // refuse the pass rather than act on the guess.
            throw new RemoteFileMissingError(`gist ${this.gistId}`, this.bookmarkFilename)
        }

        return { changed: true, content: await this.contentOf(file), blobVersion: revision }
    }

    /**
     * A gist file's full text, going to its raw URL when the API cut it short.
     *
     * Past 1 MB the API sets `truncated` and inlines only a prefix. A prefix is
     * worse than nothing here — it fails to parse at best — so `truncated` is
     * what decides where the text comes from.
     *
     * The raw URL is on another host, so it is fetched without the token: the
     * URL itself is what grants access to a secret gist's file.
     *
     * @param file - The file as `GET /gists/{id}` describes it.
     * @throws If the file is too large even for the raw URL, or the raw fetch
     * fails.
     */
    private contentOf = async (file: GistFile): Promise<string> => {
        if (!file.truncated) return file.content ?? ''

        if (file.size !== undefined && file.size > RAW_URL_MAX_BYTES) {
            throw new Error(
                `[xbooksync] ${this.bookmarkFilename} is ${file.size} bytes, past the ${RAW_URL_MAX_BYTES}-byte limit the GitHub API can return for a gist.`,
            )
        }

        if (!file.raw_url) throw new Error('[xbooksync] GitHub truncated a gist file without giving its raw URL')

        const response = await fetch(file.raw_url, { cache: 'no-store' })

        if (!response.ok) {
            throw new GitHubApiError(response.status, response.statusText, response.url)
        }

        return await response.text()
    }

    /**
     * Writes content to the bookmark file and returns the gist's new revision.
     *
     * The Gist API has no conditional update, so the check is done here: the
     * gist is read first, and the write goes ahead only if it is still at
     * `previousBlobVersion` — or, when creating, if the file is still absent.
     * Otherwise this throws a 409, which the sync loop already treats as a
     * conflict and retries from a fresh read.
     *
     * That narrows a concurrent write to the moment between the check and the
     * update rather than closing it, which the repo adapter's server-side check
     * does. Losing that race means one browser's write replaces the other's, and
     * the other browser picks the result up on its next pass.
     *
     * @param content - Serialized bookmark tree to store.
     * @param previousBlobVersion - Revision this write is based on; omit or
     * pass `''` to create the file.
     * @returns The gist's revision after the write, to be carried into the next
     * read or write.
     * @throws {GitHubApiError} With status 409 when the gist moved since
     * `previousBlobVersion`, and on any error response.
     * @throws {RemoteTargetMissingError} When the gist itself is gone.
     */
    async write(content: string, previousBlobVersion?: string): Promise<string> {
        const current = await this.fetchGist()

        const stale = previousBlobVersion
            ? this.revisionOf(current) !== previousBlobVersion
            : Boolean(current.files[this.bookmarkFilename])

        if (stale) {
            throw new GitHubApiError(409, 'Conflict', this.gistUrl)
        }

        const reqInit = this.getRequestInit()
        reqInit.method = 'PATCH'
        reqInit.body = JSON.stringify({ files: { [this.bookmarkFilename]: { content } } })

        const response: Response = await fetchWithToken(this.gistUrl, reqInit, this.getToken)

        if (!response.ok) {
            throw new GitHubApiError(response.status, response.statusText, response.url)
        }

        return this.revisionOf((await response.json()) as GistResponse)
    }

    /**
     * Invokes `callback` whenever the auth token or target gist setting changes.
     *
     * Names both watchers after {@link providerId}, so a second adapter of this
     * type would clobber the first's subscriptions — safe only because the
     * `Storage` singleton keeps exactly one adapter alive at a time.
     *
     * @param callback - Notified on either change; in practice `Storage`'s
     * rebuild, since this adapter captures the gist at construction.
     */
    registerWatchers(callback: SyncCallback): void {
        registerSettingsWatcher(`${this.providerId}-token`, GitHubSettingsKeys.ghAuthToken, callback)
        registerSettingsWatcher(`${this.providerId}-gist`, GitHubSettingsKeys.ghGist, callback)
    }

    /** Removes the watchers registered by {@link registerWatchers}. */
    unregisterWatchers(): void {
        unregisterSettingsWatcher(`${this.providerId}-token`)
        unregisterSettingsWatcher(`${this.providerId}-gist`)
    }
}
