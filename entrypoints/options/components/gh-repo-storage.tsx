import { use } from 'react'
import { getGitHubToken } from '@/entrypoints/bookmarks/gh-app-auth'

import './gh-storage.css'
import { ghRepo, selectSyncRepo } from '@/entrypoints/shared/localsettings'
import { fetchGitHubRepos } from '@/entrypoints/bookmarks/gh-utils'
import { t } from '@/entrypoints/shared/i18n'
import { GitHubAuthContext } from './gh-auth'

/**
 * Repo picker for the GitHub Repo sync target: lists the repos the GitHub App
 * can reach and saves the one the user picks.
 *
 * Rendered inside `GitHubAuth`, which owns sign-in and the install prompt and
 * only renders this while signed in. The picker reports how its fetch went
 * through the auth context: success shows "Connected", and an
 * `AppNotInstalledError` shows the install prompt.
 */
export default function GitHubRepoPicker() {
    const auth = use(GitHubAuthContext)
    if (!auth) throw new Error('GitHubRepoPicker must be rendered inside GitHubAuth')
    const { refresh, reportConnected, reportError } = auth

    const [repo, setRepo] = useState<string>('')
    // Null until the first fetch finishes, so an empty list can be told apart
    // from one that hasn't loaded.
    const [repos, setRepos] = useState<string[] | null>(null)

    // Hydrate the saved repo from storage on mount.
    useEffect(() => {
        ghRepo.getValue().then(data => setRepo(data))
    }, [])

    // Load the repo list on mount, and again whenever `GitHubAuth` asks for a
    // recheck (after the user installs the app). Nothing needs clearing on
    // sign-out: `GitHubAuth` unmounts this component then.
    useEffect(() => {
        let cancelled = false

        // The request takes its token from storage so an expired one is
        // refreshed first.
        fetchGitHubRepos(getGitHubToken)
            .then(names => {
                if (cancelled) return

                setRepos(names)
                // Succeeding here is the only proof the token works *and* the
                // app is installed, so this is where "Connected" comes from.
                reportConnected()
            })
            .catch(error => {
                if (cancelled) return

                // Stop showing "Loading…"; the error, or the install prompt,
                // shows in `GitHubAuth`.
                setRepos([])
                reportError(error)
            })

        return () => {
            cancelled = true
        }
    }, [refresh, reportConnected, reportError])

    /**
     * Persists the newly selected repo.
     *
     * {@link selectSyncRepo} owns the write, along with the ordering it depends
     * on: the storage adapter watches {@link ghRepo} and rebuilds itself when it
     * changes, so the previous repo's sync state has to be cleared first.
     *
     * @param e - Change event from the repo `<select>`; its value is the repo's
     * `owner/name`, or `''` for the placeholder option.
     */
    const handleRepoChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
        const repo = e.target.value

        setRepo(repo)
        await selectSyncRepo(repo)
    }

    return (
        <div className='setting gh-repo-setting'>
            <label htmlFor='gh-repo'>{t('ghRepo')}</label>
            <select
                id='gh-repo'
                value={repo}
                onChange={handleRepoChange}
                style={{ width: '100%', padding: '6px', borderRadius: '4px' }}
            >
                <option value=''>{repos === null ? t('ghLoadingRepos') : t('ghSelectRepo')}</option>
                {repos?.map(name => (
                    <option key={name} value={name}>
                        {name}
                    </option>
                ))}
            </select>
        </div>
    )
}
