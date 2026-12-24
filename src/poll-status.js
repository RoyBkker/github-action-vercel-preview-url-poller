const core = require("@actions/core");

const MAX_REQUEST_MS = 10_000;
const MIN_REQUEST_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calls `find` until the deployment is ready, has failed, or time runs out.
 * Returns the last deployment seen, plus `failure` when it is not usable.
 */
async function waitForDeployment({
  find,
  description,
  readyStates,
  errorStates,
  maxTimeout,
  pollingInterval,
}) {
  const deadline = Date.now() + maxTimeout * 1000;
  let deployment = null;
  let lastError = null;

  for (;;) {
    const budget = Math.min(MAX_REQUEST_MS, deadline - Date.now());
    try {
      deployment =
        (await find({ timeoutMs: Math.max(MIN_REQUEST_MS, budget) })) ??
        deployment;
      lastError = null;
      core.info(
        deployment
          ? `${deployment.url} is ${deployment.state}`
          : `No deployment for ${description} yet`,
      );
    } catch (error) {
      if (!error.transient) return { deployment, failure: error.message };
      lastError = error.message;
      core.info(`${error.message}. Trying again.`);
    }

    if (readyStates.includes(deployment?.state)) return { deployment };
    if (errorStates.includes(deployment?.state)) {
      const reason = deployment.reason ? `: ${deployment.reason}` : "";
      return {
        deployment,
        failure: `Deployment ${deployment.url} is ${deployment.state}${reason}`,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const status = deployment
        ? `Deployment ${deployment.url} is still ${deployment.state}`
        : `No deployment found for ${description}`;
      return {
        deployment,
        failure: [`Timed out after ${maxTimeout} seconds`, status, lastError]
          .filter(Boolean)
          .join(". "),
      };
    }
    await sleep(Math.min(pollingInterval * 1000, remaining));
  }
}

module.exports = { waitForDeployment };
