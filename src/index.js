const fs = require("fs");
const core = require("@actions/core");
const {
  resolveTarget,
  describeTarget,
  findDeployment,
} = require("./retrieve-url");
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

async function run() {
  try {
    const token = core.getInput("vercel_token", { required: true });
    const projectId = core.getInput("vercel_project_id", { required: true });
    const teamId = core.getInput("vercel_team_id");

    const target = resolveTarget({
      env: process.env,
      event: readEvent(),
      matchPreviewUrl: core.getInput("match_preview_url"),
    });
    const description = describeTarget(target);
    core.info(`Waiting for the Vercel deployment of ${description}`);

    const { deployment, failure } = await waitForDeployment({
      find: ({ timeoutMs }) =>
        findDeployment({ token, teamId, projectId, target, timeoutMs }),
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
