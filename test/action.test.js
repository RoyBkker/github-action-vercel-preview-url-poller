const { runAction } = require("./fake-vercel");

let clock = 0;
function deployment(name, { sha, branch = "feature", state = "READY", ...rest }) {
  clock += 1;
  return {
    uid: `dpl_${name}`,
    url: `${name}.vercel.app`,
    readyState: state,
    createdAt: clock,
    meta: { githubCommitSha: sha, githubCommitRef: branch },
    ...rest,
  };
}

const oldPreview = deployment("old", { sha: "OLD" });
const preview = deployment("new", { sha: "HEAD" });
const production = deployment("prod", { sha: "MAIN", branch: "main" });

const head = { sha: "HEAD", ref: "feature" };
const pullRequest = {
  event: { pull_request: { head } },
  env: {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_SHA: "MERGE",
    GITHUB_REF: "refs/pull/7/merge",
    GITHUB_HEAD_REF: "feature",
  },
};
const onDefaultBranch = { GITHUB_SHA: "MAIN", GITHUB_REF: "refs/heads/main" };

describe("choosing the deployment", () => {
  test.concurrent("waits for the pushed commit instead of returning the previous preview", async () => {
    const result = await runAction({
      ...pullRequest,
      deployments: (request) =>
        request < 3 ? [oldPreview] : [oldPreview, preview],
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputs).toMatchObject({
      url: "https://new.vercel.app",
      preview_url: "new.vercel.app",
      deployment_state: "READY",
    });
  });

  test.concurrent("never settles for the previous preview", async () => {
    const result = await runAction({
      ...pullRequest,
      deployments: [oldPreview],
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.log).toContain("commit HEAD on branch feature");
  });

  test.concurrent("ignores the same commit deployed from another branch", async () => {
    const sameCommitOnMain = deployment("main", { sha: "HEAD", branch: "main" });
    const result = await runAction({
      ...pullRequest,
      deployments: [preview, sameCommitOnMain],
    });
    expect(result.outputs.url).toBe("https://new.vercel.app");
  });

  test.concurrent("takes the newest deployment of a redeployed commit", async () => {
    const redeploy = deployment("redeploy", { sha: "HEAD" });
    const result = await runAction({
      ...pullRequest,
      deployments: [preview, redeploy],
    });
    expect(result.outputs.url).toBe("https://redeploy.vercel.app");
  });

  test.concurrent.each([
    ["vercel-action v25, which records the merge commit", "feature"],
    ["a plain vercel deploy, which records the branch as HEAD", "HEAD"],
  ])("finds a preview deployed in the job by %s", async (_, branch) => {
    const inJob = deployment("injob", { sha: "MERGE", branch });
    const result = await runAction({
      ...pullRequest,
      deployments: [oldPreview, inJob],
    });
    expect(result.outputs.url).toBe("https://injob.vercel.app");
  });

  test.concurrent("accepts a preview that Vercel reused from another branch", async () => {
    const reused = deployment("reused", { sha: "HEAD", branch: "other" });
    const live = deployment("live", {
      sha: "HEAD",
      branch: "main",
      target: "production",
    });
    const result = await runAction({
      ...pullRequest,
      deployments: [reused, live],
    });
    expect(result.outputs.url).toBe("https://reused.vercel.app");
  });

  test.concurrent("ignores a cancelled build of the same commit on another branch", async () => {
    const cancelled = deployment("cancelled", {
      sha: "HEAD",
      branch: "other",
      state: "CANCELED",
    });
    const result = await runAction({
      ...pullRequest,
      deployments: (request) =>
        request < 4 ? [cancelled] : [cancelled, preview],
    });
    expect(result.outputs.url).toBe("https://new.vercel.app");
  });

  test.concurrent("does not test the base branch on pull_request_target", async () => {
    const basePreview = deployment("base", { sha: "BASE", branch: "develop" });
    const result = await runAction({
      ...pullRequest,
      env: { GITHUB_SHA: "BASE", GITHUB_REF: "refs/heads/develop" },
      deployments: [basePreview],
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({});
  });

  test.concurrent("waits for production on push when the commit already has a preview", async () => {
    const merged = deployment("merged", { sha: "MAIN", branch: "feature" });
    const result = await runAction({
      env: onDefaultBranch,
      deployments: (request) =>
        request < 3 ? [merged] : [merged, production],
    });
    expect(result.outputs.url).toBe("https://prod.vercel.app");
  });

  test.concurrent("uses the pushed commit on push", async () => {
    const result = await runAction({
      env: onDefaultBranch,
      deployments: [production, preview],
    });
    expect(result.outputs.url).toBe("https://prod.vercel.app");
  });

  test.concurrent("uses only the commit on a tag", async () => {
    const result = await runAction({
      env: { GITHUB_SHA: "MAIN", GITHUB_REF: "refs/tags/v1.0.0" },
      deployments: [production, preview],
    });
    expect(result.outputs.url).toBe("https://prod.vercel.app");
  });

  test.concurrent("uses the commit that triggered workflow_run, not the default branch", async () => {
    const result = await runAction({
      env: onDefaultBranch,
      event: { workflow_run: { head_sha: "HEAD", head_branch: "feature" } },
      deployments: [preview, production],
    });
    expect(result.outputs.url).toBe("https://new.vercel.app");
  });

  test.concurrent("refuses to guess when a pull request comment starts the run", async () => {
    const result = await runAction({
      env: onDefaultBranch,
      event: { issue: { pull_request: {} } },
      deployments: [preview, production],
    });
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("SEARCH_BRANCH_NAME");
    expect(result.requests).toBe(0);
  });

  test.concurrent("SEARCH_BRANCH_NAME takes the newest deployment on that branch", async () => {
    const result = await runAction({
      env: { ...onDefaultBranch, SEARCH_BRANCH_NAME: "feature" },
      deployments: [oldPreview, preview, production],
    });
    expect(result.outputs.url).toBe("https://new.vercel.app");
  });

  test.concurrent("match_preview_url takes that deployment over the commit's own", async () => {
    const fromCli = deployment("cli", { sha: "OTHER", branch: "HEAD" });
    const result = await runAction({
      ...pullRequest,
      inputs: { match_preview_url: "https://cli.vercel.app/" },
      deployments: [fromCli, preview],
    });
    expect(result.outputs.url).toBe("https://cli.vercel.app");
  });

  test.concurrent("match_preview_url fails at once when Vercel does not know the URL", async () => {
    const result = await runAction({
      ...pullRequest,
      inputs: { match_preview_url: "https://missing.vercel.app" },
      deployments: [preview],
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.requests).toBe(1);
    expect(result.log).toContain("Check match_preview_url");
  });
});

describe("bad input and answers", () => {
  test.concurrent.each(["https://", "/"])("rejects match_preview_url %s, which has no host", async (url) => {
    const result = await runAction({
      ...pullRequest,
      inputs: { match_preview_url: url },
      deployments: [preview, production],
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.requests).toBe(0);
    expect(result.log).toContain("match_preview_url has no host");
  });

  test.concurrent.each([
    ["the commit", {}],
    ["match_preview_url", { match_preview_url: "new.vercel.app" }],
  ])("retries an answer it cannot read when looking up %s", async (_, inputs) => {
    const result = await runAction({
      ...pullRequest,
      inputs,
      deployments: [preview],
      respond: (request, send) => {
        if (request > 1) return false;
        send(200, "<html>");
        return true;
      },
    });
    expect(result.outputs.url).toBe("https://new.vercel.app");
    expect(result.log).toContain("unexpected response");
  });
});

describe("waiting", () => {
  test.concurrent("waits while the deployment builds", async () => {
    const building = { ...preview, readyState: "BUILDING" };
    const result = await runAction({
      ...pullRequest,
      deployments: (request) => [request < 3 ? building : preview],
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputs.deployment_state).toBe("READY");
  });

  test.concurrent.each(["ERROR", "CANCELED", "BLOCKED"])(
    "fails on the first %s and says why",
    async (state) => {
      const failed = deployment("bad", {
        sha: "HEAD",
        state,
        errorMessage: "Reason from Vercel",
      });
      const result = await runAction({
        ...pullRequest,
        deployments: [failed],
      });
      expect(result.exitCode).toBe(1);
      expect(result.requests).toBe(1);
      expect(result.log).toContain(`${state}: Reason from Vercel`);
      expect(result.outputs.deployment_state).toBe(state);
    },
  );

  test.concurrent("can pass on a skipped build so later steps check the state", async () => {
    const skipped = deployment("skip", { sha: "HEAD", state: "CANCELED" });
    const result = await runAction({
      ...pullRequest,
      inputs: { deployment_ready_states: "READY, CANCELED" },
      deployments: [skipped],
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputs.deployment_state).toBe("CANCELED");
  });

  test.concurrent.each([429, 502])("retries after HTTP %i", async (status) => {
    const result = await runAction({
      ...pullRequest,
      deployments: [preview],
      respond: (request, send) => {
        if (request > 1) return false;
        send(status, {});
        return true;
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputs.url).toBe("https://new.vercel.app");
  });

  test.concurrent("retries an answer that breaks off halfway", async () => {
    const result = await runAction({
      ...pullRequest,
      deployments: [preview],
      respond: (request, send, res) => {
        if (request > 1) return false;
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"deployments":[');
        setTimeout(() => res.destroy(), 20);
        return true;
      },
    });
    expect(result.outputs.url).toBe("https://new.vercel.app");
    expect(result.log).toContain("Trying again");
    expect(result.log).not.toContain("HTTP 200");
  });

  test.concurrent("stops at once when Vercel rejects the token", async () => {
    const result = await runAction({
      ...pullRequest,
      deployments: [preview],
      respond: (_, send) => {
        send(403, { error: { message: "Not authorized" } });
        return true;
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.log).toContain("Not authorized");
  });

  test.concurrent("stops near max_timeout when Vercel never answers", async () => {
    const result = await runAction({
      ...pullRequest,
      deployments: [preview],
      respond: () => true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("Timed out after 1 seconds");
    expect(result.log).toContain("no answer in time");
    expect(result.seconds).toBeLessThan(4);
  });

  test.concurrent("gives both lookups of a pull request one time limit", async () => {
    const inJob = deployment("late", { sha: "MERGE" });
    const result = await runAction({
      ...pullRequest,
      respond: (request, send) => {
        const deployments = request % 2 ? [] : [inJob];
        setTimeout(() => send(200, { deployments }), 700);
        return true;
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({});
  });

  test.concurrent.each([
    ["merge commit", "MERGE"],
    ["head commit", "HEAD"],
  ])("reports a failed deployment made in the job from the %s", async (_, sha) => {
    const failed = deployment("failed", {
      sha,
      branch: "HEAD",
      state: "ERROR",
    });
    const result = await runAction({ ...pullRequest, deployments: [failed] });
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("failed.vercel.app is ERROR");
  });

  test.concurrent("accepts a max_timeout with decimals", async () => {
    const result = await runAction({
      ...pullRequest,
      inputs: { max_timeout: "1.0005" },
      deployments: [preview],
    });
    expect(result.exitCode).toBe(0);
    expect(result.log).not.toContain("out of range");
  });

  test.concurrent("does not sleep past max_timeout", async () => {
    const result = await runAction({
      ...pullRequest,
      inputs: { polling_interval: "30" },
      deployments: [],
    });
    expect(result.exitCode).toBe(1);
    expect(result.seconds).toBeLessThan(4);
  });

  test.concurrent("rejects an interval that is not a number", async () => {
    const result = await runAction({
      ...pullRequest,
      inputs: { polling_interval: "5s" },
      deployments: [preview],
    });
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("polling_interval");
    expect(result.requests).toBe(0);
  });
});
