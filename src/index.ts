import * as core from "@actions/core";
import * as github from "@actions/github";
import * as request from "request-promise";
import {Octokit} from "@octokit/rest";

let failJiraIssueKeys: string[] = [];

const JIRA_CONCURRENCY = 5;
const JIRA_MAX_ATTEMPTS = 4;
const JIRA_DEFAULT_RETRY_DELAY_MS = 2000;

(async () => {
    const githubToken = core.getInput("github-token")
    const jiraToken = core.getInput("jira-token")
    const jiraDomain = core.getInput("jira-domain")
    const jiraVersionPrefix = core.getInput("jira-version-prefix")
    const skipSubtask = core.getInput("skip-subtask") == 'true'
    const skipChild = core.getInput("skip-child") == 'true'
    const submodulePaths = core.getMultilineInput("submodule-paths")
    const submoduleSkipSummaryPrefixes = core.getMultilineInput("submodule-skip-summary-prefixes")

    const payload = github.context.payload
    const repository = payload.repository
    if (repository == null) {
        core.setFailed("github.context.payload.repository is null")
        return
    }
    const owner = repository.owner.login
    const repo = repository.name
    const pullRequest = payload.pull_request
    if (pullRequest == null) {
        core.setFailed("github.context.payload.pull_request is null")
        return
    }
    const branchName = pullRequest.head.ref

    try {
        const jiraVersionName = getJiraVersionName(branchName, jiraVersionPrefix)
        console.log("jiraVersionName: ", jiraVersionName)
        if (jiraVersionName == null) {
            core.setFailed("jiraVersionName is null")
            return
        }

        const commitMessages = await getGitHubCommitMessages(githubToken, owner, repo, pullRequest.base.sha, pullRequest.head.sha)
        const repoJiraIssueKeys = extractJiraIssueKeys(commitMessages)
        const submoduleCommitMessages = await getSubmoduleCommitMessages(githubToken, owner, repo, pullRequest.base.sha, pullRequest.head.sha, submodulePaths)
        const submoduleOnlyJiraIssueKeys = extractJiraIssueKeys(submoduleCommitMessages)
            .filter((key: string) => !repoJiraIssueKeys.includes(key))
        console.log("submodule only jiraIssueKeys: ", submoduleOnlyJiraIssueKeys)
        const rawJiraIssueKeys = sortJiraIssueKeys([...repoJiraIssueKeys, ...submoduleOnlyJiraIssueKeys])
        console.log("raw jiraIssueKeys: ", rawJiraIssueKeys)
        const jiraBaseUrl = `https://${jiraDomain}.atlassian.net/rest/api/3`
        const validJiraIssues: Issue[] = await getValidateJiraIssues(jiraToken, jiraBaseUrl, rawJiraIssueKeys, jiraVersionName, skipSubtask, skipChild)
        const jiraIssues = validJiraIssues.filter((issue: Issue) => {
            const isSubmoduleOnly = submoduleOnlyJiraIssueKeys.includes(issue.key)
            return !(isSubmoduleOnly && submoduleSkipSummaryPrefixes.some((prefix: string) => issue.summary.startsWith(prefix)))
        })
        console.log("jiraIssues: ", jiraIssues)
        for (const issue of jiraIssues) {
            await withRateLimitRetry(() => addJiraIssueVersion(jiraToken, jiraBaseUrl, issue.key, jiraVersionName))
                .catch((e: any) => {
                    console.log(`[addJiraIssueVersion][${issue.key}]: ${e.message}}`)
                    failJiraIssueKeys.push(issue.key)
                })
        }

        const outputJiraIssueKeys = jiraIssues.map((issue: Issue) => issue.key)
        core.setOutput("jira_issue_keys", outputJiraIssueKeys)
        core.setOutput("fail_jira_issue_keys", failJiraIssueKeys)
    } catch (error: any) {
        core.setFailed(error.message);
    }

})();


// The pull request commits endpoint returns at most 250 commits, so compare base...head instead.
async function getGitHubCommitMessages(githubToken: string, owner: string, repo: string, baseSha: string, headSha: string): Promise<string[]> {

    const octokit = new Octokit({auth: githubToken,})
    const pages = octokit.paginate.iterator("GET /repos/{owner}/{repo}/compare/{basehead}", {
        "owner": owner,
        "repo": repo,
        "basehead": `${baseSha}...${headSha}`,
        "per_page": 100,
        "headers": {
            "X-GitHub-Api-Version": "2022-11-28",
        },
    })

    const commitMessages: string[] = []
    for await (const response of pages) {
        const data: any = response.data
        for (const commit of data.commits) {
            commitMessages.push(commit.commit.message)
        }
    }
    return commitMessages
}

// A submodule change shows up in the pull request as a single pointer move, so the keys
// have to come from the submodule repository's own commits between the two pointers.
async function getSubmoduleCommitMessages(githubToken: string, owner: string, repo: string, baseSha: string, headSha: string, submodulePaths: string[]): Promise<string[]> {
    if (submodulePaths.length == 0) {
        return []
    }
    const octokit = new Octokit({auth: githubToken,})
    const compare: any = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
        "owner": owner,
        "repo": repo,
        "basehead": `${baseSha}...${headSha}`,
        "per_page": 1,
    })
    const mergeBaseSha: string = compare.data.merge_base_commit.sha

    const commitMessages: string[] = []
    for (const path of submodulePaths) {
        const before = await getSubmodulePointer(octokit, owner, repo, path, mergeBaseSha)
        const after = await getSubmodulePointer(octokit, owner, repo, path, headSha)
        if (before == null || after == null || before.sha == after.sha) {
            console.log(`[submodule][${path}]: no pointer change`)
            continue
        }
        console.log(`[submodule][${path}]: ${after.owner}/${after.repo} ${before.sha}...${after.sha}`)
        try {
            commitMessages.push(...await getGitHubCommitMessages(githubToken, after.owner, after.repo, before.sha, after.sha))
        } catch (e: any) {
            // The old pointer can be gone from the submodule repository (rebased or deleted branch).
            core.warning(`[submodule][${path}]: ${e.message}`)
        }
    }
    return commitMessages
}

async function getSubmodulePointer(octokit: Octokit, owner: string, repo: string, path: string, ref: string): Promise<SubmodulePointer | null> {
    let content: any
    try {
        const response = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            "owner": owner,
            "repo": repo,
            "path": path,
            "ref": ref,
        })
        content = response.data
    } catch (e: any) {
        if (e.status == 404) {
            return null
        }
        throw e
    }
    if (content.type != "submodule") {
        return null
    }
    const matches = new RegExp(`github\\.com[:/]([^/]+)/(.+?)(\\.git)?$`).exec(content.submodule_git_url)
    if (matches == null) {
        return null
    }
    return {sha: content.sha, owner: matches[1], repo: matches[2]}
}

function extractJiraIssueKeys(commitMessages: string[]): string[] {
    const regex = new RegExp(`^[A-Z]+-\\d+`)
    const jiraKeys: string[] = []
    for (const commitMessage of commitMessages) {
        // Find jira id per commitMessage
        const matches: string[] | null = regex.exec(commitMessage)
        if (matches == null) {
            continue
        }
        for (const match of matches) {
            if (jiraKeys.find((element: string) => element === match)) {
                // Already exist
            } else {
                jiraKeys.push(match)
            }
        }
    }
    return sortJiraIssueKeys(jiraKeys)
}

function sortJiraIssueKeys(jiraKeys: string[]): string[] {
    // sort by number
    return jiraKeys.sort((first, second) => (first > second ? 1 : -1))
}

function getJiraVersionName(branchName: string, jiraVersionPrefix?: string): string | null {
    const regex = new RegExp(`/(\\d+\\.\\d+\\.\\d+)`, "g")
    const matches: string[] | null = regex.exec(branchName)
    if (matches == null) {
        return null
    }
    const versionName = matches[1]
    if (jiraVersionPrefix != null) {
        return `${jiraVersionPrefix} ${versionName}`
    } else {
        return versionName
    }
}

async function getValidateJiraIssues(jiraToken: string, baseUrl: string, jiraIssueKeys: string[], jiraVersionName: string, skipSubtask: boolean, skipChild: boolean) {
    // Get jira issue from jiraIssueKey
    const jiraIssues: Issue[] = await mapWithConcurrency(jiraIssueKeys, JIRA_CONCURRENCY, (jiraIssueKey: string) => {
        return withRateLimitRetry(() => getJiraIssue(jiraToken, baseUrl, jiraIssueKey))
            .catch((e: any) => {
                console.log(`[getJiraIssue][${jiraIssueKey}]: ${e.message}}`)
                failJiraIssueKeys.push(jiraIssueKey)
                return new Issue("", "", true, [])
            })
    })

    // Filter subtask and already fixed version
    return jiraIssues.filter((issue: Issue) => {
        if (issue.key == "") {
            return false
        } else if (skipSubtask && issue.isSubtask) {
            return false
        } else if (skipChild) {
            const isChildTask = issue.parentKey != null || issue.project == issue.parentProject
            return !isChildTask
        } else if (issue.fixVersions.includes(jiraVersionName)) {
            return false
        }

        return true
    })
}

async function getJiraIssue(jiraToken: string, baseUrl: string, jiraIssueKey: string) {
    //https://yourdomain.atlassian.net/rest/api/3/issue/ABC-10829
    const url = `${baseUrl}/issue/${jiraIssueKey}`
    const response = await request.get(url, {
        headers: {
            Authorization: `Basic ${jiraToken}`
        },
        json: true,
    });

    const fields = response.fields
    const fixVersions = fields.fixVersions.map((fixVersion: any) => fixVersion.name)
    const parentKey = fields.parent?.key
    return new Issue(jiraIssueKey, fields.summary, fields.issuetype.subtask, fixVersions, parentKey)
}


async function addJiraIssueVersion(jiraToken: string, baseUrl: string, jiraIssueKey: string, jiraVersionName: string) {
    //https://yourdomain.atlassian.net/rest/api/3/issue/ABC-10829
    const url = `${baseUrl}/issue/${jiraIssueKey}`
    await request.put(url, {
        headers: {
            Authorization: `Basic ${jiraToken}`
        },
        json: true,
        body: {
            update: {
                fixVersions: [{
                    add: {name: jiraVersionName}
                }]
            }
        }
    });
}

// Jira Cloud answers a burst of parallel requests with 429, so cap the fan-out and honor Retry-After.
async function withRateLimitRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await call()
        } catch (e: any) {
            if (e.statusCode != 429 || attempt >= JIRA_MAX_ATTEMPTS) {
                throw e
            }
            const retryAfterSeconds = Number(e.response?.headers?.["retry-after"])
            const delayMs = retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : JIRA_DEFAULT_RETRY_DELAY_MS * attempt
            await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
    }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length)
    let nextIndex = 0
    const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++
            results[index] = await fn(items[index])
        }
    })
    await Promise.all(workers)
    return results
}

type SubmodulePointer = {
    sha: string
    owner: string
    repo: string
}

class Issue {

    key: string
    summary: string
    project: string
    isSubtask: boolean
    fixVersions: string[]
    parentKey?: string
    parentProject?: string

    constructor(key: string, summary: string, isSubtask: boolean, fixVersions: string[], parentKey?: string) {
        this.key = key;
        this.summary = summary;
        this.project = key.split("-")[0];
        this.isSubtask = isSubtask;
        this.fixVersions = fixVersions;
        this.parentKey = parentKey;
        this.parentProject = parentKey?.split("-")[0];
    }
}
