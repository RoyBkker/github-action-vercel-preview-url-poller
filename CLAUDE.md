# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a GitHub Action that retrieves Vercel preview deployment URLs and actively polls deployment status until ready. Unlike traditional webhook-based approaches, this action uses active polling of Vercel's API to ensure deployments are fully ready before proceeding with CI/CD workflows.

## Core Architecture

1. **Entry point** (`src/index.js`): reads and validates inputs, runs the wait, sets outputs, and fails the step when `waitForDeployment` returns a `failure`.
2. **Choosing the deployment** (`src/retrieve-url.js`): `resolveTarget` turns the workflow event into a target, and `findDeployment` fetches the newest deployment that matches it, or `null`.
3. **Waiting** (`src/poll-status.js`): one loop calls `findDeployment` until the state is ready, has failed, or `max_timeout` is reached. Errors with `transient` set are retried.

## Choosing the Deployment

`resolveTarget` uses the first rule that applies:

1. `match_preview_url`: that exact deployment, with no fallback
2. `SEARCH_BRANCH_NAME` environment variable: newest deployment on that branch, whatever its commit
3. `pull_request` in the event payload: `pull_request.head`, then the merge commit in `GITHUB_SHA`, which is what deploys made inside the job record. Not on `pull_request_target`, where `GITHUB_SHA` is the base branch
4. `workflow_run` in the payload: `head_sha` and `head_branch`, because `GITHUB_SHA` is the default branch there
5. A comment on a pull request: fails, because the payload has no commit
6. Anything else: `GITHUB_SHA` plus the branch, or only the commit on tags

Never match on the branch alone by default: right after a push it returns the previous commit's preview. The branch still matters, because one commit can have a preview and a production deployment. Push runs need both to match. Pull request runs prefer their own branch, then accept a ready preview of the same commit from another branch, never production. The merge commit belongs to one pull request, so its newest deployment counts in any state and on any branch.

## Development Commands

```bash
# Install dependencies
pnpm install

# Build the action (compiles src/ into dist/index.js using @vercel/ncc)
npm run build

# Build, then test dist/index.js against a fake Vercel API
npm test

# Prepare for release (builds automatically)
npm run prepare
```

## Testing the Action

`test/fake-vercel.js` runs the bundled `dist/index.js` as a child process, the way GitHub does, and serves `api.vercel.com` locally. Tests assert exit codes, outputs and requests, not internals.

## Vercel API Endpoints

The action uses two Vercel API endpoints:
- **List deployments**: `GET /v7/deployments?projectId={id}&sha={sha}` - finds the deployments of a commit (`branch={branch}` with `SEARCH_BRANCH_NAME`)
- **Get deployment**: `GET /v13/deployments/{host}` - used only for `match_preview_url`

Both require Bearer token authentication via `Authorization` header.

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
