const { runAction } = require("./fake-vercel");

let clock = 0;
function deployment(
  name,
  { environment = "Preview", state = "SUCCESS", description, login = "vercel" } = {},
) {
  clock += 1;
  return {
    environment,
    createdAt: clock,
    creator: { login },
    latestStatus: state && {
      state,
      description,
      environmentUrl: `https://${name}.vercel.app`,
    },
  };
}

function status(
  state = "SUCCESS",
  {
    context = "Vercel",
    description = "Deployment has completed",
    login = "vercel",
    id = "HeadBuild",
    secondsAgo = 60,
  } = {},
) {
  return {
    context,
    state,
    description,
    targetUrl: inspectorUrl(id),
    createdAt: new Date(Date.now() - secondsAgo * 1000).toISOString(),
    creator: { login },
  };
}

const inspectorUrl = (id) => `https://vercel.com/octo/app/${id}`;

function comment(projects, { login = "vercel" } = {}) {
  const data = Buffer.from(JSON.stringify({ projects })).toString("base64");
  return {
    author: { login },
    body: `[vc]: #c2lnbmF0dXJl+/=:${data}\nThe latest updates on your projects.`,
  };
}

const built = (id, previewUrl) => ({ inspectorUrl: inspectorUrl(id), previewUrl });
const branchUrl = "app-git-feature-octo.vercel.app";
const pull = (comments, head) => ({
  7: {
    headRefName: "feature",
    isCrossRepository: false,
    ...head,
    comments: { nodes: comments },
  },
});

const preview = deployment("preview");
const production = deployment("production", { environment: "Production" });
const ready = { statuses: [status()], deployments: [preview] };

const pullRequest = {
  event: { pull_request: { number: 7, head: { sha: "HEAD", ref: "feature" } } },
  env: { GITHUB_SHA: "MERGE", GITHUB_REF: "refs/pull/7/merge" },
};
const onDefaultBranch = { GITHUB_SHA: "MAIN", GITHUB_REF: "refs/heads/main" };

const onPullRequest = (commit, options) =>
  runAction({ ...pullRequest, commits: { HEAD: commit }, ...options });
const onPush = (commit, options) =>
  runAction({ env: onDefaultBranch, commits: { MAIN: commit }, ...options });

function expectUrl(result, name) {
  expect(result.log).not.toContain("undefined");
  expect(result.exitCode).toBe(0);
  expect(result.outputs).toEqual({
    url: `https://${name}.vercel.app`,
    preview_url: `${name}.vercel.app`,
    deployment_state: "READY",
  });
}

describe("looking up on GitHub", () => {
  test.concurrent("needs no inputs and asks only GitHub, with the workflow token", async () => {
    const result = await onPullRequest(ready);
    expectUrl(result, "preview");
    expect(result.calls).toEqual([
      { path: "/graphql", authorization: "Bearer gh-secret" },
    ]);
    expect(result.log.split("\n")[0]).toContain("what Vercel reports to GitHub");
  });

  test.concurrent("says when it uses the Vercel API instead", async () => {
    const result = await runAction({ ...pullRequest, deployments: [] });
    expect(result.log.split("\n")[0]).toContain("using the Vercel API");
    expect(result.log).not.toContain("reported anything to GitHub");
  });

  test.concurrent("waits from nothing through PENDING to READY", async () => {
    const result = await runAction({
      ...pullRequest,
      commits: (request) => ({
        HEAD: [{}, {}, { statuses: [status("PENDING")] }, ready][
          Math.min(request, 4) - 1
        ],
      }),
    });
    expectUrl(result, "preview");
    expect(result.log).toContain("No deployment for commit HEAD");
    expect(result.log).toContain("is BUILDING");
  });

  test.concurrent("waits for a redeploy of a commit that already has a deployment", async () => {
    const redeploy = deployment("redeploy");
    const result = await runAction({
      ...pullRequest,
      commits: (request) => ({
        HEAD:
          request < 3
            ? { statuses: [status("PENDING")], deployments: [preview] }
            : { statuses: [status()], deployments: [preview, redeploy] },
      }),
    });
    expectUrl(result, "redeploy");
    expect(result.requests).toBe(3);
  });

  test.concurrent("works when the repository has commit statuses turned off", async () => {
    const result = await onPullRequest({ deployments: [preview] });
    expectUrl(result, "preview");
  });

  test.concurrent("ignores statuses and deployments from other apps and users", async () => {
    const result = await onPullRequest({
      statuses: [
        status("PENDING", { context: "Vercel CI" }),
        status("FAILURE", { context: "netlify", login: "netlify" }),
        status("PENDING", { login: "somebody" }),
        status("FAILURE", { context: "Vercel – fake", login: "somebody" }),
      ],
      deployments: [
        preview,
        deployment("netlify", { login: "netlify" }),
        deployment("release", { environment: "npm – release", login: "somebody" }),
      ],
    });
    expectUrl(result, "preview");
  });

  test.concurrent("reads the branch tip for SEARCH_BRANCH_NAME", async () => {
    const result = await runAction({
      env: { ...onDefaultBranch, SEARCH_BRANCH_NAME: "feature" },
      commits: { "refs/heads/feature": ready },
    });
    expectUrl(result, "preview");
  });
});

describe("preview or production", () => {
  const both = { deployments: [preview, deployment("live", { environment: "Production" })] };

  const fromForkOnMain = {
    ...pullRequest,
    event: { pull_request: { head: { sha: "HEAD", ref: "main" } } },
  };

  test.concurrent.each([
    ["a pull request", fromForkOnMain],
    [
      "a pull request with SEARCH_BRANCH_NAME",
      { ...fromForkOnMain, env: { SEARCH_BRANCH_NAME: "main" } },
    ],
    [
      "a comment on a pull request with SEARCH_BRANCH_NAME",
      {
        env: { ...onDefaultBranch, SEARCH_BRANCH_NAME: "main" },
        event: { issue: { pull_request: {} } },
      },
    ],
    [
      "workflow_run after a pull request",
      {
        env: onDefaultBranch,
        event: {
          workflow_run: {
            event: "pull_request",
            head_sha: "HEAD",
            head_branch: "main",
          },
        },
      },
    ],
  ])("never gives %s production, even from a branch called main", async (_, run) => {
    const commits = (commit) => ({ HEAD: commit, "refs/heads/main": commit });
    expectUrl(await runAction({ ...run, commits: commits(both) }), "preview");

    const onlyProduction = await runAction({
      ...run,
      commits: commits({ deployments: [production] }),
    });
    expect(onlyProduction.exitCode).toBe(1);
    expect(onlyProduction.outputs).toEqual({ deployment_state: "BUILDING" });
  });

  test.concurrent("gives the default branch production, even over a newer preview", async () => {
    const result = await onPush({
      deployments: [production, deployment("later")],
    });
    expectUrl(result, "production");
  });

  test.concurrent("waits for production when the pushed commit already has a preview", async () => {
    const result = await runAction({
      env: onDefaultBranch,
      commits: (request) => ({
        MAIN:
          request < 3
            ? ready
            : { statuses: [status()], deployments: [preview, production] },
      }),
    });
    expectUrl(result, "production");
    expect(result.requests).toBe(3);
  });

  test.concurrent.each([
    ["the default branch", "refs/heads/main", preview, /Preview.*waits for production/],
    ["another branch", "refs/heads/staging", production, /Production.*waits for a preview/],
  ])("does not settle for the wrong kind on %s", async (_, ref, other, reason) => {
    for (const statuses of [undefined, [status()]]) {
      const result = await runAction({
        env: { GITHUB_SHA: "MAIN", GITHUB_REF: ref },
        commits: { MAIN: { statuses, deployments: [other] } },
      });
      expect(result.exitCode).toBe(1);
      expect(result.outputs).toEqual({ deployment_state: "BUILDING" });
      expect(result.log).toMatch(reason);
      expect(result.log).toContain("vercel_token");
      expect(result.log).not.toContain("undefined");
    }
  });

  test.concurrent("gives another branch its preview or custom environment", async () => {
    const result = await runAction({
      env: { GITHUB_SHA: "MAIN", GITHUB_REF: "refs/heads/staging" },
      commits: {
        MAIN: {
          deployments: [
            deployment("staging", { environment: "staging" }),
            production,
          ],
        },
      },
    });
    expectUrl(result, "staging");
  });

  test.concurrent("takes the newest deployment of a tagged commit", async () => {
    const result = await runAction({
      env: { GITHUB_SHA: "MAIN", GITHUB_REF: "refs/tags/v1" },
      commits: { MAIN: { deployments: [preview, production] } },
    });
    expectUrl(result, "production");
  });
});

describe("several Vercel projects", () => {
  const web = {
    statuses: [
      status("SUCCESS", { context: "Vercel – web" }),
      status("PENDING", { context: "Vercel – docs" }),
    ],
    deployments: [
      deployment("web", { environment: "Preview – web" }),
      deployment("docs", { environment: "Preview – docs" }),
    ],
  };

  test.concurrent("fails at once and lists the names when none is chosen", async () => {
    const result = await onPullRequest(web);
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.log).toMatch(/vercel_project_name.*web, docs/);
  });

  test.concurrent("does not assume that the only project seen so far is the only one", async () => {
    const result = await onPullRequest({
      deployments: [deployment("docs", { environment: "Preview – docs" })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.log).toMatch(/vercel_project_name.*so far: docs/);
  });

  test.concurrent("looks only at the chosen project", async () => {
    const result = await onPullRequest(web, {
      inputs: { vercel_project_name: "web" },
    });
    expectUrl(result, "web");
  });

  test.concurrent("keeps to the chosen project's production", async () => {
    const result = await onPush(
      {
        deployments: [
          deployment("web", { environment: "Production – web" }),
          deployment("docs", { environment: "Production – docs" }),
        ],
      },
      { inputs: { vercel_project_name: "web" } },
    );
    expectUrl(result, "web");
  });

  test.concurrent("does not accept a project it cannot check the name of", async () => {
    const result = await onPullRequest(ready, {
      inputs: { vercel_project_name: "docs" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.log).toContain("Remove vercel_project_name");
  });

  test.concurrent("names the projects it did see when the chosen one never shows up", async () => {
    const result = await onPullRequest(web, {
      inputs: { vercel_project_name: "wbe" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.log).toMatch(/Timed out.*wbe.*web, docs/);
    expect(result.log).not.toContain("reported anything");
  });
});

describe("without a deployment", () => {
  test.concurrent.each([
    ["FAILURE", "Authorization required to deploy.", "ERROR"],
    ["ERROR", "Deployment has failed", "ERROR"],
    ["SUCCESS", "Canceled by Ignored Build Step", "CANCELED"],
    ["SUCCESS", "Skipped - Not affected", "CANCELED"],
  ])("reads status %s (%s) as %s", async (state, description, expected) => {
    const result = await onPullRequest({
      statuses: [status(state, { description })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.log).toContain(`is ${expected}: ${description}`);
    expect(result.log).not.toContain("undefined");
    expect(result.outputs).toEqual({ deployment_state: expected });
  });

  test.concurrent("gives a deployment ten seconds to follow the status", async () => {
    const result = await onPullRequest(
      { statuses: [status("SUCCESS", { secondsAgo: 5 })] },
      { pulls: pull([comment([built("HeadBuild", branchUrl)])]) },
    );
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({ deployment_state: "BUILDING" });
    expect(result.log).toMatch(/Timed out.*still BUILDING: Vercel finished/);
    expect(result.log).not.toContain("undefined");
  });

  test.concurrent("says Vercel reported nothing when it times out empty-handed", async () => {
    const result = await onPullRequest({});
    expect(result.exitCode).toBe(1);
    expect(result.log).toMatch(
      /Timed out.*No deployment found for commit HEAD.*not reported anything to GitHub.*vercel_token/,
    );
  });
});

// The default for Vercel projects since about November 2026.
describe("when Vercel posts no deployments to GitHub", () => {
  const finished = { statuses: [status()] };
  const advice = /deployment_status Events.*vercel_token.*pull-requests: read/;

  function expectNoUrl(result, { atOnce }) {
    expect(result.exitCode).toBe(1);
    expect(result.outputs.url).toBeUndefined();
    expect(result.log).toMatch(advice);
    expect(result.log).not.toContain("undefined");
    expect(/Timed out/.test(result.log)).toBe(!atOnce);
  }

  test.concurrent("reads the URL of this build from Vercel's comment", async () => {
    const result = await onPullRequest(finished, {
      pulls: pull([
        { author: null, body: "deleted account" },
        comment([], { login: "vercel" }),
        { author: { login: "vercel" }, body: "[vc]: #x:bm90IGpzb24=" },
        comment(undefined),
        comment([
          built("OtherProject", "docs-git-feature-octo.vercel.app"),
          built("HeadBuild", branchUrl),
        ]),
      ]),
    });
    expect(result.log).not.toContain("undefined");
    expect(result.exitCode).toBe(0);
    expect(result.outputs).toEqual({
      url: `https://${branchUrl}`,
      preview_url: branchUrl,
      deployment_state: "READY",
    });
    expect(result.requests).toBe(2);
  });

  test.concurrent("waits while the comment is still about the previous push", async () => {
    const result = await onPullRequest(finished, {
      pulls: (request) =>
        pull([comment([built(request < 5 ? "Previous" : "HeadBuild", branchUrl)])]),
    });
    expect(result.exitCode).toBe(0);
    expect(result.requests).toBe(6);
  });

  test.concurrent("does not read the comment when there is a deployment", async () => {
    const result = await onPullRequest(ready, {
      pulls: pull([comment([built("HeadBuild", branchUrl)])]),
    });
    expectUrl(result, "preview");
    expect(result.requests).toBe(1);
  });

  test.concurrent("finds the chosen project in the comment", async () => {
    const result = await onPullRequest(
      {
        statuses: [
          status("SUCCESS", { context: "Vercel – web", id: "Web" }),
          status("SUCCESS", { context: "Vercel – docs", id: "Docs" }),
        ],
      },
      {
        inputs: { vercel_project_name: "docs" },
        pulls: pull([
          comment([
            built("Web", "web-git-feature-octo.vercel.app"),
            built("Docs", "docs-git-feature-octo.vercel.app"),
          ]),
        ]),
      },
    );
    expect(result.outputs.preview_url).toBe("docs-git-feature-octo.vercel.app");
  });

  test.concurrent("accepts a fork whose branch has the name of the default branch", async () => {
    const result = await onPullRequest(finished, {
      pulls: pull([comment([built("HeadBuild", branchUrl)])], {
        headRefName: "main",
        isCrossRepository: true,
      }),
    });
    expect(result.exitCode).toBe(0);
  });

  test.concurrent.each([
    ["a live domain", pull([comment([built("HeadBuild", "www.example.com")])])],
    ["a live vercel.app address", pull([comment([built("HeadBuild", "app-octo.vercel.app")])])],
    ["a live domain with -git- in it", pull([comment([built("HeadBuild", "my-git-tool.vercel.app")])])],
    ["no URL", pull([comment([built("HeadBuild", undefined)])])],
    [
      "the default branch",
      pull([comment([built("HeadBuild", "app-git-main-octo.vercel.app")])], { headRefName: "main" }),
    ],
  ])("never uses a comment with %s", async (_, pulls) => {
    expectNoUrl(await onPullRequest(finished, { pulls }), { atOnce: true });
  });

  test.concurrent.each([
    ["somebody else", pull([comment([built("HeadBuild", branchUrl)], { login: "somebody" })])],
    ["nobody", pull([])],
  ])("keeps waiting on a comment from %s", async (_, pulls) => {
    expectNoUrl(await onPullRequest(finished, { pulls }), { atOnce: false });
  });

  test.concurrent("says what to do when it may not read comments", async () => {
    const result = await onPullRequest(finished, { pulls: { 7: { error: "FORBIDDEN" } } });
    expectNoUrl(result, { atOnce: true });
  });

  test.concurrent("tries again when reading the comment fails", async () => {
    const result = await onPullRequest(finished, {
      pulls: (request) =>
        request < 3
          ? { 7: { error: "SOMETHING" } }
          : pull([comment([built("HeadBuild", branchUrl)])]),
    });
    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("Trying again");
  });

  test.concurrent.each(["main", "staging"])("fails at once on a push to %s, which has no comment", async (branch) => {
    const result = await onPush(finished, {
      env: { ...onDefaultBranch, GITHUB_REF: `refs/heads/${branch}` },
    });
    expectNoUrl(result, { atOnce: true });
    expect(result.requests).toBe(1);
  });

  test.concurrent("never gives the default branch the URL from a comment", async () => {
    const result = await runAction({
      env: onDefaultBranch,
      event: {
        workflow_run: {
          event: "push",
          head_sha: "MAIN",
          head_branch: "main",
          pull_requests: [{ number: 7 }],
        },
      },
      commits: { MAIN: finished },
      pulls: pull([comment([built("HeadBuild", branchUrl)])]),
    });
    expectNoUrl(result, { atOnce: true });
  });

  test.concurrent.each([
    [
      "workflow_run after a pull request",
      onDefaultBranch,
      {
        workflow_run: {
          event: "pull_request",
          head_sha: "HEAD",
          head_branch: "feature",
          pull_requests: [{ number: 7 }],
        },
      },
    ],
    [
      "a comment on a pull request with SEARCH_BRANCH_NAME",
      { ...onDefaultBranch, SEARCH_BRANCH_NAME: "feature" },
      { issue: { number: 7, pull_request: {} } },
    ],
  ])("also works for %s", async (_, env, event) => {
    const result = await runAction({
      env,
      event,
      commits: { HEAD: finished, "refs/heads/feature": finished },
      pulls: pull([comment([built("HeadBuild", branchUrl)])]),
    });
    expect(result.outputs.preview_url).toBe(branchUrl);
  });
});

describe("deployment states", () => {
  test.concurrent.each([
    ["Deployment has failed", 1, { deployment_state: "ERROR" }],
    [
      "Authorization required to deploy.",
      0,
      {
        deployment_state: "READY",
        url: "https://preview.vercel.app",
        preview_url: "preview.vercel.app",
      },
    ],
  ])("after an earlier success, a status of %s exits with %d", async (description, exitCode, outputs) => {
    const result = await onPullRequest({
      statuses: [status("FAILURE", { description })],
      deployments: [preview],
    });
    expect(result.exitCode).toBe(exitCode);
    expect(result.outputs).toEqual(outputs);
  });

  test.concurrent.each([
    ["FAILURE", "ERROR"],
    ["ERROR", "ERROR"],
    ["INACTIVE", "CANCELED"],
  ])("reads %s as %s", async (state, expected) => {
    const result = await onPullRequest({
      deployments: [deployment("bad", { state, description: "Why" })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.log).toContain(`bad.vercel.app is ${expected}: Why`);
    expect(result.outputs).toMatchObject({ deployment_state: expected });
  });

  test.concurrent.each(["IN_PROGRESS", "QUEUED", null])("keeps waiting on %s", async (state) => {
    const result = await onPullRequest({
      deployments: [deployment("busy", { state })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("is still BUILDING");
    expect(result.log).not.toContain("undefined");
  });

  test.concurrent("does not count a successful deployment without a URL as ready", async () => {
    const bare = deployment("bare");
    bare.latestStatus.environmentUrl = null;
    const result = await onPullRequest({ deployments: [bare] });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({ deployment_state: "BUILDING" });
    expect(result.log).not.toContain("undefined");
  });

  test.concurrent("keeps honouring deployment_ready_states", async () => {
    const result = await onPullRequest(
      { statuses: [status("SUCCESS", { description: "Canceled by Ignored Build Step" })] },
      { inputs: { deployment_ready_states: "READY,CANCELED" } },
    );
    expect(result.exitCode).toBe(0);
    expect(result.outputs).toEqual({ deployment_state: "CANCELED" });
  });
});

describe("when GitHub does not answer properly", () => {
  const answerFirst = (answer) => (request, send, res) => {
    if (request > 1) return false;
    answer(send, res);
    return true;
  };

  test.concurrent.each([
    ["HTTP 429", (send) => send(429, {})],
    ["a rate limit as HTTP 403", (send) => send(403, { message: "You have exceeded a secondary rate limit" })],
    ["a RATE_LIMITED error", (send) => send(200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] })],
    ["HTTP 502", (send) => send(502, {})],
    ["an unknown error", (send) => send(200, { errors: [{ message: "Something went wrong" }] })],
    ["a page that is not JSON", (send) => send(200, "<html>")],
    ["an empty answer", (send) => send(200, {})],
    [
      "an answer without the default branch",
      (send) =>
        send(200, {
          data: {
            repository: {
              defaultBranchRef: null,
              object: { status: null, deployments: { nodes: [deployment("early")] } },
            },
          },
        }),
    ],
    [
      "partial data with an error",
      (send) =>
        send(200, {
          data: {
            repository: {
              object: { status: { contexts: [status("FAILURE")] }, deployments: { nodes: [] } },
            },
          },
          errors: [{ message: "Timed out on deployments" }],
        }),
    ],
    [
      "an answer that breaks off",
      (_, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":');
        setTimeout(() => res.destroy(), 20);
      },
    ],
  ])("tries again after %s", async (_, answer) => {
    const result = await onPullRequest(ready, { respond: answerFirst(answer) });
    expectUrl(result, "preview");
    expect(result.log).toContain("Trying again");
  });

  test.concurrent.each([
    ["HTTP 401", (send) => send(401, { message: "Bad credentials" }), "Check github_token"],
    ["HTTP 403", (send) => send(403, { message: "Resource not accessible by integration" }), "permissions"],
    [
      "FORBIDDEN",
      (send) => send(200, { data: { repository: null }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] }),
      "permissions",
    ],
    [
      "NOT_FOUND",
      (send) => send(200, { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve repository" }] }),
      "permissions",
    ],
  ])("stops at once on %s", async (_, answer, advice) => {
    const result = await onPullRequest(ready, { respond: answerFirst(answer) });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(1);
    expect(result.log).toContain(advice);
    if (advice === "permissions") {
      expect(result.log).toContain("deployments: read");
      expect(result.log).toContain("statuses: read");
    }
    expect(result.log).not.toContain("gh-secret");
  });

  test.concurrent("stops near max_timeout when GitHub never answers, without claiming Vercel is silent", async () => {
    const result = await onPullRequest(ready, { respond: () => true });
    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("Timed out after 1 seconds");
    expect(result.log).toContain("GitHub API request failed: no answer in time");
    expect(result.log).not.toContain("reported anything");
    expect(result.log).not.toContain("gh-secret");
    expect(result.seconds).toBeLessThan(4);
  });
});

describe("inputs", () => {
  test.concurrent("match_preview_url needs vercel_token", async () => {
    const result = await onPullRequest(ready, {
      inputs: { match_preview_url: "https://preview.vercel.app" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(0);
    expect(result.log).toContain("match_preview_url needs vercel_token");
  });

  test.concurrent.each([
    ["an empty vercel_token", { vercel_token: "", vercel_project_id: "" }, /vercel_token is empty.*Dependabot.*remove vercel_token/],
    ["an empty vercel_token next to a project id", { vercel_token: "", vercel_project_id: "prj_1" }, /vercel_token is empty.*Dependabot.*vercel_project_id/],
    ["a project id without vercel_token", { vercel_project_id: "prj_1" }, /vercel_project_id needs vercel_token/],
  ])("fails on %s, as v2.0.0 did", async (_, inputs, message) => {
    const result = await onPullRequest(ready, { inputs });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(0);
    expect(result.outputs).toEqual({});
    expect(result.log).toMatch(message);
  });

  test.concurrent("points deployment_status runs to the URL they already have", async () => {
    const result = await runAction({
      env: { GITHUB_SHA: "HEAD", GITHUB_REF: "" },
      event: { deployment: { environment: "Preview" }, deployment_status: {} },
      commits: { HEAD: { deployments: [preview, production] } },
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(0);
    expect(result.outputs).toEqual({});
    expect(result.log).toContain("github.event.deployment_status.environment_url");
  });

  test.concurrent("vercel_token still needs vercel_project_id", async () => {
    const result = await runAction({
      ...pullRequest,
      deployments: [],
      inputs: { vercel_project_id: "" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toBe(0);
    expect(result.log).toContain("vercel_project_id");
  });

  test.concurrent("never logs a token", async () => {
    const github = await onPullRequest(ready);
    const vercel = await runAction({
      ...pullRequest,
      deployments: [],
      inputs: { vercel_token: "vc-secret", github_token: "gh-secret" },
    });
    expect(github.log + vercel.log).not.toMatch(/gh-secret|vc-secret/);
  });
});
