/** Experimental display state for the `--remote` UX prototype only. */
export interface RemoteWorkspacePresentation {
	workspaceName: string
	templateName: string
}

let presentation: RemoteWorkspacePresentation | undefined

export function readRemoteWorkspacePresentation(): RemoteWorkspacePresentation | undefined {
	return presentation
}

export function setRemoteWorkspacePresentation(next: RemoteWorkspacePresentation): void {
	presentation = next
}

export function clearRemoteWorkspacePresentation(): void {
	presentation = undefined
}

let remoteBrowserRequested = false

export function setRemoteWorkspaceBrowserRequested(requested: boolean): void {
	remoteBrowserRequested = requested
}

export function readRemoteWorkspaceBrowserRequested(): boolean {
	return remoteBrowserRequested
}

export function clearRemoteWorkspaceBrowserRequested(): void {
	remoteBrowserRequested = false
}
