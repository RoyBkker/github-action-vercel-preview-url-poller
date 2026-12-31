// Runs the bundled action as GitHub does, with api.vercel.com served locally.
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ACTION = path.join(__dirname, "../dist/index.js");
const REDIRECT = path.join(__dirname, "redirect-https.js");

const DEFAULT_INPUTS = Object.fromEntries(
  [
    ...fs
      .readFileSync(path.join(__dirname, "../action.yml"), "utf8")
      .matchAll(/^  (\w+):\n(?:    .*\n)*?    default: "(.*)"/gm),
  ].map(([, name, value]) => [name, value]),
);

function matches(deployment, query) {
  const { githubCommitSha, githubCommitRef } = deployment.meta;
  return (
    (!query.get("sha") || query.get("sha") === githubCommitSha) &&
    (!query.get("branch") || query.get("branch") === githubCommitRef)
  );
}

// Answers as GitHub's GraphQL API does for the two queries the action sends.
function answerGraphql(commits, pulls, { variables, query }, send) {
  if (`${variables.owner}/${variables.name}` !== "octo/app") {
    return send(200, {
      data: { repository: null },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve repository" }],
    });
  }
  if (query.includes("pullRequest(")) {
    const pull = pulls[variables.number];
    return send(200, {
      data: {
        repository: {
          defaultBranchRef: { name: "main" },
          pullRequest: pull?.comments ? pull : null,
        },
      },
      ...(!pull?.comments && {
        errors: [
          { type: pull?.error ?? "NOT_FOUND", message: "No pull request" },
        ],
      }),
    });
  }
  const commit = commits[variables.rev];
  const oldestFirst = !/direction:\s*DESC/.test(query);
  const object = commit && {
    status: commit.statuses ? { contexts: commit.statuses } : null,
    deployments: {
      nodes: [...(commit.deployments ?? [])].sort(
        (a, b) => (oldestFirst ? 1 : -1) * (a.createdAt - b.createdAt),
      ),
    },
  };
  send(200, {
    data: {
      repository: {
        defaultBranchRef: { name: "main" },
        object: object ?? null,
      },
    },
  });
}

/**
 * `deployments` is a list, or a function of the request number for state that
 * changes while the action waits. `respond` can take over a request.
 *
 * Passing `commits` instead runs the action without vercel_token: GitHub then
 * answers, with the statuses and deployments it has per revision. `pulls` has
 * the pull requests by number, or an `error` type to answer with.
 */
async function runAction({
  deployments,
  commits,
  pulls = {},
  respond,
  inputs,
  env,
  event,
}) {
  let requests = 0;
  const calls = [];
  const server = http.createServer((req, res) => {
    requests += 1;
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (respond?.(requests, send, res)) return;

    const { pathname, searchParams } = new URL(req.url, "http://fake");
    calls.push({ path: pathname, authorization: req.headers.authorization });
    if (commits && pathname === "/graphql") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const all =
          typeof commits === "function" ? commits(requests) : commits;
        const allPulls =
          typeof pulls === "function" ? pulls(requests) : pulls;
        answerGraphql(all, allPulls, JSON.parse(body), send);
      });
      return;
    }
    const all =
      typeof deployments === "function" ? deployments(requests) : deployments;
    if (pathname === "/v7/deployments" && all) {
      return send(200, {
        deployments: all.filter((d) => matches(d, searchParams)),
      });
    }
    const found = all?.find((d) => pathname === `/v13/deployments/${d.url}`);
    return found
      ? send(200, found)
      : send(404, { error: { message: "Deployment not found" } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vercel-action-"));
  const eventPath = path.join(dir, "event.json");
  const outputPath = path.join(dir, "output");
  fs.writeFileSync(eventPath, JSON.stringify(event ?? {}));
  fs.writeFileSync(outputPath, "");

  const allInputs = {
    ...DEFAULT_INPUTS,
    ...(commits
      ? { github_token: "gh-secret" }
      : { vercel_token: "token", vercel_project_id: "prj_1" }),
    max_timeout: "1",
    polling_interval: "0.1",
    ...inputs,
  };
  const inputEnv = Object.fromEntries(
    Object.entries(allInputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v]),
  );

  const started = Date.now();
  const child = spawn(process.execPath, ["--require", REDIRECT, ACTION], {
    env: {
      PATH: process.env.PATH,
      FAKE_API_PORT: String(server.address().port),
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
      GITHUB_REPOSITORY: "octo/app",
      GITHUB_GRAPHQL_URL: `http://127.0.0.1:${server.address().port}/graphql`,
      ...env,
      ...inputEnv,
    },
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  const seconds = (Date.now() - started) / 1000;

  const outputs = Object.fromEntries(
    [
      ...fs
        .readFileSync(outputPath, "utf8")
        .matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm),
    ].map(([, name, , value]) => [name, value]),
  );
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true });

  return { exitCode, outputs, log, requests, calls, seconds };
}

module.exports = { runAction };
