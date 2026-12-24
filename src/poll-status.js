const core = require("@actions/core");

const MAX_REQUEST_MS = 10_000;
const MIN_REQUEST_MS = 1_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const because = ({ reason }) => (reason ? `: ${reason}` : "");

/**
 * Calls `find` until the deployment is ready, has failed, or time runs out.
 * Returns the last deployment seen, plus `failure` when it is not usable.
 * `explainNothingFound` adds to the timeout message when `find` only ever
 * answered that there is nothing.
 */
async function waitForDeployment({
  find,
  explainNothingFound,
  description,
  readyStates,
  errorStates,
  maxTimeout,
  pollingInterval,
}) {
  const deadline = Date.now() + maxTimeout * 1000;
  let deployment = null;
  let lastError = null;
  let answered = false;
  const name = ({ url }) =>
    url ? `Deployment ${url}` : `The deployment of ${description}`;

  for (;;) {
    const budget = Math.min(MAX_REQUEST_MS, deadline - Date.now());
    try {
      deployment =
        (await find({ timeoutMs: Math.max(MIN_REQUEST_MS, budget) })) ??
        deployment;
      lastError = null;
      answered = true;
      core.info(
        deployment
          ? `${deployment.url ?? name(deployment)} is ${deployment.state}`
          : `No deployment for ${description} yet`,
      );
    } catch (error) {
      if (!error.transient) return { deployment, failure: error.message };
      lastError = error.message;
      core.info(`${error.message}. Trying again.`);
    }

    if (readyStates.includes(deployment?.state)) return { deployment };
    if (errorStates.includes(deployment?.state)) {
      return {
        deployment,
        failure: `${name(deployment)} is ${deployment.state}${because(deployment)}`,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const status = deployment
        ? `${name(deployment)} is still ${deployment.state}${because(deployment)}`
        : `No deployment found for ${description}`;
      const hint = !deployment && answered && explainNothingFound?.();
      return {
        deployment,
        failure: [
          `Timed out after ${maxTimeout} seconds`,
          status,
          hint,
          lastError,
        ]
          .filter(Boolean)
          .join(". "),
      };
    }
    await sleep(Math.min(pollingInterval * 1000, remaining));
  }
}

module.exports = { waitForDeployment };
