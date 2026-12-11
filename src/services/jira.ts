export interface JiraIssue {
  key: string
  status: string
  summary: string
}

interface JiraBoard {
  assigneeId: null | string
  baseUrl: string
  boardId: null | string
  projectKey: null | string
}

// Parses a board URL such as
// https://acme.atlassian.net/jira/software/c/projects/ABC/boards/12?assignee=712020%3Ae463...
export function parseBoardUrl(boardUrl: string): JiraBoard {
  const url = new URL(boardUrl)
  return {
    assigneeId: url.searchParams.get('assignee'),
    baseUrl: url.origin,
    boardId: /\/boards\/(\d+)/.exec(url.pathname)?.[1] ?? null,
    projectKey: /\/projects\/([^/]+)/.exec(url.pathname)?.[1] ?? null,
  }
}

export interface JiraCredentials {
  apiToken: string
  // Jira Cloud API tokens authenticate with the account email, the account ID is not accepted
  email: string
}

// Returns the unresolved issues of the board assigned to the user identified in the board URL
export async function getAssignedIssues(boardUrl: string, {apiToken, email}: JiraCredentials): Promise<JiraIssue[]> {
  if (!email || !apiToken) throw new Error('Missing Jira email or API token on the bundle')

  const {assigneeId, baseUrl, boardId, projectKey} = parseBoardUrl(boardUrl)

  const clauses = [assigneeId ? `assignee = "${assigneeId}"` : 'assignee = currentUser()', 'statusCategory != Done']
  // Without a board ID, fall back to searching the whole project
  if (!boardId) {
    if (!projectKey) throw new Error(`Unable to find a board or project in Jira URL ${boardUrl}`)
    clauses.push(`project = "${projectKey}"`)
  }

  const params = new URLSearchParams({
    fields: 'summary,status',
    jql: `${clauses.join(' AND ')} ORDER BY updated DESC`,
    maxResults: '100',
  })
  const endpoint = boardId
    ? `${baseUrl}/rest/agile/1.0/board/${boardId}/issue?${params}`
    : `${baseUrl}/rest/api/3/search/jql?${params}`

  const response = await fetch(endpoint, {
    headers: {
      Accept: 'application/json',
      Authorization: 'Basic ' + Buffer.from(`${email}:${apiToken}`).toString('base64'),
    },
  })
  if (!response.ok) {
    throw new Error(`Unable to fetch Jira issues (${response.status} ${response.statusText})`)
  }

  const body = (await response.json()) as {
    issues: Array<{fields: {status?: {name: string}; summary: string}; key: string}>
  }

  return body.issues.map((issue) => ({
    key: issue.key,
    status: issue.fields.status?.name ?? '',
    summary: issue.fields.summary,
  }))
}
