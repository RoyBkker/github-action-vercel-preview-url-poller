const fs = require("fs");
const core = require("@actions/core");
const {
  resolveTarget,
  describeTarget,
  findDeployment,
} = require("./retrieve-url");
const github = require("./github");
const { waitForDeployment } = require("./poll-status");

function getPositiveNumber(name) {
  const value = Number(core.getInput(name));
  if (!(value > 0)) throw new Error(`${name} must be a number above 0`);
  return value;
}

function getStates(name) {
  return core
    .getInput(name)
    .split(",")
    .map((state) => state.trim())
    .filter(Boolean);
}

function readEvent() {
  const path = process.env.GITHUB_EVENT_PATH;
  return path ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
}

// Wider than target.pullRequest, which SEARCH_BRANCH_NAME and workflow_run drop.
function isForPullRequest(event) {
  return Boolean(
    event.pull_request ||
      event.issue?.pull_request ||
      event.workflow_run?.event?.startsWith("pull_request"),
  );
}

function vercelLookup(token, target) {
  const projectId = core.getInput("vercel_project_id", { required: true });
  const teamId = core.getInput("vercel_team_id");
  return {
    source: "the Vercel API",
    find: ({ timeoutMs }) =>
      findDeployment({ token, teamId, projectId, target, timeoutMs }),
  };
}

function githubLookup(target, event) {
  if (target.host) throw new Error("match_preview_url needs vercel_token");
  if (core.getInput("vercel_project_id")) {
    throw new Error(
      "vercel_token is empty. GitHub does not pass secrets to pull requests from forks or Dependabot. " +
        "To read what Vercel reports to GitHub instead, remove vercel_project_id",
    );
  }
  const token = core.getInput("github_token", { required: true });
  const projectName = core.getInput("vercel_project_name");
  const seenProjects = new Set();
  const pullRequest = isForPullRequest(event);
  return {
    source: "what Vercel reports to GitHub",
    find: ({ timeoutMs }) =>
      github.findDeployment({
        token,
        target: { ...target, pullRequest },
        projectName,
        seenProjects,
        timeoutMs,
      }),
    explainNothingFound: () =>
      github.explainNothingFound(projectName, seenProjects),
  };
}

async function run() {
  try {
    const event = readEvent();
    const target = resolveTarget({
      env: process.env,
      event,
      matchPreviewUrl: core.getInput("match_preview_url"),
    });
    const vercelToken = core.getInput("vercel_token");
    const { source, find, explainNothingFound } = vercelToken
      ? vercelLookup(vercelToken, target)
      : githubLookup(target, event);
    const description = describeTarget(target);
    core.info(
      `Waiting for the Vercel deployment of ${description}, using ${source}`,
    );

    const { deployment, failure } = await waitForDeployment({
      find,
      explainNothingFound,
      description,
      readyStates: getStates("deployment_ready_states"),
      errorStates: getStates("deployment_error_states"),
      maxTimeout: getPositiveNumber("max_timeout"),
      pollingInterval: getPositiveNumber("polling_interval"),
    });

    if (deployment) {
      core.setOutput("deployment_state", deployment.state);
      if (deployment.url) {
        core.setOutput("url", `https://${deployment.url}`);
        core.setOutput("preview_url", deployment.url);
      }
      if (deployment.branchAlias) {
        core.setOutput("branch_alias", deployment.branchAlias);
      }
    }
    if (failure) core.setFailed(failure);
  } catch (error) {
    core.setFailed(error.message);
  }
}

run();
