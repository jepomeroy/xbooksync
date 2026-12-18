import { loginWithGitHubApp, INSTALL_URL, type DeviceCodePrompt } from '@/entrypoints/bookmarks/gh-app-auth'
import { createContext, Fragment, type ReactNode } from 'react'
import { FaGithub, FaRegCopy } from 'react-icons/fa6'

import './gh-storage.css'
import { disconnectGitHub, ghAuthToken } from '@/entrypoints/shared/localsettings'
import { AppNotInstalledError } from '@/entrypoints/bookmarks/gh-utils'
import { t, tParts } from '@/entrypoints/shared/i18n'

/**
 * What {@link GitHubAuth} hands the picker it wraps: a way to know when to
 * fetch again, and a way to report how the fetch went.
 *
 * The token itself is deliberately absent. Pickers only render while signed in,
 * and their requests take the token from storage via `getGitHubToken`, so an
 * expired one is refreshed first.
 */
export interface GitHubAuthState {
    /**
     * Bumped when the user asks for a recheck, such as after installing the app
     * on github.com. Pickers list it as a dependency of their fetch effect.
     */
    refresh: number
    /**
     * Call when the picker's fetch succeeds. That success is the only proof the
     * token works *and* reaches something, so only then does "Connected" show.
     */
    reportConnected: () => void
    /**
     * Call when the picker's fetch fails. An `AppNotInstalledError` becomes the
     * install prompt; anything else goes to the status line.
     */
    reportError: (error: unknown) => void
}

/** Provided by {@link GitHubAuth} to its children; null outside one. */
export const GitHubAuthContext = createContext<GitHubAuthState | null>(null)

/**
 * GitHub App sign-in shared by the GitHub sync targets: login via the device
 * flow, the install prompt, and the status line. The target-specific picker
 * comes in as `children`, so this component never knows whether it is wrapping
 * the repo picker or the gist picker.
 *
 * `children` only render while there is a token, so a mounted picker can
 * assume it is signed in. Signing out unmounts the picker, which drops its
 * state along with it.
 *
 * Access needs two separate things, which is what most of the state here is
 * tracking: a token (the device flow) *and*, for repos, an installation on an
 * account (a visit to github.com). Having one without the other is the normal
 * first-run state, not an error.
 *
 * Returns a fragment so the button and messages stay direct children of the
 * `.storage-setting` grid.
 *
 * @param children - The picker for the selected target.
 */
export default function GitHubAuth({ children }: { children: ReactNode }) {
    const [token, setToken] = useState<string>('')
    const [prompt, setPrompt] = useState<DeviceCodePrompt | null>(null)
    const [status, setStatus] = useState<string>('')
    const [needsInstall, setNeedsInstall] = useState(false)
    const [refresh, setRefresh] = useState(0)

    // Hydrate the signed-in state from storage on mount.
    useEffect(() => {
        ghAuthToken.getValue().then(data => setToken(data))
    }, [])

    // The install happens on github.com in another tab, so the user returning to
    // this page is the only signal we get that it might be done. Only listen
    // while we're actually waiting on one.
    useEffect(() => {
        if (!needsInstall) return

        const recheck = () => {
            if (!document.hidden) setRefresh(count => count + 1)
        }

        document.addEventListener('visibilitychange', recheck)

        return () => document.removeEventListener('visibilitychange', recheck)
    }, [needsInstall])

    // Memoized so pickers don't re-render on every render of this component.
    // The callbacks only call state setters, which never change identity, so
    // `refresh` is the only dependency.
    const ctx = useMemo(
        () => ({
            refresh,
            reportConnected: () => {
                setNeedsInstall(false)
                setStatus(t('ghConnected'))
            },
            reportError: (e: unknown) =>
                e instanceof AppNotInstalledError
                    ? (setNeedsInstall(true), setStatus(''))
                    : setStatus(e instanceof Error ? e.message : String(e)),
        }),
        [refresh],
    )

    /** Copies the device-flow user code, so it can be pasted on GitHub's verification page. */
    const copyToClipboard = async (userCode: string) => {
        try {
            await navigator.clipboard.writeText(userCode)
        } catch (err) {
            console.error('Failed to copy text: ', err)
        }
    }

    /** Starts the login flow if signed out, or revokes the current token if signed in. */
    const handleButtonClick = async () => {
        if (token === '') {
            loginWithGitHub()
        } else {
            await revokeToken()
        }
    }

    /** Opens the GitHub App installation page in a new tab. */
    const handleInstallClick = () => {
        browser.tabs.create({ url: INSTALL_URL })
    }

    /** Asks the picker to fetch again once the user has finished installing on GitHub. */
    const handleRecheckClick = () => {
        setNeedsInstall(false)
        setStatus('')
        setRefresh(count => count + 1)
    }

    /** Runs the GitHub App device-flow login and stores the resulting token. */
    const loginWithGitHub = async () => {
        setStatus('')
        setPrompt(null)

        try {
            const token = await loginWithGitHubApp(next => {
                setPrompt(next)
                // The user has to enter the code on GitHub, so send them there.
                browser.tabs.create({ url: next.verificationUri, active: false })
            })
            setToken(token)
            setPrompt(null)
            // No "Connected" here — a token alone doesn't mean the app can reach
            // anything. The picker's fetch, which mounting it kicks off, decides
            // that through `reportConnected`.
        } catch (error) {
            setPrompt(null)
            setStatus(error instanceof Error ? error.message : String(error))
        }
    }

    /**
     * Clears the stored connection and this component's UI state. The picker's
     * state goes with it, because the picker unmounts once the token is gone.
     *
     * Local only, despite the name: the grant on GitHub's side and the app
     * installation both remain, so logging back in needs no re-authorization.
     * Revoking for real means visiting the account's applications settings.
     *
     * {@link disconnectGitHub} covers the stored half, including dropping the
     * sync state that described the connection being torn down.
     */
    const revokeToken = async () => {
        await disconnectGitHub()
        setToken('')
        setNeedsInstall(false)
        setStatus('')
    }

    return (
        <>
            {/* Button and messages are direct children of the .storage-setting
                grid, so they land in its two columns side by side. Wrapping them
                together would make them one item and stack them instead. */}
            <button
                className='gh-login'
                onClick={handleButtonClick}
                aria-label={token === '' ? t('ghLogin') : t('ghRemoveToken')}
                title={token === '' ? t('ghLogin') : t('ghRemoveToken')}
            >
                <div className='button-text'>
                    <FaGithub />
                    {token === '' ? t('ghLogin') : t('ghRemoveToken')}
                </div>
            </button>
            <div className='gh-messages'>
                {prompt && (
                    <p className='prompt'>
                        {/* Split around the placeholders so each translation can
                            put the code and the link wherever its grammar wants. */}
                        {tParts(
                            'ghEnterCode',
                            <>
                                <strong>{prompt.userCode}</strong>{' '}
                                <button
                                    type='button'
                                    className='copy-code'
                                    onClick={() => copyToClipboard(prompt.userCode)}
                                    aria-label={t('ghCopyCode')}
                                    title={t('ghCopyCode')}
                                >
                                    <FaRegCopy />
                                </button>
                            </>,
                            <a href={prompt.verificationUri} target='_blank' rel='noreferrer'>
                                {prompt.verificationUri}
                            </a>,
                        ).map((part, i) => (
                            <Fragment key={i}>{part}</Fragment>
                        ))}
                    </p>
                )}
                {needsInstall && (
                    <div className='needs-install' role='status'>
                        <p>{t('ghNotInstalled')}</p>
                        <div className='needs-install-actions'>
                            <button onClick={handleInstallClick}>{t('ghInstall')}</button>
                            <button onClick={handleRecheckClick}>{t('ghInstalled')}</button>
                        </div>
                    </div>
                )}
                {status && (
                    <p className='status' role='status'>
                        {status}
                    </p>
                )}
            </div>
            {token && <GitHubAuthContext value={ctx}>{children}</GitHubAuthContext>}
        </>
    )
}
