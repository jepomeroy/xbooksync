/**
 * The GitHub half of the options page: `GitHubAuth` and the repo and gist
 * pickers it wraps.
 *
 * The GitHub requests are mocked at the helper boundary — `fetchGitHubRepos`,
 * `fetchGitHubGists`, `createGitHubGist` — since their own suites already cover
 * what goes over the wire. What is left to test here is the wiring: when a
 * picker renders, what it reports back to the sign-in wrapper, and what the
 * user's choices end up writing to settings.
 */

import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppNotInstalledError, DEFAULT_GIST_NAME, type GistOption } from '@/entrypoints/bookmarks/gh-utils'
import * as ghUtils from '@/entrypoints/bookmarks/gh-utils'
import GitHubAuth from '@/entrypoints/options/components/gh-auth'
import GitHubGistPicker from '@/entrypoints/options/components/gh-gist-storage'
import GitHubRepoPicker from '@/entrypoints/options/components/gh-repo-storage'
import {
    ghAuthToken,
    ghGist,
    ghRepo,
    syncBaseBookmarks,
    syncStateTargetSetting,
} from '@/entrypoints/shared/localsettings'
import { bar, other, tree } from './helpers'
import { byText, click, render } from './render'

vi.mock('@/entrypoints/bookmarks/gh-utils', async importOriginal => {
    const actual = await importOriginal<typeof import('@/entrypoints/bookmarks/gh-utils')>()
    return { ...actual, fetchGitHubRepos: vi.fn(), fetchGitHubGists: vi.fn(), createGitHubGist: vi.fn() }
})

const fetchRepos = vi.mocked(ghUtils.fetchGitHubRepos)
const fetchGists = vi.mocked(ghUtils.fetchGitHubGists)
const createGist = vi.mocked(ghUtils.createGitHubGist)

/** Lets pending promises and the state updates they cause settle. */
const flush = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)))

/** Picks `value` in a `<select>` the way a user would. */
const choose = async (select: HTMLSelectElement | null, value: string) => {
    if (!select) throw new Error('No select to choose from')
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
}

/**
 * Types into a controlled input. React tracks the value through the native
 * setter, so assigning `.value` directly would be swallowed.
 */
const type = async (input: HTMLInputElement | null, value: string) => {
    if (!input) throw new Error('No input to type into')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
        setter?.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
    })
}

/** Submits the new-gist form through its Create button and waits for the action to settle. */
const submit = async (container: HTMLElement) => {
    await click(byText(container, 'button', 'Create'))
    await flush()
}

const statusText = (container: HTMLElement) => container.querySelector('.status')?.textContent ?? ''
const optionLabels = (select: HTMLSelectElement | null) => [...(select?.options ?? [])].map(o => o.textContent)

const renderRepo = async () => {
    const container = await render(
        <GitHubAuth>
            <GitHubRepoPicker />
        </GitHubAuth>,
    )
    await flush()
    return container
}

const renderGist = async () => {
    const container = await render(
        <GitHubAuth>
            <GitHubGistPicker />
        </GitHubAuth>,
    )
    await flush()
    return container
}

const repoSelect = (container: HTMLElement) => container.querySelector<HTMLSelectElement>('#gh-repo')
const gistSelect = (container: HTMLElement) => container.querySelector<HTMLSelectElement>('#gh-gist')
const nameInput = (container: HTMLElement) => container.querySelector<HTMLInputElement>('#gh-new-gist-name')

const GISTS: GistOption[] = [
    { id: 'g1', label: 'Alpha' },
    { id: 'g2', label: 'Beta' },
]

beforeEach(() => {
    fetchRepos.mockResolvedValue(['owner/one', 'owner/two'])
    fetchGists.mockResolvedValue(GISTS)
})

describe('GitHubAuth', () => {
    it('shows only the login button while signed out', async () => {
        const container = await renderRepo()

        expect(byText(container, 'button', 'Login With GitHub')).toBeDefined()
        expect(repoSelect(container)).toBeNull()
        expect(fetchRepos).not.toHaveBeenCalled()
    })

    it('renders the picker once signed in, and reports a working connection', async () => {
        await ghAuthToken.setValue('token')

        const container = await renderRepo()

        expect(repoSelect(container)).not.toBeNull()
        expect(statusText(container)).toBe('Connected to GitHub.')
    })

    it('offers the install prompt when the app is installed nowhere', async () => {
        await ghAuthToken.setValue('token')
        fetchRepos.mockRejectedValue(new AppNotInstalledError())

        const container = await renderRepo()

        expect(container.querySelector('.needs-install')).not.toBeNull()
        expect(statusText(container)).toBe('')
    })

    it('shows any other failure on the status line', async () => {
        await ghAuthToken.setValue('token')
        fetchRepos.mockRejectedValue(new Error('GitHub is down'))

        const container = await renderRepo()

        expect(container.querySelector('.needs-install')).toBeNull()
        expect(statusText(container)).toBe('GitHub is down')
    })

    it('fetches again when asked to recheck after installing', async () => {
        await ghAuthToken.setValue('token')
        fetchRepos.mockRejectedValueOnce(new AppNotInstalledError())

        const container = await renderRepo()
        await click(byText(container, 'button', "I've installed it"))
        await flush()

        expect(fetchRepos).toHaveBeenCalledTimes(2)
        expect(container.querySelector('.needs-install')).toBeNull()
        expect(statusText(container)).toBe('Connected to GitHub.')
    })

    it('rechecks on its own when the user comes back to the tab', async () => {
        await ghAuthToken.setValue('token')
        fetchRepos.mockRejectedValueOnce(new AppNotInstalledError())

        const container = await renderRepo()
        await act(async () => document.dispatchEvent(new Event('visibilitychange')))
        await flush()

        expect(fetchRepos).toHaveBeenCalledTimes(2)
        expect(statusText(container)).toBe('Connected to GitHub.')
    })

    it('unmounts the picker and clears the stored connection on sign-out', async () => {
        await ghAuthToken.setValue('token')
        await ghRepo.setValue('owner/one')
        await ghGist.setValue('g1')

        const container = await renderRepo()
        await click(byText(container, 'button', 'Remove Token'))
        await flush()

        expect(repoSelect(container)).toBeNull()
        expect(byText(container, 'button', 'Login With GitHub')).toBeDefined()
        expect(await ghAuthToken.getValue()).toBe('')
        expect(await ghRepo.getValue()).toBe('')
        expect(await ghGist.getValue()).toBe('')
    })
})

describe('GitHubRepoPicker', () => {
    beforeEach(async () => {
        await ghAuthToken.setValue('token')
    })

    it('lists the reachable repos under a placeholder', async () => {
        const container = await renderRepo()

        expect(optionLabels(repoSelect(container))).toEqual(['Select a repo', 'owner/one', 'owner/two'])
    })

    it('shows the saved repo as selected', async () => {
        await ghRepo.setValue('owner/two')

        const container = await renderRepo()

        expect(repoSelect(container)?.value).toBe('owner/two')
    })

    it('says it is loading until the list arrives', async () => {
        fetchRepos.mockReturnValue(new Promise(() => undefined))

        const container = await renderRepo()

        expect(optionLabels(repoSelect(container))).toEqual(['Loading repos…'])
    })

    it('saves the picked repo and drops the previous target’s sync state', async () => {
        await syncBaseBookmarks.setValue(tree(bar(), other()))
        await syncStateTargetSetting.setValue('github-repo:owner/one')

        const container = await renderRepo()
        await choose(repoSelect(container), 'owner/two')

        expect(await ghRepo.getValue()).toBe('owner/two')
        expect(await syncBaseBookmarks.getValue()).toBeNull()
    })
})

describe('GitHubGistPicker', () => {
    beforeEach(async () => {
        await ghAuthToken.setValue('token')
    })

    it('lists the secret gists by label, then the option to create one', async () => {
        const container = await renderGist()

        expect(optionLabels(gistSelect(container))).toEqual([
            'Select a gist',
            'Alpha',
            'Beta',
            'Create a new private gist',
        ])
        expect(statusText(container)).toBe('Connected to GitHub.')
    })

    it('holds back the create option until the list has loaded', async () => {
        fetchGists.mockReturnValue(new Promise(() => undefined))

        const container = await renderGist()

        expect(optionLabels(gistSelect(container))).toEqual(['Loading gists…'])
    })

    it('still offers to create a gist when the account has none', async () => {
        fetchGists.mockResolvedValue([])

        const container = await renderGist()

        expect(optionLabels(gistSelect(container))).toEqual(['Select a gist', 'Create a new private gist'])
    })

    it('saves the picked gist and drops the previous target’s sync state', async () => {
        await syncBaseBookmarks.setValue(tree(bar(), other()))
        await syncStateTargetSetting.setValue('github-gist:g1')

        const container = await renderGist()
        await choose(gistSelect(container), 'g2')

        expect(await ghGist.getValue()).toBe('g2')
        expect(await syncBaseBookmarks.getValue()).toBeNull()
        expect(nameInput(container)).toBeNull()
    })

    describe('creating a gist', () => {
        it('opens the name field filled with the default name, without saving anything', async () => {
            await ghGist.setValue('g1')

            const container = await renderGist()
            await choose(gistSelect(container), '__create__')

            expect(nameInput(container)?.value).toBe(DEFAULT_GIST_NAME)
            expect(await ghGist.getValue()).toBe('g1')
            expect(createGist).not.toHaveBeenCalled()
        })

        it('creates the gist under the default name if left alone', async () => {
            createGist.mockResolvedValue({ id: 'new', label: DEFAULT_GIST_NAME })

            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await submit(container)

            expect(createGist).toHaveBeenCalledWith(expect.any(Function), DEFAULT_GIST_NAME)
        })

        it('creates it under the name typed, trimmed, then selects and saves it', async () => {
            createGist.mockResolvedValue({ id: 'new', label: 'Work bookmarks' })

            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await type(nameInput(container), '  Work bookmarks  ')
            await submit(container)

            expect(createGist).toHaveBeenCalledWith(expect.any(Function), 'Work bookmarks')
            expect(nameInput(container)).toBeNull()
            expect(gistSelect(container)?.value).toBe('new')
            expect(optionLabels(gistSelect(container))).toEqual([
                'Select a gist',
                'Alpha',
                'Beta',
                'Work bookmarks',
                'Create a new private gist',
            ])
            expect(await ghGist.getValue()).toBe('new')
        })

        it('disables Create while the name is blank', async () => {
            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await type(nameInput(container), '   ')

            expect(byText(container, 'button', 'Create').hasAttribute('disabled')).toBe(true)
        })

        it('keeps the field open with the typed name when GitHub refuses', async () => {
            createGist.mockRejectedValue(new Error('403 Forbidden'))

            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await type(nameInput(container), 'Work bookmarks')
            await submit(container)

            expect(nameInput(container)?.value).toBe('Work bookmarks')
            expect(statusText(container)).toBe('403 Forbidden')
            expect(await ghGist.getValue()).toBe('')
        })

        it('closes the field on Cancel, back on the saved gist', async () => {
            await ghGist.setValue('g1')

            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await click(byText(container, 'button', 'Cancel'))

            expect(nameInput(container)).toBeNull()
            expect(gistSelect(container)?.value).toBe('g1')
            expect(createGist).not.toHaveBeenCalled()
        })

        it('closes the field on Escape', async () => {
            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await act(async () => {
                nameInput(container)?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
            })

            expect(nameInput(container)).toBeNull()
        })

        it('resets the name to the default each time the field opens', async () => {
            const container = await renderGist()
            await choose(gistSelect(container), '__create__')
            await type(nameInput(container), 'Abandoned')
            await click(byText(container, 'button', 'Cancel'))
            await choose(gistSelect(container), '__create__')

            expect(nameInput(container)?.value).toBe(DEFAULT_GIST_NAME)
        })
    })
})
