export interface SessionRow {
	workspaceId: string
	workspaceName: string
	sessionName: string
	/** Session cwd on the remote worker, when known. Used to prefill /sync paths. */
	cwd?: string
	clientConnected: boolean
	lastActivityAt?: Date
}
