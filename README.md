# Wait for Vercel Preview Deployment

A GitHub Action that waits until Vercel has deployed the commit you are testing, then gives you its URL. Use it before Playwright, Cypress, Lighthouse or anything else that needs a live preview.

If Vercel is connected to your GitHub repository, pull requests usually need no Vercel token or project ID. Runs on pushes may need [one setting in Vercel](#new-vercel-projects).

```yaml
name: E2E
on: pull_request

permissions:
  contents: read
  deployments: read
  pull-requests: read
  statuses: read

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          # The commit Vercel builds. The default is a merge with the base branch.
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: actions/setup-node@v7
        with:
          node-version: lts/*
      - run: npm ci
      - run: npx playwright install --with-deps chromium

      - uses: RoyBkker/github-action-vercel-preview-url-poller@v2
        id: vercel

      - run: npx playwright test
        env:
          BASE_URL: ${{ steps.vercel.outputs.url }}
          VERCEL_AUTOMATION_BYPASS_SECRET: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
```

The job runs on the pull request itself, so it shows up as a normal check that you can make required.

## What it does

- It matches the commit. Right after a push, the previous preview is still online and `READY`, and testing that one gives you a green check for old code.
- It waits for the deployment to appear, so the workflow can start before Vercel does.
- It stops as soon as a build fails, is cancelled or is blocked, and prints Vercel's reason.
- It works on pull requests from forks and Dependabot, which get no access to your secrets.
- It retries failed requests, and gives up at `max_timeout`.

## New Vercel projects

The action finds the URL in the deployment that Vercel posts to GitHub. Since about November 2026, new Vercel projects don't post these. On pull requests the action then reads the URL from Vercel's comment, which is why the workflow above has `pull-requests: read`.

The comment has the URL of the branch, so it shows the next build once you push again. If you want the URL of the commit itself, open Git in the Vercel project settings and turn on `deployment_status` Events. You also need that setting if:

- the workflow runs on pushes
- you turned off Vercel's comments on pull requests
- the pull request comes from your default branch, or your previews have their own domain. The action can't tell those from your live site, so it fails

## When you need a Vercel token

Without a token, the action reads the commit status and the deployment that Vercel posts to GitHub. Set `vercel_token` and `vercel_project_id` to ask Vercel's API instead if:

- your workflow runs `vercel deploy` itself, because those deployments are not posted to GitHub
- the action says that Vercel did not post the URL to GitHub, and you can't change the setting above
- it runs on pushes, and Vercel deploys production from a branch that is not your default branch on GitHub. Without a token, such a run can pass on the wrong deployment
- you use `match_preview_url`, or the `branch_alias` output

```yaml
- uses: RoyBkker/github-action-vercel-preview-url-poller@v2
  id: vercel
  with:
    vercel_token: ${{ secrets.VERCEL_TOKEN }}
    vercel_project_id: prj_your_project_id
    vercel_team_id: team_your_team_id # only for team projects
```

You create a token under [Account Settings, Tokens](https://vercel.com/account/tokens). The project ID is in the project's General settings, and the team ID is in the team's. Workflows that already pass a token keep working as they did.

GitHub gives pull requests from forks and Dependabot an empty token, and the action then fails. To run on those too, remove both inputs.

## Protected previews

If your previews use [Deployment Protection](https://vercel.com/docs/deployment-protection), your tests see a login page unless they send a bypass header. Turn on Protection Bypass for Automation in the Vercel project settings, save the secret as `VERCEL_AUTOMATION_BYPASS_SECRET` in GitHub, and add this to your Playwright config:

```ts
import { defineConfig } from "@playwright/test";

const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

export default defineConfig({
  use: {
    baseURL: process.env.BASE_URL,
    extraHTTPHeaders: bypass
      ? {
          "x-vercel-protection-bypass": bypass,
          "x-vercel-set-bypass-cookie": "true",
        }
      : {},
  },
});
```

Playwright sends these headers with every request the page makes, including requests to other domains. Vercel's docs cover [other ways to pass the secret](https://vercel.com/docs/deployment-protection/automated-agent-access).

## Several projects in one repository

Each step waits for one Vercel project. If the repository has more than one, the action stops and lists the names it has seen until you choose with `vercel_project_name`. A matrix covers them all:

```yaml
strategy:
  matrix:
    include:
      - app: web
        project: my-web
      - app: docs
        project: my-docs
steps:
  - uses: RoyBkker/github-action-vercel-preview-url-poller@v2
    id: vercel
    with:
      vercel_project_name: ${{ matrix.project }}
      deployment_ready_states: READY,CANCELED

  - if: steps.vercel.outputs.deployment_state == 'READY'
    run: npm run test:e2e --workspace ${{ matrix.app }}
    env:
      BASE_URL: ${{ steps.vercel.outputs.url }}
```

When an [Ignored Build Step](https://vercel.com/docs/project-configuration/project-settings#ignored-build-step) skips a build, Vercel marks the deployment `CANCELED`. Adding that to the ready states lets the job pass, and the `if` keeps the tests from running without a build. A build that someone cancels by hand passes the same way. If a commit gets no deployment at all, the action fails at `max_timeout`.

GitHub allows the workflow token 1,000 API requests an hour per repository, and each check is one request, or two when it reads the comment. If you wait for many projects on every push, raise `polling_interval`.

## Which commit it uses

| Workflow trigger | Deployment |
| --- | --- |
| `pull_request`, `pull_request_review` | Head commit of the pull request. With a Vercel token, also the merge commit if your workflow deployed that |
| `pull_request_target` | Head commit of the pull request |
| `workflow_run` | Commit of the run that triggered it |
| `push` and everything else | `GITHUB_SHA` on the current branch or tag |
| `issue_comment` on a pull request | None. GitHub does not say which commit to use, so set `SEARCH_BRANCH_NAME` |

Two settings replace this lookup:

- `match_preview_url` waits for one exact deployment. If your workflow runs `vercel deploy` itself, pass the URL that command prints.
- The `SEARCH_BRANCH_NAME` environment variable looks at a branch: its latest commit, or with a Vercel token its newest deployment, whatever the commit.

One commit can have both a preview and a production deployment, and GitHub does not say which branch they are for. Without a Vercel token, runs on your default branch therefore wait for production, and pull requests and other branches wait for a preview. A tag takes the newest of the two.

## Inputs

| Name | Description | Default |
| --- | --- | --- |
| `vercel_project_name` | Name of the Vercel project, if the repository has several | |
| `max_timeout` | Maximum time in seconds to find the deployment and wait for it | `300` |
| `polling_interval` | Seconds between checks | `5` |
| `deployment_ready_states` | Comma-separated states that pass | `READY` |
| `deployment_error_states` | Comma-separated states that fail at once | `ERROR,CANCELED,BLOCKED` |
| `github_token` | Token that reads deployments, commit statuses and Vercel's comment | the workflow's own token |

These four are for [asking Vercel directly](#when-you-need-a-vercel-token):

| Name | Description |
| --- | --- |
| `vercel_token` | Vercel API token. Switches the lookup from GitHub to Vercel |
| `vercel_project_id` | Vercel project ID. Required with a token |
| `vercel_team_id` | Vercel team ID, for team projects |
| `match_preview_url` | URL of the deployment to wait for. Skips the commit lookup |

## Outputs

| Name | Description |
| --- | --- |
| `url` | Deployment URL, including `https://` |
| `preview_url` | The same URL without `https://` |
| `deployment_state` | Last state Vercel reported, such as `READY` |
| `branch_alias` | Branch URL without `https://`, if Vercel created one. Only with a Vercel token |

## Limits

Vercel does not build a pull request from a fork until someone on your team authorizes it. The action then fails and says so. Authorize the build and run the job again.

You may not need this action at all. Vercel can start a workflow itself through [`repository_dispatch`](https://vercel.com/docs/git/vercel-for-github#repository-dispatch-events), which costs no waiting minutes. Those runs use the workflow file on your default branch, and you report the result back to the pull request yourself. A workflow that runs on `deployment_status` already has the URL in `github.event.deployment_status.environment_url`. New Vercel projects have both events off. You turn them on under Git in the project settings.

## Moving from wait-for-vercel-preview

Replace the `uses` line and drop `token`. The `url` output has the same name.

| `patrickedqvist/wait-for-vercel-preview` | This action |
| --- | --- |
| `token: ${{ secrets.GITHUB_TOKEN }}` | not needed |
| `max_timeout`, default 60 | `max_timeout`, default 300 |
| `check_interval`, default 2 | `polling_interval`, default 5 |
| `environment` | `vercel_project_name` to choose a project |

It does not request the page itself, so `path`, `vercel_password` and `vercel_protection_bypass_header` have no equivalent. Send the bypass header from your tests, as shown under [Protected previews](#protected-previews).

## Upgrading from v1

- v1 took the newest deployment on the branch, which could be the previous commit. v2 waits for the exact commit. Set `SEARCH_BRANCH_NAME` if you want the old behaviour.
- Cancelled and blocked builds now fail at once, including builds that an Ignored Build Step skips. The v1 README suggested `deployment_ready_states: "READY,CANCELED"`. Remove `CANCELED` unless you check `deployment_state` afterwards.
- `match_preview_url` no longer falls back to another deployment.
- Workflows started by a comment on a pull request now need `SEARCH_BRANCH_NAME`. v1 used the default branch there.
- `max_timeout` and `polling_interval` must be plain numbers. v1 accepted values such as `5s`.
- `preview_url` is unchanged. The new `url` output includes `https://`.

## License

MIT, by Roy Bakker.
