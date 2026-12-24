const axios = require("axios");
const { transientError } = require("./retrieve-url");

const UNEXPECTED = "GitHub API sent an unexpected response";
const PERMISSIONS =
  "Add `permissions:` to the job with `contents: read`, `deployments: read` and `statuses: read`";

const QUERY = `query($owner: String!, $name: String!, $rev: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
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
  const repository = body?.data?.repository;
  // Without the default branch, a push to it could pass on a preview.
  if (!repository?.defaultBranchRef) throw transientError(UNEXPECTED);
  return repository;
}

const isFailure = (status) => ["FAILURE", "ERROR"].includes(status?.state);

/** What the commit status alone says, or null when it has no final answer. */
function fromStatus(status) {
  const reason = status?.description;
  if (isFailure(status)) return { state: "ERROR", reason };
  if (status?.state === "SUCCESS" && /cancell?ed|skipped/i.test(reason)) {
    return { state: "CANCELED", reason };
  }
  return null;
}

const waiting = (reason) => ({ state: "BUILDING", reason });
const NO_URL =
  "Vercel finished but has not reported a URL to GitHub. Setting vercel_token works in that case";

/**
 * One commit can have a preview and a production deployment, and GitHub does
 * not say which branch either belongs to. A tag fits both.
 */
function wantedKind({ pullRequest, branch }, defaultBranch) {
  if (!pullRequest && !branch) return { fits: () => true };
  if (!pullRequest && branch === defaultBranch) {
    return { kind: "production", fits: isProduction };
  }
  return { kind: "a preview", fits: (d) => !isProduction(d) };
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
  const { object: commit, defaultBranchRef } = await queryGitHub(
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
      `Vercel reports this repository by project name. Set vercel_project_name to the project to wait for. Reported so far: ${[...seenProjects].join(", ")}`,
    );
  }
  if (projectName && !projects.length && statuses.length + deployments.length) {
    throw new Error(
      `Vercel reports one project here and does not name it, so it may not be ${projectName}. Remove vercel_project_name to use it`,
    );
  }
  const isChosen = (label) => (projectOf(label) ?? "") === projectName;

  const status = statuses.find((s) => isChosen(s.context));
  // A redeploy is running, so an earlier deployment of the commit is outdated.
  if (status?.state === "PENDING") return { state: "BUILDING" };

  const candidates = deployments.filter((d) => isChosen(d.environment));
  const { kind, fits } = wantedKind(target, defaultBranchRef.name);
  const deployment = candidates.find(fits);
  if (!deployment) {
    const final = fromStatus(status);
    if (final) return final;
    if (candidates.length) {
      return waiting(
        `This commit only has a ${candidates[0].environment} deployment so far, and this run waits for ${kind}. If your Vercel branch settings differ, set vercel_token`,
      );
    }
    return status ? waiting(NO_URL) : null;
  }

  const { state, environmentUrl, description } = deployment.latestStatus ?? {};
  // Vercel posts the status first, so this deployment is from an earlier build.
  // A blocked build says nothing about a deployment that exists.
  if (
    state === "SUCCESS" &&
    isFailure(status) &&
    !/authorization/i.test(status.description)
  ) {
    return fromStatus(status);
  }
  const url = environmentUrl ? new URL(environmentUrl).host : undefined;
  if (state === "SUCCESS" && !url) return waiting(NO_URL);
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
