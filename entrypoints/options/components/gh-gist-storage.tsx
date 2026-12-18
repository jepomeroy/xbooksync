import { use, useActionState } from 'react'
import { getGitHubToken } from '@/entrypoints/bookmarks/gh-app-auth'

import './gh-storage.css'
import { ghGist, selectSyncGist } from '@/entrypoints/shared/localsettings'
import {
    createGitHubGist,
    DEFAULT_GIST_NAME,
    fetchGitHubGists,
    sortGistOptions,
    type GistOption,
} from '@/entrypoints/bookmarks/gh-utils'
import { t } from '@/entrypoints/shared/i18n'
import { GitHubAuthContext } from './gh-auth'

/**
 * Value of the dropdown option that starts creating a new gist. Gist IDs are
 * hex, so it can't collide with a real one.
 */
const CREATE_GIST = '__create__'

/**
 * Gist picker for the GitHub Gist sync target: lists the signed-in user's
 * private gists, lets the user create a new one under a name of their choice,
 * and saves the ID of the one the user picks.
 *
 * Rendered inside `GitHubAuth`, which owns sign-in and only renders this while
 * signed in. The picker reports how its fetch went through the auth context,
 * which is what shows "Connected" or an error. Unlike repos, gists belong to
 * the user's account, so no app installation is involved.
 */
export default function GitHubGistPicker() {
    const auth = use(GitHubAuthContext)
    if (!auth) throw new Error('GitHubGistPicker must be rendered inside GitHubAuth')
    const { refresh, reportConnected, reportError } = auth

    const [gist, setGist] = useState<string>('')
    // Null until the first fetch finishes, so an empty list can be told apart
    // from one that hasn't loaded.
    const [gists, setGists] = useState<GistOption[] | null>(null)
    // Whether the new-gist name field is showing, and what it holds.
    const [naming, setNaming] = useState(false)
    const [newGistName, setNewGistName] = useState(DEFAULT_GIST_NAME)

    // Hydrate the saved gist from storage on mount.
    useEffect(() => {
        ghGist.getValue().then(data => setGist(data))
    }, [])

    // Load the gist list on mount, and again whenever `GitHubAuth` asks for a
    // recheck. Nothing needs clearing on sign-out: `GitHubAuth` unmounts this
    // component then.
    useEffect(() => {
        let cancelled = false

        // The request takes its token from storage so an expired one is
        // refreshed first.
        fetchGitHubGists(getGitHubToken)
            .then(options => {
                if (cancelled) return

                setGists(options)
                reportConnected()
            })
            .catch(error => {
                if (cancelled) return

                // Stop showing "Loading…"; the error itself goes to the status line.
                setGists([])
                reportError(error)
            })

        return () => {
            cancelled = true
        }
    }, [refresh, reportConnected, reportError])

    /**
     * Saves a gist as the sync target.
     *
     * {@link selectSyncGist} owns the write, along with the ordering it depends
     * on: the storage adapter watches {@link ghGist} and rebuilds itself when it
     * changes, so the previous gist's sync state has to be cleared first.
     *
     * @param id - The gist's ID, or `''` to select none.
     */
    const saveGist = async (id: string) => {
        setGist(id)
        await selectSyncGist(id)
    }

    /**
     * Form action for the new-gist field: creates a private gist under the
     * entered name, adds it to the list, and selects it. On failure the field
     * stays open with the name intact, so the user can try again.
     *
     * `creating` is React's pending flag for this action, true from submit
     * until the action settles.
     */
    const [, createGistAction, creating] = useActionState(async (_previous: null, formData: FormData) => {
        // The Create button is disabled for a blank name, but fall back anyway
        // rather than send GitHub an empty description.
        const name = String(formData.get('name') ?? '').trim() || DEFAULT_GIST_NAME

        try {
            const created = await createGitHubGist(getGitHubToken, name)
            setGists(current => sortGistOptions([...(current ?? []), created]))
            setNaming(false)
            await saveGist(created.id)
        } catch (error) {
            reportError(error)
        }

        return null
    }, null)

    /** Closes the new-gist field without creating anything. */
    const cancelNaming = () => setNaming(false)

    /**
     * Handles a choice in the gist dropdown: an existing gist is saved straight
     * away, while the create option opens the name field, pre-filled with
     * {@link DEFAULT_GIST_NAME}.
     *
     * @param e - Change event from the gist `<select>`; its value is a gist ID,
     * {@link CREATE_GIST}, or `''` for the placeholder option.
     */
    const handleGistChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
        const value = e.target.value

        if (value === CREATE_GIST) {
            setNewGistName(DEFAULT_GIST_NAME)
            setNaming(true)
            return
        }

        setNaming(false)
        await saveGist(value)
    }

    return (
        <div className='setting gh-gist-setting'>
            <label htmlFor='gh-gist'>{t('ghGist')}</label>
            <select
                id='gh-gist'
                // While naming, the create option stays selected so the dropdown
                // explains the field below it.
                value={naming ? CREATE_GIST : gist}
                onChange={handleGistChange}
                disabled={creating}
                style={{ width: '100%', padding: '6px', borderRadius: '4px' }}
            >
                <option value=''>{gists === null ? t('ghLoadingGists') : t('ghSelectGist')}</option>
                {gists?.map(({ id, label }) => (
                    <option key={id} value={id}>
                        {label}
                    </option>
                ))}
                {gists !== null && <option value={CREATE_GIST}>{t('ghCreateGist')}</option>}
            </select>

            {naming && (
                // The form generates no box of its own, so its label lands in the
                // setting's label column and the field row under the dropdown.
                <form className='gh-new-gist' action={createGistAction}>
                    <label htmlFor='gh-new-gist-name'>{t('ghNewGistName')}</label>
                    <div className='gh-new-gist-row'>
                        <input
                            id='gh-new-gist-name'
                            name='name'
                            type='text'
                            // Controlled, so a failed create doesn't reset the field
                            // the way React resets an uncontrolled form.
                            value={newGistName}
                            onChange={e => setNewGistName(e.target.value)}
                            // Select the default on focus so typing replaces it.
                            onFocus={e => e.target.select()}
                            onKeyDown={e => {
                                if (e.key === 'Escape') cancelNaming()
                            }}
                            disabled={creating}
                            autoFocus
                            required
                        />
                        <button type='submit' disabled={creating || newGistName.trim() === ''}>
                            {creating ? t('ghCreatingGist') : t('ghCreateGistButton')}
                        </button>
                        <button type='button' onClick={cancelNaming} disabled={creating}>
                            {t('ghCancelCreateGist')}
                        </button>
                    </div>
                </form>
            )}
        </div>
    )
}
