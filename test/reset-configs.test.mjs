import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { readJsonc } from "../scripts/lib/config-utils.mjs";
import {
  DEFAULT_FIRST_TIME_CONTRIBUTOR_COMMENT,
  DEFAULT_RESTRICTED_LABEL_COMMENT,
  DEFAULT_STICKY_LABEL_COMMENT,
} from "../scripts/lib/label-test-workflow.mjs";

const execFileAsync = promisify(execFile);
const workspaceRoot = path.resolve(import.meta.dirname, "..");
const resetConfigsScript = path.join(workspaceRoot, "scripts", "reset-configs.mjs");

test("reset-configs can reset label-test-workflow-config.jsonc", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "label-sync-reset-"));
  const configDir = path.join(workspace, "config");
  const configPath = path.join(configDir, "label-test-workflow-config.jsonc");

  try {
    await fs.mkdir(configDir);
    await fs.writeFile(
      configPath,
      JSON.stringify({
        requiredLabels: ["Bug"],
        failingLabels: ["Blocked"],
        ignoredPullRequestAuthors: ["github-actions[bot]"],
        repositoryLabels: {
          "example-org/example-repo": {
            requiredLabels: ["Repo Feature"],
            failingLabels: ["Repo Blocked"],
          },
        },
        protectedLabelApprovals: [
          { label: "Affects Balance", approver: "UltraProdigy" },
        ],
        workflowDistribution: {
          whitelist: ["example-repo"],
          blacklist: ["other-repo"],
        },
      }),
      "utf8",
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [resetConfigsScript],
      {
        cwd: workspace,
        env: {
          ...process.env,
          RESET_LABEL_TEST_WORKFLOW_CONFIG: "true",
        },
      },
    );

    const resetConfig = await readJsonc(configPath);

    assert.match(stdout, /Reset config\/label-test-workflow-config\.jsonc/);
    assert.deepEqual(resetConfig, {
      requiredLabels: [],
      failingLabels: [],
      ignoredPullRequestAuthors: [],
      repositoryLabels: {},
      protectedLabelApprovals: [],
      pathLabels: [],
      stickyLabels: [],
      firstTimeContributorComment: false,
      firstTimeContributorCommentText: DEFAULT_FIRST_TIME_CONTRIBUTOR_COMMENT,
      stickyLabelComment: false,
      stickyLabelCommentText: DEFAULT_STICKY_LABEL_COMMENT,
      restrictedLabels: [],
      restrictedLabelComment: false,
      restrictedLabelCommentText: DEFAULT_RESTRICTED_LABEL_COMMENT,
      reviewRequests: [],
      workflowDistribution: {
        filterMode: "whitelist",
        whitelist: [],
        blacklist: [],
        customProperties: {
          logic: "AND",
          rules: [],
        },
      },
    });
  } finally {
    await fs.rm(workspace, { force: true, recursive: true });
  }
});

test("reset-configs restores automatic sync defaults in repository-filter.jsonc", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "label-sync-reset-"));
  const configDir = path.join(workspace, "config");
  const configPath = path.join(configDir, "repository-filter.jsonc");

  try {
    await fs.mkdir(configDir);
    await fs.writeFile(
      configPath,
      JSON.stringify({
        filterMode: "blacklist",
        automaticSync: {
          enabled: true,
          deleteMissing: true,
          deleteGithubDefaultLabels: false,
          labelReplacements: "bug=Bug Fix",
        },
        whitelist: ["example-repo"],
        blacklist: ["other-repo"],
      }),
      "utf8",
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [resetConfigsScript],
      {
        cwd: workspace,
        env: {
          ...process.env,
          RESET_REPOSITORY_FILTER: "true",
        },
      },
    );

    const resetConfig = await readJsonc(configPath);

    assert.match(stdout, /Reset config\/repository-filter\.jsonc/);
    assert.deepEqual(resetConfig, {
      filterMode: "whitelist",
      automaticSync: {
        enabled: false,
        deleteMissing: false,
        deleteGithubDefaultLabels: true,
        labelReplacements: "",
      },
      whitelist: [],
      blacklist: [],
      customProperties: {
        logic: "AND",
        rules: [],
      },
    });
  } finally {
    await fs.rm(workspace, { force: true, recursive: true });
  }
});
