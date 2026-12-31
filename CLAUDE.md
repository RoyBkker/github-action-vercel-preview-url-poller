# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a GitHub Action that waits for the Vercel deployment of the commit under test and outputs its URL. By default it reads what Vercel posts to GitHub, so it needs no configuration. With `vercel_token` it asks Vercel's API instead.

`vercel_token` defaults to `none` in `action.yml`. The runner passes both a missing secret and an input without a default as an empty string. The default keeps them apart, so a fork pull request with an empty secret fails instead of switching to the GitHub lookup.

## Core Architecture

1. **Entry point** (`src/index.js`): reads and validates inputs, runs the wait, sets outputs, and fails the step when `waitForDeployment` returns a `failure`.
2. **Choosing the deployment** (`src/retrieve-url.js`): `resolveTarget` turns the workflow event into a target, and `findDeployment` asks Vercel's API for the newest deployment that matches it, or `null`.
3. **Lookup without a Vercel token** (`src/github.js`): does the same through GitHub, with one GraphQL request per poll, or two when it has to read Vercel's comment.
4. **Waiting** (`src/poll-status.js`): one loop calls the lookup until the state is ready, has failed, or `max_timeout` is reached. Errors with `transient` set are retried.

## Choosing the Deployment

`resolveTarget` uses the first rule that applies:

1. `match_preview_url`: that exact deployment, with no fallback
2. `SEARCH_BRANCH_NAME` environment variable: newest deployment on that branch, whatever its commit
3. `pull_request` in the event payload: `pull_request.head`, then the merge commit in `GITHUB_SHA`, which is what deploys made inside the job record. Not on `pull_request_target`, where `GITHUB_SHA` is the base branch
4. `workflow_run` in the payload: `head_sha` and `head_branch`, because `GITHUB_SHA` is the default branch there
5. A comment on a pull request: fails, because the payload has no commit
6. Anything else: `GITHUB_SHA` plus the branch, or only the commit on tags

Never match on the branch alone by default: right after a push it returns the previous commit's preview. The branch still matters, because one commit can have a preview and a production deployment. Push runs need both to match. Pull request runs prefer their own branch, then accept a ready preview of the same commit from another branch, never production. The merge commit belongs to one pull request, so its newest deployment counts in any state and on any branch.

## Reading Vercel's Reports on GitHub

Vercel posts two things, and `src/github.js` needs both:

- A commit status, `Vercel` or `Vercel – <project>` (en dash) when the repository has several projects. It exists from the start of the build. Skipped builds are a `SUCCESS` here, told apart only by their description, and blocked forks are a `FAILURE`.
- A GitHub deployment, `Preview` or `Production` with the same suffix. It has the URL, but only appears when the build ends, and never for a build that the Ignored Build Step skipped.

A commit can have a preview and a production deployment, for example after a merge queue or a fast-forward, and neither names its branch. So the default branch waits for production and everything else for a preview, even when the other kind is ready. The status is shared by both and is posted about a second before the deployment, so a deployment can be older than the status next to it.

Vercel projects created since about November 2026 post no deployments (`gitProviderOptions.createDeployments` is `disabled`), so a finished status without a deployment after 10 seconds means there will not be one. On pull requests the URL then comes from Vercel's comment, which has base64 JSON in its first line:

- `inspectorUrl` must equal the `targetUrl` of the commit status. That ties the comment to this commit.
- `previewUrl` is the branch URL for a preview, but the live domain for a production build. Only `<project>-git-<branch>-<team>` is accepted, and never from the default branch of the repository itself.

Never report ready without a URL, and never guess between projects: they can report minutes apart, so the first one seen may be the wrong site.

## Development Commands

```bash
# Install dependencies
pnpm install

# Build the action (compiles src/ into dist/index.js using @vercel/ncc)
npm run build

# Build, then test dist/index.js against fake Vercel and GitHub APIs
npm test

# Prepare for release (builds automatically)
npm run prepare
```

## Testing the Action

`test/fake-vercel.js` runs the bundled `dist/index.js` as a child process, the way GitHub does, and serves `api.vercel.com` and GitHub's GraphQL API locally. Tests assert exit codes, outputs and requests, not internals.

## API Endpoints

Without `vercel_token`: `POST $GITHUB_GRAPHQL_URL`, which needs `deployments: read` and `statuses: read`. The workflow token gets 1,000 points an hour per repository and each poll costs 1, so keep it to one request.

With `vercel_token`:
- **List deployments**: `GET /v7/deployments?projectId={id}&sha={sha}` - finds the deployments of a commit (`branch={branch}` with `SEARCH_BRANCH_NAME`)
- **Get deployment**: `GET /v13/deployments/{host}` - used only for `match_preview_url`

All of them use Bearer token authentication via `Authorization` header.

## Deployment States

The action recognizes configurable deployment states:
- **Ready states** (default: `READY`): Deployment is fully ready
- **Error states** (default: `ERROR,CANCELED,BLOCKED`): Deployment failed, was cancelled or skipped, or needs approval
- **In-progress states**: Any other state triggers continued polling

These can be customized via `deployment_ready_states` and `deployment_error_states` inputs (comma-separated).

## Building and Releasing

The action uses `@vercel/ncc` to compile all dependencies into a single `dist/index.js` file. This bundled file is what GitHub Actions executes. Always run `npm run build` before committing changes to ensure `dist/` is up to date.

The `action.yml` specifies `node24` as the runtime and points to `dist/index.js` as the entry point. The build also emits `dist/licenses.txt` with third-party license attributions.

Note: stay on `@actions/core` 2.x — version 3.x is ESM-only and is incompatible with the CommonJS source in `src/`.
