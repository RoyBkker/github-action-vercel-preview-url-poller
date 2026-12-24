const axios = require("axios");

const API_URL = "https://api.vercel.com";
const UNEXPECTED = "Vercel API sent an unexpected response";

/**
 * Works out which deployment this workflow run is about: an exact host, the
 * newest one on a branch, or the one built from a commit.
 */
function resolveTarget({ env, event, matchPreviewUrl }) {
  if (matchPreviewUrl) {
    const host = matchPreviewUrl
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
    if (!host) {
      throw new Error(`match_preview_url has no host: ${matchPreviewUrl}`);
    }
    return { host };
  }

  if (env.SEARCH_BRANCH_NAME) {
    return { branch: env.SEARCH_BRANCH_NAME };
  }

  const ref = env.GITHUB_REF || "";

  if (event.pull_request) {
    const { sha, ref: branch } = event.pull_request.head;
    // On pull_request_target GITHUB_SHA is the base branch instead.
    const mergeSha = ref.startsWith("refs/pull/") ? env.GITHUB_SHA : undefined;
    return { sha, mergeSha, branch, acceptOtherPreviews: true };
  }
  // GITHUB_SHA is the default branch here, not the commit under test.
  if (event.workflow_run) {
    const { head_sha: sha, head_branch: branch } = event.workflow_run;
    return { sha, branch };
  }

  if (event.issue?.pull_request) {
    throw new Error(
      "GitHub does not tell comment-triggered workflows which commit the pull request is on. " +
        "Set the SEARCH_BRANCH_NAME environment variable to the pull request branch.",
    );
  }

  const branch = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : undefined;
  return { sha: env.GITHUB_SHA, branch };
}

function describeTarget({ host, sha, branch }) {
  if (host) return `URL ${host}`;
  return [sha && `commit ${sha}`, branch && `branch ${branch}`]
    .filter(Boolean)
    .join(" on ");
}

function isOnBranch({ gitSource, meta }, branch) {
  return [
    gitSource?.ref,
    meta?.githubCommitRef,
    meta?.gitCommitRef,
  ].includes(branch);
}

function newest(deployments) {
  return deployments.sort((a, b) => b.createdAt - a.createdAt)[0];
}

function pickDeployment(deployments, { branch, acceptOtherPreviews }) {
  if (!branch) return newest(deployments);

  const own = newest(deployments.filter((d) => isOnBranch(d, branch)));
  if (own || !acceptOtherPreviews) return own;

  // Vercel can reuse another branch's deployment of the same commit, and
  // `vercel deploy` records HEAD when the job checked out a commit.
  return newest(
    deployments.filter(
      (d) =>
        d.target !== "production" &&
        (d.readyState === "READY" || isOnBranch(d, "HEAD")),
    ),
  );
}

function transientError(message) {
  return Object.assign(new Error(message), { transient: true });
}

/** Errors worth retrying have `transient` set. */
async function getFromVercel(path, { token, params, signal, hint }) {
  try {
    const { data } = await axios.get(`${API_URL}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      params,
      signal,
    });
    return data;
  } catch (error) {
    const status = error.response?.status;
    if (status >= 400 && status < 500 && status !== 429) {
      const reason = error.response.data?.error?.message || error.message;
      throw new Error(
        `Vercel API returned HTTP ${status}: ${reason}. Check ${hint}.`,
      );
    }
    const reason = axios.isCancel(error) ? "no answer in time" : error.message;
    throw transientError(`Vercel API request failed: ${reason}`);
  }
}

/**
 * Returns the deployment that matches the target, or null when Vercel has not
 * created one yet.
 */
async function findDeployment({ token, teamId, projectId, target, timeoutMs }) {
  const signal = AbortSignal.timeout(Math.ceil(timeoutMs));
  const get = (path, params, hint) =>
    getFromVercel(path, {
      token,
      params: { ...params, teamId: teamId || undefined },
      signal,
      hint,
    });
  const list = async (query) => {
    const data = await get(
      "/v7/deployments",
      { projectId, ...query },
      "vercel_token, vercel_project_id and vercel_team_id",
    );
    if (!Array.isArray(data?.deployments)) throw transientError(UNEXPECTED);
    return data.deployments;
  };

  let deployment;
  if (target.host) {
    deployment = await get(
      `/v13/deployments/${encodeURIComponent(target.host)}`,
      {},
      "match_preview_url, vercel_token and vercel_team_id",
    );
    if (!deployment?.readyState) throw transientError(UNEXPECTED);
  } else if (target.sha) {
    deployment = pickDeployment(await list({ sha: target.sha }), target);
    // Deploys made inside the job record the merge commit that GitHub checked
    // out, often with HEAD as the branch. No other pull request has it.
    if (!deployment && target.mergeSha) {
      deployment = newest(await list({ sha: target.mergeSha }));
    }
  } else {
    deployment = newest(await list({ branch: target.branch }));
  }
  if (!deployment) return null;

  return {
    url: deployment.url,
    state: deployment.readyState,
    reason: deployment.errorMessage,
    branchAlias: deployment.meta?.branchAlias,
  };
}

module.exports = { resolveTarget, describeTarget, findDeployment };
