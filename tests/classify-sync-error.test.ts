/**
 * `classifySyncError`: which kind a failed pass is reported as.
 *
 * The kind decides the popup's message, whether the toolbar is badged, and
 * whether a notification fires — so a missing target filed under "unknown"
 * leaves the user with nothing to act on.
 */

import { describe, expect, it } from 'vitest'
import { classifySyncError } from '@/entrypoints/background'
import {
    AppNotInstalledError,
    GitHubApiError,
    RemoteFileMissingError,
    RemoteTargetMissingError,
} from '@/entrypoints/bookmarks/gh-utils'
import { EmptyRemoteError, NotConfiguredError, SyncErrorKind } from '@/entrypoints/shared/types'

const api = (status: number) => new GitHubApiError(status, 'x', 'https://api.github.com/x')

describe('classifySyncError', () => {
    it.each([
        [
            'a deleted bookmark file',
            new RemoteFileMissingError('owner/repo', 'bookmarks.json'),
            SyncErrorKind.RemoteMissing,
        ],
        ['a deleted gist', new RemoteTargetMissingError('gist abc'), SyncErrorKind.RemoteMissing],
        ['an empty payload over a populated base', new EmptyRemoteError(), SyncErrorKind.RemoteMissing],
        ['no target configured', new NotConfiguredError(), SyncErrorKind.NotConfigured],
        ['an app installed nowhere', new AppNotInstalledError(), SyncErrorKind.AuthRequired],
        ['a 401', api(401), SyncErrorKind.AuthRequired],
        ['a 403', api(403), SyncErrorKind.AuthRequired],
        ['a 409, which the gist adapter raises itself', api(409), SyncErrorKind.Conflict],
        ['a 422', api(422), SyncErrorKind.Conflict],
        ['a 502', api(502), SyncErrorKind.ServerError],
        ['some other API status', api(418), SyncErrorKind.Unknown],
        ['a fetch that never reached the server', new TypeError('Failed to fetch'), SyncErrorKind.Network],
        ['anything else', new Error('boom'), SyncErrorKind.Unknown],
    ])('files %s correctly', (_name, error, kind) => {
        expect(classifySyncError(error)).toBe(kind)
    })
})
