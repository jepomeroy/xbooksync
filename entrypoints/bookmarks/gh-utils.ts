/**
 * Shared GitHub helpers: base64 for the Contents API, pagination, and repo and
 * gist discovery. The adapters in `gh-repo-adapter.ts` / `gh-gist-adapter.ts`
 * build on these.
 */

/** Base URL for the REST API. Note the OAuth endpoints in `gh-app-auth.ts` live on github.com instead. */
export const API_ROOT = 'https://api.github.com'

/**
 * The bookmark file is gone from a target that previously held it.
 *
 * Its own type because it is not interchangeable with a first run: both answer
 * 404, but an empty tree from a repo that used to have one diffs as "every
 * bookmark was deleted", and the sync loop would carry that out against the
 * browser. Only a known prior version tells the two apart.
 */
export class RemoteFileMissingError extends Error {
    constructor(repo: string, path: string) {
        super(`${path} is missing from ${repo}, but was present at the last sync.`)
        this.name = 'RemoteFileMissingError'
    }
}

/**
 * The target itself — not just the bookmark file in it — is gone: a gist that
 * was deleted, or that the signed-in account can no longer see. GitHub answers
 * both with a 404.
 *
 * Its own type so the sync loop reports it as a missing remote, like a deleted
 * bookmark file, rather than as an unexplained API error.
 */
export class RemoteTargetMissingError extends Error {
    constructor(target: string) {
        super(`${target} no longer exists, or this GitHub account can't see it.`)
        this.name = 'RemoteTargetMissingError'
    }
}

/**
 * The token is valid but reaches no repos, because the app isn't installed on
 * any account. Its own type so the UI can offer the install link rather than
 * showing a dead-end message.
 */
export class AppNotInstalledError extends Error {
    constructor() {
        super('This GitHub App is not installed on any account.')
        this.name = 'AppNotInstalledError'
    }
}

/**
 * A GitHub API response was not ok, and wasn't one of the more specific cases
 * above (missing file, app not installed).
 *
 * Carries the HTTP status so callers can tell a stale-SHA conflict (409/422)
 * from an expired/invalid token (401/403) or a GitHub-side failure (5xx)
 * without parsing the message string.
 */
export class GitHubApiError extends Error {
    constructor(
        public readonly status: number,
        statusText: string,
        url: string,
    ) {
        super(`GitHub request failed (${status} ${statusText}): ${url}`)
        this.name = 'GitHubApiError'
    }
}

/**
 * Supplies the bearer token for a request — `getGitHubToken` in
 * `gh-app-auth.ts` outside of tests.
 *
 * Called with no argument before each request. Called with a token GitHub just
 * rejected, it should return a replacement, or that same token when it has
 * none, which is the signal not to retry.
 */
export type TokenProvider = (rejectedToken?: string) => Promise<string>

/**
 * `fetch` with a bearer token from `getToken`, retried once with a fresh token
 * if GitHub answers 401.
 *
 * Asked for per request rather than captured once, because a refresh
 * invalidates the previous access token immediately — a sync pass that started
 * before one would otherwise carry a dead token for the rest of the pass.
 *
 * @param url      Request URL.
 * @param init     Request options; its headers must be a plain object, which
 *                 the `Authorization` header is merged into.
 * @param getToken Token source, consulted again only after a 401.
 * @returns The retried response if there was a retry, otherwise the first one —
 * including a 401 that could not be recovered from.
 */
export const fetchWithToken = async (url: string, init: RequestInit, getToken: TokenProvider): Promise<Response> => {
    const send = (token: string) =>
        fetch(url, {
            ...init,
            headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
        })

    const token = await getToken()
    const response = await send(token)
    if (response.status !== 401) return response

    const renewed = await getToken(token)
    return renewed !== '' && renewed !== token ? await send(renewed) : response
}

/*
 * Both paginated endpoints used here wrap their results in an object — with a
 * `total_count` alongside — rather than returning a bare array, and each uses a
 * different key. That is why `paginate` takes an `unwrap` function instead of
 * casting the body to an array. Only the fields actually read are declared.
 */

/** One page of `/user/installations`. */
interface InstallationsPage {
    installations: { id: number }[]
}

/** One page of `/user/installations/{id}/repositories`. */
interface RepositoriesPage {
    repositories: { full_name: string }[]
}

/** One gist from `GET /gists` or `POST /gists`. Only the fields actually read are declared. */
interface GistSummary {
    id: string
    description: string | null
    /** False for what GitHub's UI calls a *secret* gist. */
    public: boolean
    files: Record<string, unknown>
}

/**
 * Name the options page suggests for a new gist. A gist's "name" is its
 * description, which is also its label in the picker.
 */
export const DEFAULT_GIST_NAME = 'XBookSync bookmarks'

/**
 * The only file a new gist starts with.
 *
 * A gist can't be created empty, and starting with an empty bookmark file
 * won't do either: `checkRemote` treats empty content as "nothing there yet",
 * but anything else has to parse as a valid tree. A README keeps the bookmark
 * file absent, so the first sync sees the same thing as a repo without the
 * file.
 */
const NEW_GIST_README = {
    'README.md': {
        content:
            '# XBookSync bookmarks\n\nSynced by the XBookSync browser extension. The bookmark file appears here after the first sync.\n',
    },
}

/** A gist the picker can offer: its ID to store, and a name to show. */
export interface GistOption {
    id: string
    label: string
}

/**
 * The `rel="next"` target from a `Link` header, or null on the last page.
 *
 * GitHub's header looks like `<url>; rel="next", <url>; rel="last"`; only the
 * `next` link matters, and its absence is what ends the walk.
 *
 * @param linkHeader - Raw `Link` header, or null when the response carried none.
 */
const nextPageUrl = (linkHeader: string | null) => linkHeader?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null

/**
 * Decodes a GitHub base64 payload to a string.
 *
 * GitHub's base64 content is chunked with newlines and may contain non-ASCII
 * bookmark titles, so this has to go through TextDecoder rather than atob()
 * alone — atob yields one char per byte, which mangles any multi-byte UTF-8.
 *
 * @param base64 - Base64 as GitHub returns it, newlines and all.
 */
export const decodeBase64 = (base64: string) => {
    const binary = atob(base64.replace(/\n/g, ''))
    return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)))
}

/**
 * Encodes a string as the base64 GitHub's content field requires.
 *
 * Bookmark titles may contain non-ASCII characters, so this has to go through
 * TextEncoder rather than btoa() alone — btoa throws on any code point above
 * U+00FF. Inverse of {@link decodeBase64}.
 *
 * @param content - Text to encode, typically a serialized bookmark tree.
 */
export const encodeBase64 = (content: string) => {
    const bytes = new TextEncoder().encode(content)
    const binary = Array.from(bytes, byte => String.fromCharCode(byte)).join('')
    return btoa(binary)
}

/**
 * Every page of a paginated endpoint, concatenated.
 *
 * Follows `Link: rel="next"` rather than counting pages, so it stops exactly
 * when GitHub says there is no more. There is no page cap: a token reaching a
 * very large number of repos makes a correspondingly long series of requests.
 *
 * @typeParam Body - Shape of one page's JSON body.
 * @typeParam Item - Element type being collected.
 * @param url      Endpoint URL without a query string; `per_page` is appended here.
 * @param getToken Token source for each request.
 * @param unwrap   Pulls the array out of one page's body; its parameter type
 *                 doubles as the assertion made about that body.
 * @returns Every item from every page, in the order GitHub returned them.
 * @throws On the first non-OK response, discarding any pages already collected.
 */
const paginate = async <Body, Item>(
    url: string,
    getToken: TokenProvider,
    unwrap: (body: Body) => Item[],
): Promise<Item[]> => {
    const items: Item[] = []
    let next: string | null = `${url}?per_page=100`

    while (next) {
        const response: Response = await fetchWithToken(
            next,
            {
                headers: {
                    Accept: 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                    // Belt and braces with no-store below: an empty If-None-Match
                    // stops a conditional request even if something else primed the
                    // cache.
                    'If-None-Match': '',
                },
                // Chrome caches GitHub's ETag and revalidates on the next call,
                // which can surface as a 304 with an empty body instead of the
                // cached 200. no-store keeps the response out of the cache so
                // there's nothing to revalidate against.
                cache: 'no-store',
            },
            getToken,
        )

        if (!response.ok) {
            throw new GitHubApiError(response.status, response.statusText, next)
        }

        items.push(...unwrap((await response.json()) as Body))
        next = nextPageUrl(response.headers.get('Link'))
    }

    return items
}

/**
 * The picker's view of a gist.
 *
 * @param gist - A gist as the API returns it.
 */
const toGistOption = (gist: GistSummary): GistOption => ({
    id: gist.id,
    // Untitled gists have no description; fall back to the first filename.
    label: gist.description || Object.keys(gist.files)[0] || gist.id,
})

/**
 * Sorts gists by label for stable display in the picker.
 *
 * @param gists - Gists to sort; not modified.
 * @returns A new, sorted array.
 */
export const sortGistOptions = (gists: GistOption[]) => [...gists].sort((a, b) => a.label.localeCompare(b.label))

/**
 * Every private (secret) gist owned by the signed-in user, for the gist picker.
 *
 * Public gists are left out so the picker never offers to publish someone's
 * bookmarks. Note that a secret gist is unlisted rather than private: anyone
 * with its URL can still read it.
 *
 * Gists belong to the user's account rather than to a repo, so this needs only
 * the app's Gists permission, not an installation. An empty list means the
 * user has no private gists yet, not that the connection failed.
 *
 * @param getToken - Source of the user-to-server token from the device flow.
 * @returns ID and display label for each private gist, sorted by label.
 */
export const fetchGitHubGists = async (getToken: TokenProvider): Promise<GistOption[]> => {
    const gists = await paginate(`${API_ROOT}/gists`, getToken, (body: GistSummary[]) => body)

    return sortGistOptions(gists.filter(gist => !gist.public).map(toGistOption))
}

/**
 * Creates a new private (secret) gist for the user to sync to.
 *
 * It starts with only {@link NEW_GIST_README}; the bookmark file is written by
 * the first sync.
 *
 * @param getToken - Source of the user-to-server token from the device flow.
 * @param name - The gist's description, which is how GitHub and the picker
 * name it; see {@link DEFAULT_GIST_NAME}.
 * @returns The new gist, ready to add to the picker.
 * @throws {GitHubApiError} When GitHub refuses, for example because the app
 * lacks write access to gists.
 */
export const createGitHubGist = async (getToken: TokenProvider, name: string): Promise<GistOption> => {
    const url = `${API_ROOT}/gists`
    const response = await fetchWithToken(
        url,
        {
            method: 'POST',
            headers: {
                Accept: 'application/vnd.github+json',
                'Content-Type': 'application/json',
                'X-GitHub-Api-Version': '2022-11-28',
            },
            body: JSON.stringify({ description: name, public: false, files: NEW_GIST_README }),
        },
        getToken,
    )

    if (!response.ok) {
        throw new GitHubApiError(response.status, response.statusText, url)
    }

    return toGistOption((await response.json()) as GistSummary)
}

/**
 * Every repo the token can reach, as `owner/name`.
 *
 * The device flow issues a *user-to-server* token, which sees repos only
 * through the app's installations. `/user/repos` answers 200 with `[]` for such
 * a token, so the list has to be assembled per installation instead.
 *
 * Doubles as the connectivity check the options page relies on: succeeding here
 * is the only proof the token both works and reaches something.
 *
 * @param getToken - Source of the user-to-server token from the device flow.
 * @returns Full names, deduplicated (a repo reachable through two
 * installations would otherwise appear twice) and sorted for stable display
 * in the repo picker.
 * @throws {AppNotInstalledError} When the token is valid but the app is
 * installed nowhere — a distinct type because the fix is a visit to
 * {@link INSTALL_URL}, not a retry.
 */
export const fetchGitHubRepos = async (getToken: TokenProvider) => {
    // Where the app is installed — one entry per user or org account.
    const installations = await paginate(
        `${API_ROOT}/user/installations`,
        getToken,
        (body: InstallationsPage) => body.installations,
    )

    if (installations.length === 0) {
        throw new AppNotInstalledError()
    }

    // Independent per installation, so fetch them together rather than serially.
    const repoLists = await Promise.all(
        installations.map(installation =>
            paginate(
                `${API_ROOT}/user/installations/${installation.id}/repositories`,
                getToken,
                (body: RepositoriesPage) => body.repositories,
            ),
        ),
    )

    // Flatten and filter duplicate entries.
    const repos = repoLists.flat().filter((r, idx, self) => {
        return (
            idx ===
            self.findIndex(o => {
                return o.full_name === r.full_name
            })
        )
    })

    return repos.map(repo => repo.full_name).sort((a, b) => a.localeCompare(b))
}
