const axios = require("axios");

const API_URL = "https://api.vercel.com";

/**
 * Works out which deployment this workflow run is about: an exact host, the
 * newest one on a branch, or one built from a commit in `shas`.
 */
function resolveTarget({ env, event, matchPreviewUrl }) {
  if (matchPreviewUrl) {
    return {
      host: matchPreviewUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
    };
  }

  if (env.SEARCH_BRANCH_NAME) {
    return { branch: env.SEARCH_BRANCH_NAME };
  }

  const ref = env.GITHUB_REF || "";

  if (event.pull_request) {
    const { sha, ref: branch } = event.pull_request.head;
    const shas = [sha];
    // Deploys made inside the job carry the merge commit that GitHub checked
    // out. On pull_request_target GITHUB_SHA is the base branch instead.
    if (ref.startsWith("refs/pull/")) shas.push(env.GITHUB_SHA);
    return { shas, branch, acceptOtherPreviews: true };
  }
  // GITHUB_SHA is the default branch here, not the commit under test.
  if (event.workflow_run) {
    const { head_sha: sha, head_branch: branch } = event.workflow_run;
    return { shas: [sha], branch };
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
  return { shas: [env.GITHUB_SHA], branch };
}

function describeTarget({ host, shas, branch }) {
  if (host) return `URL ${host}`;
  return [shas && `commit ${shas[0]}`, branch && `branch ${branch}`]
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

function pickDeployment(deployments, { branch, acceptOtherPreviews }) {
  const newestFirst = deployments.sort((a, b) => b.createdAt - a.createdAt);
  if (!branch) return newestFirst[0];

  const own = newestFirst.find((d) => isOnBranch(d, branch));
  if (own || !acceptOtherPreviews) return own;

  // Vercel can reuse another branch's deployment of the same commit, and
  // `vercel deploy` records the branch as HEAD inside a pull request job.
  return newestFirst.find(
    (d) => d.readyState === "READY" && d.target !== "production",
  );
}

/** Errors worth retrying have `transient` set. */
async function getFromVercel(path, { token, params, timeoutMs, hint }) {
  try {
    const { data } = await axios.get(`${API_URL}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      params,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return data;
  } catch (error) {
    const status = error.response?.status;
    if (!status || status === 429 || status >= 500) {
      const noAnswer = axios.isCancel(error) && "no answer in time";
      const reason = status ? `HTTP ${status}` : noAnswer || error.message;
      throw Object.assign(new Error(`Vercel API request failed: ${reason}`), {
        transient: true,
      });
    }
    const reason = error.response.data?.error?.message || error.message;
    throw new Error(
      `Vercel API returned HTTP ${status}: ${reason}. Check ${hint}.`,
    );
  }
}

/**
 * Returns the deployment that matches the target, or null when Vercel has not
 * created one yet.
 */
async function findDeployment({ token, teamId, projectId, target, timeoutMs }) {
  const get = (path, params, hint) =>
    getFromVercel(path, {
      token,
      params: { ...params, teamId: teamId || undefined },
      timeoutMs,
      hint,
    });
  const list = async (query) => {
    const { deployments } = await get(
      "/v7/deployments",
      { projectId, ...query },
      "vercel_token, vercel_project_id and vercel_team_id",
    );
    return deployments;
  };

  let deployment;
  if (target.host) {
    deployment = await get(
      `/v13/deployments/${encodeURIComponent(target.host)}`,
      {},
      "match_preview_url, vercel_token and vercel_team_id",
    );
  } else if (target.shas) {
    for (const sha of target.shas) {
      deployment = pickDeployment(await list({ sha }), target);
      if (deployment) break;
    }
  } else {
    deployment = pickDeployment(await list({ branch: target.branch }), {});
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
