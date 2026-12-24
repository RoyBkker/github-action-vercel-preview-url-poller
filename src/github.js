const axios = require("axios");
const { transientError } = require("./retrieve-url");

const UNEXPECTED = "GitHub API sent an unexpected response";
const PERMISSIONS =
  "Add `permissions:` to the job with `contents: read`, `deployments: read` and `statuses: read`";

const QUERY = `query($owner: String!, $name: String!, $rev: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $rev) {
      ... on Commit {
        status { contexts { context state description creator { login } } }
        deployments(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes { environment creator { login } latestStatus { state environmentUrl description } }
        }
      }
    }
  }
}`;

const DEPLOYMENT_STATES = {
  SUCCESS: "READY",
  FAILURE: "ERROR",
  ERROR: "ERROR",
  INACTIVE: "CANCELED",
};

const fromVercel = ({ creator }) => creator?.login === "vercel";

// "Vercel – web" and "Preview – web" belong to the project "web".
const projectOf = (label) => label.split(" – ")[1];
const isProduction = ({ environment }) =>
  environment.split(" – ")[0] === "Production";

/** Errors worth retrying have `transient` set. */
async function queryGitHub(token, variables, signal) {
  let body;
  try {
    ({ data: body } = await axios.post(
      process.env.GITHUB_GRAPHQL_URL,
      { query: QUERY, variables },
      { headers: { Authorization: `Bearer ${token}` }, signal },
    ));
  } catch (error) {
    const status = error.response?.status;
    const message = error.response?.data?.message || error.message;
    const rateLimited =
      status === 429 || (status === 403 && /rate limit/i.test(message));
    if (status >= 400 && status < 500 && !rateLimited) {
      const advice = status === 403 ? PERMISSIONS : "Check github_token";
      throw new Error(
        `GitHub API returned HTTP ${status}: ${message}. ${advice}.`,
      );
    }
    const reason = axios.isCancel(error) ? "no answer in time" : message;
    throw transientError(`GitHub API request failed: ${reason}`);
  }

  if (body?.errors) {
    const denied = body.errors.find(({ type }) =>
      ["FORBIDDEN", "NOT_FOUND"].includes(type),
    );
    if (denied) {
      throw new Error(`GitHub API: ${denied.message}. ${PERMISSIONS}.`);
    }
    throw transientError(`GitHub API: ${body.errors[0].message}`);
  }
  if (!body?.data?.repository) throw transientError(UNEXPECTED);
  return body.data.repository.object;
}

/** What the commit status alone says, for a deployment GitHub does not have. */
function fromStatus({ state, description }) {
  if (state === "FAILURE" || state === "ERROR") {
    return { state: "ERROR", reason: description };
  }
  if (state === "SUCCESS" && /cancell?ed|skipped/i.test(description)) {
    return { state: "CANCELED", reason: description };
  }
  return noUrl();
}

function noUrl() {
  return {
    state: "BUILDING",
    reason:
      "Vercel finished but has not reported a URL to GitHub. Setting vercel_token works in that case",
  };
}

/**
 * Same contract as findDeployment in retrieve-url.js, answered from the commit
 * statuses and deployments that Vercel writes to GitHub. Every project name
 * Vercel reports is added to `seenProjects`.
 */
async function findDeployment({
  token,
  target,
  projectName,
  seenProjects,
  timeoutMs,
}) {
  const [owner, name] = process.env.GITHUB_REPOSITORY.split("/");
  const rev = target.sha || `refs/heads/${target.branch}`;
  const commit = await queryGitHub(
    token,
    { owner, name, rev },
    AbortSignal.timeout(Math.ceil(timeoutMs)),
  );
  if (!commit) return null;

  const statuses = (commit.status?.contexts ?? []).filter(
    (status) => fromVercel(status) && /^Vercel($| – )/.test(status.context),
  );
  const deployments = commit.deployments.nodes.filter(fromVercel);

  const projects = [
    ...statuses.map((status) => projectOf(status.context)),
    ...deployments.map((d) => projectOf(d.environment)),
  ].filter(Boolean);
  projects.forEach((project) => seenProjects.add(project));
  if (projects.length && !projectName) {
    throw new Error(
      `Vercel reports this repository by project name. Set vercel_project_name to one of: ${[...seenProjects].join(", ")}`,
    );
  }
  const isChosen = (label) =>
    !projects.length || projectOf(label) === projectName;

  const status = statuses.find((s) => isChosen(s.context));
  // A redeploy is running, so an earlier deployment of the commit is outdated.
  if (status?.state === "PENDING") return { state: "BUILDING" };

  const candidates = deployments.filter((d) => isChosen(d.environment));
  const deployment = target.pullRequest
    ? candidates.find((d) => !isProduction(d))
    : (candidates.find(isProduction) ?? candidates[0]);
  if (!deployment) return status ? fromStatus(status) : null;

  const { state, environmentUrl, description } = deployment.latestStatus ?? {};
  const url = environmentUrl ? new URL(environmentUrl).host : undefined;
  if (state === "SUCCESS" && !url) return noUrl();
  return {
    url,
    state: DEPLOYMENT_STATES[state] ?? "BUILDING",
    reason: description,
  };
}

/** Why a lookup that GitHub did answer still found nothing. */
function explainNothingFound(projectName, seenProjects) {
  if (projectName && seenProjects.size) {
    return `Nothing for vercel_project_name ${projectName}. Vercel reported these projects: ${[...seenProjects].join(", ")}`;
  }
  return "Vercel has not reported anything to GitHub for it. Check that the job has `deployments: read` and `statuses: read`. A project that is deployed another way needs vercel_token";
}

module.exports = { findDeployment, explainNothingFound };
