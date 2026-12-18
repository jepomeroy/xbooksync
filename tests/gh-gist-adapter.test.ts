/**
 * `GitHubGistAdapter` against a stubbed `fetch`.
 *
 * The Gist API has no conditional read or write, so the adapter compares
 * revisions itself — on read to report "unchanged", and on write to refuse a
 * write based on a revision the gist has moved past.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubGistAdapter } from '@/entrypoints/bookmarks/gh-gist-adapter'
import { GitHubApiError, RemoteFileMissingError, RemoteTargetMissingError } from '@/entrypoints/bookmarks/gh-utils'

const GIST = 'abc123'
const GIST_URL = `https://api.github.com/gists/${GIST}`
const RAW_URL = 'https://gist.githubusercontent.com/someone/abc123/raw/rev/bookmarks.json'

let fetchMock: ReturnType<typeof vi.fn>

/** A `fetch` reply carrying a body, since happy-dom's Response is not used here. */
const reply = (status: number, body?: unknown, statusText = '') => ({
    ok: status >= 200 && status < 300,
    status,
    statusText,
    url: GIST_URL,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers(),
})

/** A gist body at `revision`, holding `files`. */
const gist = (revision: string, files: Record<string, unknown> = {}) => ({
    files,
    history: [{ version: revision }, { version: 'older' }],
})

/** A gist holding the bookmark file with `content`, inlined in full. */
const withBookmarks = (revision: string, content: string) =>
    gist(revision, { 'README.md': { content: '# hi' }, 'bookmarks.json': { content, truncated: false } })

/** The `n`th request the adapter issued. Throws when there was none. */
const request = (n = 0): [string, RequestInit] => {
    const call = fetchMock.mock.calls[n]
    if (!call) throw new Error(`fetch call ${n} never happened`)
    return call as [string, RequestInit]
}

beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
    vi.unstubAllGlobals()
})

const adapter = (gistId = GIST) => new GitHubGistAdapter(async () => 'token', gistId)

describe('targetId', () => {
    it('names the gist, qualified by provider', () => {
        expect(adapter().targetId).toBe(`github-gist:${GIST}`)
    })

    it('is empty while no gist is selected', () => {
        expect(adapter('').targetId).toBe('')
    })
})

describe('read', () => {
    it('reads the gist without a conditional request', async () => {
        fetchMock.mockResolvedValue(reply(200, withBookmarks('rev-1', '{}')))
        await adapter().read('rev-1')

        const [url, init] = request()
        expect(url).toBe(GIST_URL)
        expect((init.headers as Record<string, string>)['If-None-Match']).toBe('')
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token')
        expect(init.cache).toBe('no-store')
    })

    it('reports no change when the revision matches the known one', async () => {
        fetchMock.mockResolvedValue(reply(200, withBookmarks('rev-1', '{"changed":"maybe"}')))

        await expect(adapter().read('rev-1')).resolves.toEqual({ changed: false, content: '', blobVersion: 'rev-1' })
    })

    it('returns the file and the newest revision when the gist moved', async () => {
        const payload = JSON.stringify({ type: 'folder', children: [] })
        fetchMock.mockResolvedValue(reply(200, withBookmarks('rev-2', payload)))

        await expect(adapter().read('rev-1')).resolves.toEqual({
            changed: true,
            content: payload,
            blobVersion: 'rev-2',
        })
    })

    it('treats a gist without the file and no known version as an empty first run', async () => {
        // A gist fresh from the options page holds only a README.
        fetchMock.mockResolvedValue(reply(200, gist('rev-1', { 'README.md': { content: '# hi' } })))

        await expect(adapter().read('')).resolves.toEqual({ changed: true, content: '', blobVersion: '' })
    })

    it('treats a missing file with a known version as a deleted file', async () => {
        // The distinction that keeps a deleted file from reading as "the user
        // cleared every bookmark" and being applied to the browser.
        fetchMock.mockResolvedValue(reply(200, gist('rev-2', { 'README.md': { content: '# hi' } })))

        await expect(adapter().read('rev-1')).rejects.toBeInstanceOf(RemoteFileMissingError)
    })

    it('throws on a deleted gist rather than treating it as a first run', async () => {
        fetchMock.mockResolvedValue(reply(404, undefined, 'Not Found'))

        await expect(adapter().read('')).rejects.toBeInstanceOf(RemoteTargetMissingError)
    })

    it('surfaces other error responses as API errors', async () => {
        fetchMock.mockResolvedValue(reply(500, undefined, 'Server Error'))

        await expect(adapter().read('rev-1')).rejects.toBeInstanceOf(GitHubApiError)
    })

    it('throws when the gist comes back without a history', async () => {
        fetchMock.mockResolvedValue(reply(200, { files: {} }))

        await expect(adapter().read('rev-1')).rejects.toThrow(/without a revision history/)
    })
})

/**
 * Files past 1 MB, which the API inlines only a prefix of.
 *
 * A prefix fails to parse at best, so `truncated` decides that the full text
 * comes from the file's raw URL instead.
 */
describe('read of a truncated file', () => {
    const payload = JSON.stringify({ type: 'folder', children: [{ type: 'bookmarks bar' }] })

    const truncated = (size = 2_000_000) =>
        gist('rev-2', {
            'bookmarks.json': { content: payload.slice(0, 10), truncated: true, raw_url: RAW_URL, size },
        })

    it('fetches the raw URL, without the token, instead of using the prefix', async () => {
        fetchMock.mockResolvedValueOnce(reply(200, truncated())).mockResolvedValueOnce(reply(200, payload))

        await expect(adapter().read('rev-1')).resolves.toEqual({
            changed: true,
            content: payload,
            blobVersion: 'rev-2',
        })

        const [url, init] = request(1)
        expect(url).toBe(RAW_URL)
        expect(init.headers).toBeUndefined()
    })

    it('surfaces a raw fetch failure rather than falling back to the prefix', async () => {
        fetchMock.mockResolvedValueOnce(reply(200, truncated())).mockResolvedValueOnce(reply(500, '', 'Server Error'))

        await expect(adapter().read('rev-1')).rejects.toThrow(/500 Server Error/)
    })

    it('bypasses the cache on the raw fetch too', async () => {
        fetchMock.mockResolvedValueOnce(reply(200, truncated())).mockResolvedValueOnce(reply(200, payload))

        await adapter().read('rev-1')

        expect(request(1)[1].cache).toBe('no-store')
    })

    it('refuses a truncated file that comes without a raw URL', async () => {
        fetchMock.mockResolvedValue(
            reply(200, gist('rev-2', { 'bookmarks.json': { content: '{', truncated: true, size: 2_000_000 } })),
        )

        await expect(adapter().read('rev-1')).rejects.toThrow(/without giving its raw URL/)
    })

    it('refuses a file past what the raw URL can serve, without fetching it', async () => {
        fetchMock.mockResolvedValue(reply(200, truncated(20 * 1024 * 1024)))

        await expect(adapter().read('rev-1')).rejects.toThrow(/past the .* limit/)
        expect(fetchMock).toHaveBeenCalledOnce()
    })
})

describe('write', () => {
    it('patches the bookmark file when the gist is still at the base revision', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, withBookmarks('rev-1', '{}')))
            .mockResolvedValueOnce(reply(200, withBookmarks('rev-2', '{"a":1}')))

        await expect(adapter().write('{"a":1}', 'rev-1')).resolves.toBe('rev-2')

        const [url, init] = request(1)
        expect(url).toBe(GIST_URL)
        expect(init.method).toBe('PATCH')
        expect(JSON.parse(init.body as string)).toEqual({ files: { 'bookmarks.json': { content: '{"a":1}' } } })
    })

    it('refuses with a 409 when the gist moved past the base revision', async () => {
        // Another browser wrote between our read and this call; the pass must
        // abort rather than overwrite it and record a version it didn't produce.
        fetchMock.mockResolvedValue(reply(200, withBookmarks('rev-3', '{}')))

        const error = await adapter()
            .write('{}', 'rev-1')
            .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(GitHubApiError)
        expect((error as GitHubApiError).status).toBe(409)
        expect(fetchMock).toHaveBeenCalledOnce()
    })

    it('creates the file when there is no base and the file is still absent', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, gist('rev-1', { 'README.md': { content: '# hi' } })))
            .mockResolvedValueOnce(reply(200, withBookmarks('rev-2', '{}')))

        await expect(adapter().write('{}', '')).resolves.toBe('rev-2')
        expect(request(1)[1].method).toBe('PATCH')
    })

    it('refuses to create the file when another browser already has', async () => {
        fetchMock.mockResolvedValue(reply(200, withBookmarks('rev-2', '{}')))

        await expect(adapter().write('{}')).rejects.toThrow(/409 Conflict/)
        expect(fetchMock).toHaveBeenCalledOnce()
    })

    it('refuses to write to a deleted gist rather than recreating it', async () => {
        fetchMock.mockResolvedValue(reply(404, undefined, 'Not Found'))

        await expect(adapter().write('{}', 'rev-1')).rejects.toBeInstanceOf(RemoteTargetMissingError)
        expect(fetchMock).toHaveBeenCalledOnce()
    })

    it('sends the token on the update as well as the check', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, withBookmarks('rev-1', '{}')))
            .mockResolvedValueOnce(reply(200, withBookmarks('rev-2', '{}')))

        await adapter().write('{}', 'rev-1')

        expect((request(1)[1].headers as Record<string, string>).Authorization).toBe('Bearer token')
    })

    it('throws when the update itself is rejected', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, withBookmarks('rev-1', '{}')))
            .mockResolvedValueOnce(reply(403, undefined, 'Forbidden'))

        await expect(adapter().write('{}', 'rev-1')).rejects.toThrow(/403 Forbidden/)
    })
})
