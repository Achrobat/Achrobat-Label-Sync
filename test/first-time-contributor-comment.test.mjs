import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isFirstTimeContributor } from "../scripts/lib/label-test-workflow.mjs";

const script = fileURLToPath(new URL("../scripts/check-pr-label-policy.mjs", import.meta.url));

// Runs the real script against a fake GitHub API and returns the comments it posted.
async function runLabelTest({
  association = "NONE",
  userType = "User",
  labels = [],
  action = "opened",
  attempt = "1",
  enabled = true,
  membership = null,
  commentStatus = 201,
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "label-test-"));

  try {
    await mkdir(path.join(directory, "config"));
    await writeFile(path.join(directory, "config", "properties.jsonc"), JSON.stringify({ organization: "example" }));
    await writeFile(path.join(directory, "config", "label-test-workflow-config.jsonc"), JSON.stringify({
      requiredLabels: ["Bug"],
      firstTimeContributorComment: enabled,
      firstTimeContributorCommentText: "Welcome!",
    }));
    const issue = { user: { login: "newbie", type: userType }, author_association: association, labels };
    const mock = path.join(directory, "mock.mjs");
    await writeFile(mock, `
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
      globalThis.fetch = async (url, { method, body }) => {
        const { pathname } = new URL(url);
        if (method === "POST" && pathname === "/repos/example/mod/issues/7/comments") {
          console.log("POSTED " + JSON.parse(body).body);
          return json({}, ${commentStatus});
        }
        if (pathname === "/repos/example/mod/issues/7") return json(${JSON.stringify(issue)});
        if (pathname === "/repos/example/mod/pulls/7/reviews") return json([]);
        if (pathname === "/orgs/example/memberships/newbie") {
          const membership = ${JSON.stringify(membership)};
          return membership ? json(membership) : json({}, 404);
        }
        throw new Error("Unexpected request: " + method + " " + pathname);
      };
    `);
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(mock).href, script], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        LABEL_SYNC_TOKEN: "token",
        TARGET_REPOSITORY: "example/mod",
        PULL_REQUEST_NUMBER: "7",
        LABEL_EVENT_ACTION: action,
        GITHUB_RUN_ATTEMPT: attempt,
      },
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      comments: result.stdout.split("\n").filter((line) => line.startsWith("POSTED ")).map((line) => line.slice(7)),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("isFirstTimeContributor accepts new authors and rejects established ones and bots", () => {
  for (const association of ["NONE", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR"]) {
    assert.equal(isFirstTimeContributor({ author_association: association, user: { type: "User" } }), true);
  }

  for (const association of ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", undefined]) {
    assert.equal(isFirstTimeContributor({ author_association: association, user: { type: "User" } }), false);
  }

  assert.equal(isFirstTimeContributor({ author_association: "NONE", user: { type: "Bot" } }), false);
});

test("Label Test comments when a first-time contributor opens an unlabeled PR, and still fails", async () => {
  const result = await runLabelTest();
  assert.deepEqual(result.comments, ["Welcome!"], result.output);
  assert.equal(result.status, 1);
  assert.match(result.output, /PR must have at least one required label/);
});

test("Label Test does not comment when the first-time contributor comment does not apply", async () => {
  const cases = {
    "turned off": { enabled: false },
    "already labeled": { labels: [{ name: "Bug" }] },
    "later push": { action: "synchronize" },
    rerun: { attempt: "2" },
    "past contributor": { association: "CONTRIBUTOR" },
    bot: { userType: "Bot" },
    "private organization member": { membership: { state: "active" } },
  };

  for (const [name, options] of Object.entries(cases)) {
    const result = await runLabelTest(options);
    assert.deepEqual(result.comments, [], name);
    assert.equal(result.status, name === "already labeled" ? 0 : 1, `${name}: ${result.output}`);
    assert.doesNotMatch(result.output, /comment failed|Unexpected request/, name);
  }
});

test("Label Test reports a failed first-time contributor comment as a warning only", async () => {
  const result = await runLabelTest({ commentStatus: 403 });
  assert.match(result.output, /::warning title=First-time contributor comment failed::/);
  assert.match(result.output, /PR must have at least one required label/);
  assert.equal(result.status, 1);
});
