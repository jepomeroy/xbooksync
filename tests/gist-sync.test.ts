/**
 * Whole sync passes through the real `GitHubGistAdapter`, against an in-memory
 * gist standing in for GitHub.
 *
 * The adapter and the sync loop each have suites of their own; this one checks
 * they agree with each other. The gist revision is the version token both
 * sides pass around, the empty first-run read is what the loop bootstraps
 * from, and the adapter's own 409 is what the loop treats as a conflict.
 *
 * "Another browser" is played by writing to the fake gist directly, since one
 * test process has one fake `browser`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runSync } from '@/entrypoints/background'
import { GitHubGistAdapter } from '@/entrypoints/bookmarks/gh-gist-adapter'
import { GitHubApiError, RemoteTargetMissingError } from '@/entrypoints/bookmarks/gh-utils'
import { Storage } from '@/entrypoints/bookmarks/storage'
import { syncBaseBookmarks, syncLastSyncValueSetting, syncStateTargetSetting } from '@/entrypoints/shared/localsettings'
import { BookmarkType, type BookmarkEntry } from '@/entrypoints/shared/types'
import { FakeBookmarks, installFakeBookmarks } from './fake-bookmarks'
import { bar, bm, other, tree } from './helpers'

const CHROME_BAR = 'Bookmarks bar'
const GIST = 'gist-1'
const GIST_URL = `https://api.github.com/gists/${GIST}`
const FILE = 'bookmarks.json'

/**
 * One gist, as `GET` and `PATCH /gists/{id}` see it. Every change to its files
 * issues a new revision, as GitHub's does.
 */
class FakeGist {
    files: Record<string, string> = { 'README.md': '# XBookSync bookmarks' }
    revision = 1
    deleted = false
    patches = 0
    /** Runs before each request is answered, so a test can move the gist mid-pass. */
    beforeRequest?: (method: string) => void

    get version() {
        return `rev-${this.revision}`
    }

    /** Another browser's write. */
    put(content: string) {
        this.files[FILE] = content
        this.revision++
    }

    held(): BookmarkEntry | null {
        const content = this.files[FILE]
        return content ? (JSON.parse(content) as BookmarkEntry) : null
    }

    private body() {
        return {
            files: Object.fromEntries(
                Object.entries(this.files).map(([name, content]) => [name, { content, truncated: false }]),
            ),
            history: [{ version: this.version }],
        }
    }

    fetch = async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET'
        this.beforeRequest?.(method)

        if (url !== GIST_URL || this.deleted) return reply(404)

        if (method === 'PATCH') {
            const { files } = JSON.parse(init.body as string) as { files: Record<string, { content: string }> }
            for (const [name, { content }] of Object.entries(files)) this.files[name] = content
            this.revision++
            this.patches++
        }

        return reply(200, this.body())
    }
}

const reply = (status: number, body?: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 404 ? 'Not Found' : 'OK',
    url: GIST_URL,
    json: async () => body,
    headers: new Headers(),
})

let fake: FakeBookmarks
let gist: FakeGist
let adapter: GitHubGistAdapter

beforeEach(() => {
    fake = installFakeBookmarks()
    gist = new FakeGist()
    vi.stubGlobal('fetch', vi.fn(gist.fetch))

    adapter = new GitHubGistAdapter(async () => 'token', GIST)
    vi.spyOn(Storage, 'instance').mockResolvedValue({
        getStorageAdapter: () => adapter,
    } as unknown as Storage)

    return () => vi.unstubAllGlobals()
})

const seedLocal = (...bookmarks: { title: string; url: string }[]) => fake.seed(fake.idAt(CHROME_BAR), bookmarks)

const toolbar = () => fake.shapeOf(CHROME_BAR).map(({ title, url }) => ({ title, url }))

/** Serialized tree holding `bookmarks` on the toolbar, as another browser would push it. */
const holding = (...bookmarks: { title: string; url: string }[]) =>
    JSON.stringify(tree(bar(...bookmarks.map(({ title, url }) => bm(title, url))), other()))

/** Toolbar titles in what the gist holds. */
const gistToolbar = () =>
    gist
        .held()
        ?.children?.find(anchor => anchor.type === BookmarkType.bookmarkbar)
        ?.children?.map(node => node.title)

const mine = { title: 'Mine', url: 'https://mine.dev' }
const theirs = { title: 'Theirs', url: 'https://theirs.dev' }
const later = { title: 'Later', url: 'https://later.dev' }

describe('a gist fresh from the options page', () => {
    it('is seeded from the browser on the first pass', async () => {
        seedLocal(mine)

        await runSync()

        expect(gistToolbar()).toEqual(['Mine'])
        expect(gist.files['README.md']).toBeDefined()
        expect(await syncLastSyncValueSetting.getValue()).toBe(gist.version)
        expect(await syncStateTargetSetting.getValue()).toBe(`github-gist:${GIST}`)
        expect(await syncBaseBookmarks.getValue()).not.toBeNull()
    })

    it('writes nothing on a second pass when nothing changed', async () => {
        seedLocal(mine)
        await runSync()
        const patches = gist.patches

        await runSync()

        expect(gist.patches).toBe(patches)
    })
})

describe('two browsers sharing a gist', () => {
    it('applies what the other browser pushed', async () => {
        seedLocal(mine)
        await runSync()

        gist.put(holding(mine, theirs))
        await runSync()

        expect(toolbar()).toEqual([mine, theirs])
        expect(await syncLastSyncValueSetting.getValue()).toBe(gist.version)
    })

    it('merges when both sides changed since the last pass', async () => {
        seedLocal(mine)
        await runSync()

        gist.put(holding(mine, theirs))
        seedLocal(later)
        await runSync()

        expect(
            toolbar()
                .map(b => b.title)
                .sort(),
        ).toEqual(['Later', 'Mine', 'Theirs'])
        expect(gistToolbar()?.sort()).toEqual(['Later', 'Mine', 'Theirs'])
    })

    it('merges rather than overwriting when the second browser joins', async () => {
        // The other browser got there first, so this one's first read finds
        // a populated gist and no base of its own.
        gist.put(holding(theirs))
        seedLocal(mine)

        await runSync()

        expect(
            toolbar()
                .map(b => b.title)
                .sort(),
        ).toEqual(['Mine', 'Theirs'])
        expect(gistToolbar()?.sort()).toEqual(['Mine', 'Theirs'])
    })
})

describe('a write racing another browser', () => {
    it('aborts the pass with a conflict, leaving the recorded state untouched', async () => {
        seedLocal(mine)
        await runSync()
        const recorded = await syncLastSyncValueSetting.getValue()

        // The other browser pushes between this pass's read and its write: the
        // first GET is the read, the second is the write's revision check.
        seedLocal(later)
        let gets = 0
        gist.beforeRequest = method => {
            if (method === 'GET' && ++gets === 2) gist.put(holding(mine, theirs))
        }

        const error = await runSync().catch((e: unknown) => e)

        expect(error).toBeInstanceOf(GitHubApiError)
        expect((error as GitHubApiError).status).toBe(409)
        expect(gistToolbar()).toEqual(['Mine', 'Theirs'])
        expect(await syncLastSyncValueSetting.getValue()).toBe(recorded)
    })

    it('recovers on the next pass, keeping both sides', async () => {
        seedLocal(mine)
        await runSync()

        seedLocal(later)
        let gets = 0
        gist.beforeRequest = method => {
            if (method === 'GET' && ++gets === 2) gist.put(holding(mine, theirs))
        }
        await runSync().catch(() => undefined)
        gist.beforeRequest = undefined

        await runSync()

        expect(
            toolbar()
                .map(b => b.title)
                .sort(),
        ).toEqual(['Later', 'Mine', 'Theirs'])
        expect(gistToolbar()?.sort()).toEqual(['Later', 'Mine', 'Theirs'])
    })
})

describe('a gist that went away', () => {
    it('stops the pass without touching the browser', async () => {
        seedLocal(mine)
        await runSync()

        gist.deleted = true

        await expect(runSync()).rejects.toBeInstanceOf(RemoteTargetMissingError)
        expect(toolbar()).toEqual([mine])
    })

    it('refuses to treat a deleted bookmark file as every bookmark deleted', async () => {
        seedLocal(mine)
        await runSync()

        delete gist.files[FILE]
        gist.revision++

        await expect(runSync()).rejects.toThrow(/missing/)
        expect(toolbar()).toEqual([mine])
    })
})
