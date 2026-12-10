export interface SearchRankingCatalogTool {
	name: string
	description: string
	inputSchema: { type: "object"; properties: Record<string, unknown>; additionalProperties: false }
	annotations: { readOnlyHint: boolean }
}

function catalogTool(name: string, description: string, readOnlyHint = true): SearchRankingCatalogTool {
	return {
		name,
		description,
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint },
	}
}

export const GOOGLE_CALENDAR_SEARCH_TOOLS = [
	catalogTool("Google_Calendar_list_events", "List events in a calendar within a time range."),
	catalogTool("Google_Calendar_search_events", "Search for events in a calendar by text."),
	catalogTool("Google_Calendar_get_event", "Get a calendar event by its unique identifier."),
	catalogTool("Google_Calendar_create_event", "Create a new calendar event with attendees.", false),
	catalogTool("Google_Calendar_update_event", "Update an existing calendar event.", false),
	catalogTool("Google_Calendar_respond_to_event", "Respond to a calendar event invitation.", false),
	catalogTool("Google_Calendar_delete_event", "Delete a calendar event permanently.", false),
] satisfies SearchRankingCatalogTool[]

export const SLACK_SEARCH_TOOLS = [
	catalogTool("Slack_slack_read_thread", "Read a Slack thread and its replies."),
	catalogTool("Slack_slack_read_channel", "Read recent messages and conversation history from a Slack channel."),
	catalogTool("Slack_slack_search_messages", "Search Slack messages and conversations."),
	catalogTool("Slack_slack_reply_to_thread", "Post a reply to an existing Slack thread.", false),
] satisfies SearchRankingCatalogTool[]

export const ATLASSIAN_SEARCH_TOOLS = [
	catalogTool(
		"getGraphContext",
		"Find people, projects, calendar events, meetings and schedule context in the organizational knowledge graph.",
	),
	catalogTool("getJiraIssue", "Get a Jira issue by key, including its status and description."),
	catalogTool("searchJiraIssues", "Search Jira issues with JQL and return matching issue keys."),
	catalogTool("getConfluencePage", "Read a Confluence page and its conversation history."),
] satisfies SearchRankingCatalogTool[]

export const SEARCH_RANKING_CATALOG: Record<string, SearchRankingCatalogTool[]> = {
	calendar: GOOGLE_CALENDAR_SEARCH_TOOLS,
	slack: SLACK_SEARCH_TOOLS,
	atlassian: ATLASSIAN_SEARCH_TOOLS,
}
