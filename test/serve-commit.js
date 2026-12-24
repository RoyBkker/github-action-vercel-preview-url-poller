// Stands in for Vercel in CI: knows only the previous commit at first, then
// builds and finishes the commit in SHA.
const http = require("http");

const { SHA, BRANCH, FAKE_API_PORT } = process.env;
const deployment = (name, sha, readyState, createdAt) => ({
  url: `${name}.vercel.app`,
  readyState,
  createdAt,
  meta: { githubCommitSha: sha, githubCommitRef: BRANCH },
});

let requests = 0;
http
  .createServer((req, res) => {
    requests += 1;
    const all = [deployment("previous-commit", "previous", "READY", 1)];
    if (requests > 3) {
      const state = requests > 5 ? "READY" : "BUILDING";
      all.push(deployment("this-commit", SHA, state, 2));
    }
    const sha = new URL(req.url, "http://fake").searchParams.get("sha");
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        deployments: all.filter((d) => !sha || d.meta.githubCommitSha === sha),
      }),
    );
  })
  .listen(FAKE_API_PORT, "127.0.0.1");
