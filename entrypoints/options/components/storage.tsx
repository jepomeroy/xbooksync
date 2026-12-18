import { useState, useEffect } from '#imports'

import { storageSetting } from '@/entrypoints/shared/localsettings'
import { getStorageBackend, StorageBackend } from '@/entrypoints/shared/types'
import Unimplemented from './unimplemented'
import NoSelection from './no-selection'
import { t } from '@/entrypoints/shared/i18n'
import GitHubAuth from './gh-auth'
import GitHubGistPicker from './gh-gist-storage'
import GitHubRepoPicker from './gh-repo-storage'

/**
 * Storage-target picker plus the settings for whichever target is selected.
 *
 * The two GitHub targets share one sign-in: each renders `GitHubAuth` wrapped
 * around its own picker. GitLab and S3 render {@link Unimplemented}. The picker
 * still offers all four so the roadmap is visible — but note nothing stops the
 * user selecting an unfinished one and persisting it, which leaves the
 * background worker on the no-op adapter, so nothing syncs.
 */
export default function Storage() {
    const [selectedOption, setSelectedOption] = useState(StorageBackend.GitHubRepo)

    // Hydrate from extension storage on mount; until these resolve the inputs
    // show the useState defaults above.
    useEffect(() => {
        storageSetting.getValue().then(data => setSelectedOption(data))
    }, [])

    /**
     * Persists the newly selected storage type.
     *
     * @param e - Change event from the `<select>`. Its value is an untyped
     * string, hence {@link getStorageBackend} to narrow it back to the enum.
     */
    const handleStorageChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
        const st = getStorageBackend(e.target.value)
        setSelectedOption(st)
        await storageSetting.setValue(st)
    }

    /** Target-specific settings for the current selection. */
    const renderLocationSettings = () => {
        switch (selectedOption) {
            case StorageBackend.None:
                return <NoSelection />
            case StorageBackend.GitHubRepo:
                return (
                    <GitHubAuth>
                        <GitHubRepoPicker />
                    </GitHubAuth>
                )
            case StorageBackend.GitHubGist:
                return (
                    <GitHubAuth>
                        <GitHubGistPicker />
                    </GitHubAuth>
                )
            default:
                return <Unimplemented />
        }
    }

    return (
        <div className='setting-group'>
            <div className='setting'>
                <label htmlFor='location'>{t('storageType')}</label>
                <select
                    id='location'
                    value={selectedOption}
                    onChange={handleStorageChange}
                    style={{ width: '100%', padding: '6px', borderRadius: '4px' }}
                >
                    <option value={StorageBackend.None}>{t('storageSelect')}</option>
                    <option value={StorageBackend.GitHubRepo}>{t('storageGitHubRepo')}</option>
                    <option value={StorageBackend.GitHubGist}>{t('storageGitHubGist')}</option>
                    <option value={StorageBackend.GitLabRepo}>{t('storageGitLabRepo')}</option>
                    <option value={StorageBackend.S3}>{t('storageS3')}</option>
                </select>
            </div>
            <div className='storage-setting'>{renderLocationSettings()}</div>
        </div>
    )
}
