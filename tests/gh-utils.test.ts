/**
 * The shared GitHub helpers.
 *
 * The base64 pair exists because bookmark titles are not ASCII and GitHub
 * chunks its output; the pagination walk exists because a user-to-server token
 * only sees repos through installations.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    AppNotInstalledError,
    createGitHubGist,
    decodeBase64,
    DEFAULT_GIST_NAME,
    encodeBase64,
    fetchGitHubGists,
    fetchGitHubRepos,
    GitHubApiError,
    sortGistOptions,
} from '@/entrypoints/bookmarks/gh-utils'

let fetchMock: ReturnType<typeof vi.fn>

const page = (body: unknown, next?: string) => ({
    ok: true,
    status: 200,
    statusText: '',
    json: async () => body,
    headers: new Headers(next ? { Link: `<${next}>; rel="next", <last>; rel="last"` } : {}),
})

beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('base64', () => {
    it('round-trips non-ASCII titles', () => {
        const value = JSON.stringify({ title: 'Café — 日本語 — Ω' })

        expect(decodeBase64(encodeBase64(value))).toBe(value)
    })

    it('decodes the newline-chunked form the Contents API returns', () => {
        const chunked = encodeBase64('{"title":"Docs"}').replace(/(.{4})/g, '$1\n')

        expect(decodeBase64(chunked)).toBe('{"title":"Docs"}')
    })

    it('round-trips an empty string', () => {
        expect(decodeBase64(encodeBase64(''))).toBe('')
    })
})

describe('fetchGitHubRepos', () => {
    it('throws its own error type when the app is installed nowhere', async () => {
        fetchMock.mockResolvedValueOnce(page({ installations: [] }))

        await expect(fetchGitHubRepos(async () => 'token')).rejects.toBeInstanceOf(AppNotInstalledError)
    })

    it('follows the Link header until there is no next page', async () => {
        fetchMock
            .mockResolvedValueOnce(page({ installations: [{ id: 1 }] }, 'https://api.github.com/page2'))
            .mockResolvedValueOnce(page({ installations: [{ id: 2 }] }))
            .mockResolvedValueOnce(page({ repositories: [{ full_name: 'b/one' }] }))
            .mockResolvedValueOnce(page({ repositories: [{ full_name: 'a/two' }] }))

        await expect(fetchGitHubRepos(async () => 'token')).resolves.toEqual(['a/two', 'b/one'])
        expect(fetchMock).toHaveBeenCalledTimes(4)
    })

    it('merges and sorts repos across installations', async () => {
        fetchMock
            .mockResolvedValueOnce(page({ installations: [{ id: 1 }, { id: 2 }] }))
            .mockResolvedValueOnce(page({ repositories: [{ full_name: 'zed/repo' }] }))
            .mockResolvedValueOnce(page({ repositories: [{ full_name: 'alpha/repo' }] }))

        await expect(fetchGitHubRepos(async () => 'token')).resolves.toEqual(['alpha/repo', 'zed/repo'])
    })

    it('deduplicates a repo reachable through two installations', async () => {
        fetchMock
            .mockResolvedValueOnce(page({ installations: [{ id: 1 }, { id: 2 }] }))
            .mockResolvedValueOnce(page({ repositories: [{ full_name: 'shared/repo' }] }))
            .mockResolvedValueOnce(page({ repositories: [{ full_name: 'shared/repo' }] }))

        await expect(fetchGitHubRepos(async () => 'token')).resolves.toEqual(['shared/repo'])
    })

    it('throws when a page fails rather than returning a partial list', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 403,
            statusText: 'Forbidden',
            json: async () => ({}),
            headers: new Headers(),
        })

        await expect(fetchGitHubRepos(async () => 'token')).rejects.toThrow(/403 Forbidden/)
    })
})

/** A gist as `GET /gists` lists it. */
const summary = (id: string, description: string, isPublic = false, files: string[] = ['README.md']) => ({
    id,
    description,
    public: isPublic,
    files: Object.fromEntries(files.map(name => [name, { filename: name }])),
})

describe('fetchGitHubGists', () => {
    it('lists only secret gists, so bookmarks are never offered a public one', async () => {
        fetchMock.mockResolvedValueOnce(page([summary('a', 'Secret'), summary('b', 'Public', true)]))

        await expect(fetchGitHubGists(async () => 'token')).resolves.toEqual([{ id: 'a', label: 'Secret' }])
    })

    it('labels a gist by its description, then its first file, then its ID', async () => {
        fetchMock.mockResolvedValueOnce(
            page([summary('a', 'Described'), summary('b', '', false, ['notes.md']), summary('c', '', false, [])]),
        )

        await expect(fetchGitHubGists(async () => 'token')).resolves.toEqual([
            { id: 'c', label: 'c' },
            { id: 'a', label: 'Described' },
            { id: 'b', label: 'notes.md' },
        ])
    })

    it('follows the Link header and sorts across pages', async () => {
        fetchMock
            .mockResolvedValueOnce(page([summary('z', 'Zulu')], 'https://api.github.com/gists?page=2'))
            .mockResolvedValueOnce(page([summary('a', 'Alpha')]))

        await expect(fetchGitHubGists(async () => 'token')).resolves.toEqual([
            { id: 'a', label: 'Alpha' },
            { id: 'z', label: 'Zulu' },
        ])
        expect(fetchMock.mock.calls[0]?.[0]).toMatch(/^https:\/\/api\.github\.com\/gists(\?|$)/)
        expect(fetchMock.mock.calls[1]?.[0]).toBe('https://api.github.com/gists?page=2')
    })

    it('returns an empty list for an account with no secret gists, rather than failing', async () => {
        fetchMock.mockResolvedValueOnce(page([summary('b', 'Public', true)]))

        await expect(fetchGitHubGists(async () => 'token')).resolves.toEqual([])
    })

    it('throws when GitHub refuses, such as without the Gists permission', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 403,
            statusText: 'Forbidden',
            json: async () => ({}),
            headers: new Headers(),
        })

        await expect(fetchGitHubGists(async () => 'token')).rejects.toThrow(/403 Forbidden/)
    })
})

describe('createGitHubGist', () => {
    const created = (id: string, description: string) => ({
        ok: true,
        status: 201,
        statusText: 'Created',
        url: 'https://api.github.com/gists',
        json: async () => summary(id, description),
        headers: new Headers(),
    })

    it('creates a secret gist named as asked, holding only the README', async () => {
        fetchMock.mockResolvedValueOnce(created('new1', 'My bookmarks'))

        await expect(createGitHubGist(async () => 'token', 'My bookmarks')).resolves.toEqual({
            id: 'new1',
            label: 'My bookmarks',
        })

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
        expect(url).toBe('https://api.github.com/gists')
        expect(init.method).toBe('POST')
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token')

        const body = JSON.parse(init.body as string) as { description: string; public: boolean; files: object }
        expect(body.description).toBe('My bookmarks')
        expect(body.public).toBe(false)
        // No bookmark file: the first sync has to see it as absent, which is
        // what sends it down the first-run path rather than a deletion.
        expect(Object.keys(body.files)).toEqual(['README.md'])
    })

    it('throws an API error when GitHub refuses', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 403,
            statusText: 'Forbidden',
            url: 'https://api.github.com/gists',
            json: async () => ({}),
            headers: new Headers(),
        })

        await expect(createGitHubGist(async () => 'token', DEFAULT_GIST_NAME)).rejects.toBeInstanceOf(GitHubApiError)
    })
})

describe('sortGistOptions', () => {
    it('sorts by label without touching its input', () => {
        const input = [
            { id: '2', label: 'b' },
            { id: '1', label: 'a' },
        ]

        expect(sortGistOptions(input).map(g => g.id)).toEqual(['1', '2'])
        expect(input[0]?.id).toBe('2')
    })
})
