import path from "node:path";
import { pathToFileURL } from "node:url";
import { assert, normalizeName, readJsonc } from "./lib/config-utils.mjs";
import { validateLabelTestWorkflowConfig, validateProperties } from "./lib/config-validation.mjs";
import {
  buildRestrictedLabelComment,
  buildStickyLabelComment,
  describeReviewer,
  evaluatePrLabelTest,
  findPathLabelsToAdd,
  findRestrictedLabelsToRemove,
  findStickyLabelsToRestore,
  formatRestrictedRemoval,
  formatReviewRequest,
  formatReviewWithdrawal,
  formatStickyRestoration,
  isFirstTimeContributor,
  isIgnoredPullRequestAuthor,
  planReviewRequests,
  PULL_REQUEST_FILES_LIMIT,
} from "./lib/label-test-workflow.mjs";

const workspaceRoot = process.cwd();
const propertiesPath = path.join(workspaceRoot, "config", "properties.jsonc");
const validateOnly = process.argv.includes("--validate-only");

async function githubRequest(token, method, apiPath, body, { allowNotFound = false } = {}) {
  const response = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "label-sync-pr-label-test",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (allowNotFound && response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const message = await response.text();
    const error = new Error(`${method} ${apiPath} failed with ${response.status}: ${message}`);
    error.status = response.status;
    throw error;
  }

  if (response.status === 204) {
    return null;
  }

  return response.json();
}

async function getAllPages(token, apiPath) {
  const results = [];
  let page = 1;

  while (true) {
    const separator = apiPath.includes("?") ? "&" : "?";
    const batch = await githubRequest(token, "GET", `${apiPath}${separator}per_page=100&page=${page}`);
    results.push(...batch);

    if (batch.length < 100) {
      return results;
    }

    page += 1;
  }
}

async function getPullRequestIssue(token, repository, pullRequestNumber) {
  return githubRequest(token, "GET", `/repos/${repository}/issues/${pullRequestNumber}`);
}

async function getPullRequestIssueEvents(token, repository, pullRequestNumber) {
  return getAllPages(token, `/repos/${repository}/issues/${pullRequestNumber}/events`);
}

async function addPullRequestLabels(token, repository, pullRequestNumber, labels) {
  return githubRequest(token, "POST", `/repos/${repository}/issues/${pullRequestNumber}/labels`, { labels });
}

async function removePullRequestLabel(token, repository, pullRequestNumber, label) {
  return githubRequest(
    token,
    "DELETE",
    `/repos/${repository}/issues/${pullRequestNumber}/labels/${encodeURIComponent(label)}`,
    undefined,
    { allowNotFound: true },
  );
}

async function getPullRequestFiles(token, repository, pullRequestNumber) {
  return getAllPages(token, `/repos/${repository}/pulls/${pullRequestNumber}/files`);
}

async function getPullRequest(token, repository, pullRequestNumber) {
  return githubRequest(token, "GET", `/repos/${repository}/pulls/${pullRequestNumber}`);
}

function reviewerRequestBody(reviewer) {
  return reviewer.type === "team"
    ? { reviewers: [], team_reviewers: [reviewer.slug] }
    : { reviewers: [reviewer.login], team_reviewers: [] };
}

async function requestPullRequestReviewer(token, repository, pullRequestNumber, reviewer) {
  return githubRequest(
    token,
    "POST",
    `/repos/${repository}/pulls/${pullRequestNumber}/requested_reviewers`,
    reviewerRequestBody(reviewer),
  );
}

async function removePullRequestReviewer(token, repository, pullRequestNumber, reviewer) {
  return githubRequest(
    token,
    "DELETE",
    `/repos/${repository}/pulls/${pullRequestNumber}/requested_reviewers`,
    reviewerRequestBody(reviewer),
  );
}

// Changed files are shared by path labels and restricted labels, and fetched at most once per run.
function createChangedFilesLoader(token, repository, pullRequestNumber) {
  let filesPromise = null;
  return () => {
    filesPromise ??= getPullRequestFiles(token, repository, pullRequestNumber);
    return filesPromise;
  };
}

// Checks whether pathLabels would add a label to this PR.
function createPathMatchChecker(config, loadChangedFiles) {
  return async (labelKey) => {
    const pathLabels = config.pathLabels.filter((entry) => normalizeName(entry.label) === labelKey);

    if (pathLabels.length === 0) {
      return false;
    }

    const changedFiles = await loadChangedFiles();
    const filesTruncated = changedFiles.length >= PULL_REQUEST_FILES_LIMIT;
    return findPathLabelsToAdd({ config: { pathLabels }, prLabels: [], changedFiles, filesTruncated }).length > 0;
  };
}

// The issue events timeline is shared by sticky labels, restricted labels and review requests, so it is
// fetched at most once per run and only when one of them needs it.
function createIssueEventsLoader(token, repository, pullRequestNumber) {
  let eventsPromise = null;
  return () => {
    eventsPromise ??= getPullRequestIssueEvents(token, repository, pullRequestNumber);
    return eventsPromise;
  };
}

async function getPullRequestComments(token, repository, pullRequestNumber) {
  return getAllPages(token, `/repos/${repository}/issues/${pullRequestNumber}/comments`);
}

async function createPullRequestComment(token, repository, pullRequestNumber, body) {
  return githubRequest(token, "POST", `/repos/${repository}/issues/${pullRequestNumber}/comments`, { body });
}

// Recognizes the identity behind the configured Label Sync token: "<app-slug>[bot]" for a GitHub App
// (resolved by create-github-auth-token.mjs) or the PAT owner's login. Workflows that use this token,
// such as Remove-Labels, can only be run by Label Sync admins, so their label removals are trusted.
function createAutomationActorChecker(token) {
  let loginPromise = null;

  const resolveLogin = async () => {
    if (process.env.LABEL_SYNC_TOKEN_LOGIN) {
      return process.env.LABEL_SYNC_TOKEN_LOGIN;
    }

    if (!process.env.LABEL_SYNC_TOKEN) {
      return null;
    }

    try {
      const user = await githubRequest(token, "GET", "/user");
      return typeof user?.login === "string" ? user.login : null;
    } catch {
      return null;
    }
  };

  return async (login) => {
    loginPromise ??= resolveLogin();
    const automationLogin = await loginPromise;
    return Boolean(automationLogin) && normalizeName(automationLogin) === normalizeName(login);
  };
}

// Posts the sticky or restricted label notice once per label per pull request. The notice is informational,
// so a failure here is reported as a warning and does not change the Label Test result.
async function announceLabels({ token, targetRepository, pullRequestNumber, kind, buildComment }) {
  try {
    const comments = await getPullRequestComments(token, targetRepository, pullRequestNumber);
    const body = buildComment(comments);

    if (body !== null) {
      await createPullRequestComment(token, targetRepository, pullRequestNumber, body);
    }
  } catch (error) {
    console.log(`::warning title=${kind} label comment failed::${escapeWorkflowCommand(error.message)}`);
  }
}

function readTriggeringLabelEvent() {
  const action = process.env.LABEL_EVENT_ACTION;

  if (!action) {
    return null;
  }

  return {
    action,
    label: process.env.LABEL_EVENT_LABEL || null,
    sender: process.env.LABEL_EVENT_SENDER || null,
  };
}

function escapeWorkflowCommand(value) {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

// Path labels are only checked when the PR's files can have changed, so a path label removed by hand stays
// off until the next push. A failure here fails Label Test rather than letting a PR through unlabeled.
const PATH_LABEL_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

async function applyPathLabels({
  token,
  config,
  targetRepository,
  pullRequestNumber,
  pullRequestIssue,
  labels,
  loadChangedFiles,
}) {
  if (
    config.pathLabels.length === 0
    || !PATH_LABEL_ACTIONS.has(process.env.LABEL_EVENT_ACTION)
    || isIgnoredPullRequestAuthor(config, pullRequestIssue?.user?.login)
  ) {
    return labels;
  }

  const present = new Set(labels.map((label) => normalizeName(label?.name ?? "")));

  if (config.pathLabels.every((entry) => present.has(normalizeName(entry.label)))) {
    return labels;
  }

  const changedFiles = await loadChangedFiles();
  const filesTruncated = changedFiles.length >= PULL_REQUEST_FILES_LIMIT;
  const toAdd = findPathLabelsToAdd({ config, prLabels: labels, changedFiles, filesTruncated });

  if (toAdd.length === 0) {
    return labels;
  }

  const updatedLabels = await addPullRequestLabels(token, targetRepository, pullRequestNumber, toAdd);
  const reason = filesTruncated
    ? `the pull request changes ${PULL_REQUEST_FILES_LIMIT} or more files, more than GitHub lists`
    : "the pull request changes a matching path";

  for (const label of toAdd) {
    console.log(`::notice title=Path label added::${escapeWorkflowCommand(`Added "${label}" because ${reason}.`)}`);
  }

  return Array.isArray(updatedLabels) ? updatedLabels : labels;
}

// Re-applies sticky labels that were removed by someone who is not a configured remover or the Label
// Sync automation identity. This runs
// before the policy evaluation so the restored labels count toward protected-approval and failing rules
// in the same run, which keeps the required check failing instead of briefly passing.
async function restoreStickyLabels({
  token,
  config,
  targetRepository,
  pullRequestNumber,
  pullRequestIssue,
  labels,
  isTeamMember,
  isAutomationActor,
  hasMatchingPath,
  loadIssueEvents,
}) {
  if (config.stickyLabels.length === 0 || isIgnoredPullRequestAuthor(config, pullRequestIssue?.user?.login)) {
    return labels;
  }

  const present = new Set(labels.map((label) => normalizeName(label?.name ?? "")));
  const anyStickyMissing = config.stickyLabels.some((entry) => !present.has(normalizeName(entry.label)));

  if (!anyStickyMissing) {
    return labels;
  }

  const labelEvents = await loadIssueEvents();
  const restorations = await findStickyLabelsToRestore({
    config,
    prLabels: labels,
    labelEvents,
    triggeringEvent: readTriggeringLabelEvent(),
    isTeamMember,
    isAutomationActor,
    hasMatchingPath,
  });

  if (restorations.length === 0) {
    return labels;
  }

  const updatedLabels = await addPullRequestLabels(
    token,
    targetRepository,
    pullRequestNumber,
    restorations.map((restoration) => restoration.label),
  );

  for (const restoration of restorations) {
    const message = formatStickyRestoration(restoration);
    console.log(`::warning title=Sticky label restored::${escapeWorkflowCommand(message)}`);
  }

  if (config.stickyLabelComment) {
    await announceLabels({
      token,
      targetRepository,
      pullRequestNumber,
      kind: "Sticky",
      buildComment: (comments) => buildStickyLabelComment(restorations, comments, config.stickyLabelCommentText),
    });
  }

  return Array.isArray(updatedLabels) ? updatedLabels : labels;
}

// Takes off restricted labels added by someone who is not a configured adder. This runs before the policy
// evaluation so a label that should not be there never counts toward it.
async function removeRestrictedLabels({
  token,
  config,
  targetRepository,
  pullRequestNumber,
  pullRequestIssue,
  labels,
  isTeamMember,
  isAutomationActor,
  hasMatchingPath,
  loadIssueEvents,
}) {
  if (isIgnoredPullRequestAuthor(config, pullRequestIssue?.user?.login)) {
    return labels;
  }

  const present = new Set(labels.map((label) => normalizeName(label?.name ?? "")));

  if (!config.restrictedLabels.some((entry) => present.has(normalizeName(entry.label)))) {
    return labels;
  }

  const removals = await findRestrictedLabelsToRemove({
    config,
    prLabels: labels,
    labelEvents: await loadIssueEvents(),
    triggeringEvent: readTriggeringLabelEvent(),
    isTeamMember,
    isAutomationActor,
    hasMatchingPath,
  });

  if (removals.length === 0) {
    return labels;
  }

  for (const removal of removals) {
    await removePullRequestLabel(token, targetRepository, pullRequestNumber, removal.label);
    const message = formatRestrictedRemoval(removal);
    console.log(`::warning title=Restricted label removed::${escapeWorkflowCommand(message)}`);
  }

  if (config.restrictedLabelComment) {
    await announceLabels({
      token,
      targetRepository,
      pullRequestNumber,
      kind: "Restricted",
      buildComment: (comments) => buildRestrictedLabelComment(removals, comments, config.restrictedLabelCommentText),
    });
  }

  const removed = new Set(removals.map((removal) => normalizeName(removal.label)));
  return labels.filter((label) => !removed.has(normalizeName(label?.name ?? "")));
}

async function getPullRequestReviews(token, repository, pullRequestNumber) {
  return getAllPages(token, `/repos/${repository}/pulls/${pullRequestNumber}/reviews`);
}

function createTeamMembershipChecker(token, orgName) {
  const cache = new Map();

  return async (teamSlug, login) => {
    const key = `${teamSlug}\0${login.toLowerCase()}`;

    if (cache.has(key)) {
      return cache.get(key);
    }

    const membership = await githubRequest(
      token,
      "GET",
      `/orgs/${orgName}/teams/${encodeURIComponent(teamSlug)}/memberships/${encodeURIComponent(login)}`,
      null,
      { allowNotFound: true },
    );
    const isMember = membership?.state === "active";
    cache.set(key, isMember);
    return isMember;
  };
}

// GitHub records each reviewer's relationship to the repository on the review. Only owners, organization
// members and collaborators can have write access, so anyone else is rejected without an API call. For the
// rest, the repository permission decides: admin, maintain and write count, triage and read do not.
const ASSOCIATIONS_THAT_MAY_HAVE_WRITE_ACCESS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function createWriteAccessChecker(token, repository) {
  const cache = new Map();

  return async (login, association) => {
    if (typeof association === "string" && !ASSOCIATIONS_THAT_MAY_HAVE_WRITE_ACCESS.has(association)) {
      return false;
    }

    const key = normalizeName(login);

    if (!cache.has(key)) {
      cache.set(key, githubRequest(
        token,
        "GET",
        `/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
        null,
        { allowNotFound: true },
      ).then((result) => result?.permission === "admin" || result?.permission === "write"));
    }

    return cache.get(key);
  };
}

function describeReviewRequestFailure(reviewer, error) {
  const hint = reviewer.type === "team" && (error.status === 403 || error.status === 404 || error.status === 422)
    ? " Team review requests need the configured PAT or GitHub App token, and the team must have access to this repository."
    : "";
  return `${describeReviewer(reviewer)}: ${error.message}${hint}`;
}

// Requests and withdraws reviewers for configured reviewRequests labels. Review requests are a
// convenience, so every failure is reported as a warning and never changes the Label Test result.
async function applyReviewRequests({
  token,
  config,
  targetRepository,
  pullRequestNumber,
  pullRequestIssue,
  labels,
  reviews,
  isTeamMember,
  isAutomationActor,
  loadIssueEvents,
}) {
  if (config.reviewRequests.length === 0 || isIgnoredPullRequestAuthor(config, pullRequestIssue?.user?.login)) {
    return;
  }

  let plan;

  try {
    const [pullRequest, labelEvents] = await Promise.all([
      getPullRequest(token, targetRepository, pullRequestNumber),
      loadIssueEvents(),
    ]);

    plan = await planReviewRequests({
      config,
      prLabels: labels,
      reviews,
      labelEvents,
      pendingReviewers: {
        users: (pullRequest?.requested_reviewers ?? []).map((user) => user?.login).filter(Boolean),
        teams: (pullRequest?.requested_teams ?? []).map((team) => team?.slug).filter(Boolean),
      },
      pullRequestAuthor: pullRequestIssue?.user?.login,
      isDraft: pullRequest?.draft === true,
      isTeamMember,
      isAutomationActor,
      hasWriteAccess: createWriteAccessChecker(token, targetRepository),
    });
  } catch (error) {
    console.log(`::warning title=Review requests skipped::${escapeWorkflowCommand(error.message)}`);
    return;
  }

  for (const request of plan.request) {
    try {
      await requestPullRequestReviewer(token, targetRepository, pullRequestNumber, request.reviewer);
      console.log(`::notice title=Review requested::${escapeWorkflowCommand(formatReviewRequest(request))}`);
    } catch (error) {
      const message = describeReviewRequestFailure(request.reviewer, error);
      console.log(`::warning title=Review request failed::${escapeWorkflowCommand(message)}`);
    }
  }

  for (const withdrawal of plan.withdraw) {
    try {
      await removePullRequestReviewer(token, targetRepository, pullRequestNumber, withdrawal.reviewer);
      console.log(`::notice title=Review request withdrawn::${escapeWorkflowCommand(formatReviewWithdrawal(withdrawal))}`);
    } catch (error) {
      const message = describeReviewRequestFailure(withdrawal.reviewer, error);
      console.log(`::warning title=Review request withdrawal failed::${escapeWorkflowCommand(message)}`);
    }
  }
}

// Tells a first-time contributor why the check is failing. Only the first attempt of the "opened" run
// comments, so reruns after a review never post it again or add it to older pull requests.
async function welcomeFirstTimeContributor({
  token,
  config,
  organization,
  targetRepository,
  pullRequestNumber,
  pullRequestIssue,
  result,
}) {
  if (
    !config.firstTimeContributorComment
    || !result.missingRequiredLabel
    || process.env.LABEL_EVENT_ACTION !== "opened"
    || (process.env.GITHUB_RUN_ATTEMPT ?? "1") !== "1"
    || !isFirstTimeContributor(pullRequestIssue)
  ) {
    return;
  }

  try {
    // Private organization members are not always reported as MEMBER.
    const membership = await githubRequest(
      token,
      "GET",
      `/orgs/${organization}/memberships/${encodeURIComponent(pullRequestIssue.user.login)}`,
      null,
      { allowNotFound: true },
    );

    if (membership?.state !== "active") {
      await createPullRequestComment(token, targetRepository, pullRequestNumber, config.firstTimeContributorCommentText);
    }
  } catch (error) {
    console.log(`::warning title=First-time contributor comment failed::${escapeWorkflowCommand(error.message)}`);
  }
}

function printEvaluation(result) {
  if (result.passed) {
    console.log("Label Test passed.");
    return;
  }

  console.error("Label Test failed:");

  for (const failure of result.failures) {
    console.error(`- ${failure}`);
  }
}

async function main() {
  const properties = validateProperties(await readJsonc(propertiesPath), {
    requireOrganization: true,
    requireLabelSyncTokenSecretName: false,
  });
  const config = validateLabelTestWorkflowConfig(
    await readJsonc(path.join(workspaceRoot, "config", "label-test-workflow-config.jsonc")),
  );

  if (validateOnly) {
    console.log("Label Test workflow configuration is valid.");
    return;
  }

  const token = process.env.LABEL_SYNC_TOKEN;
  const targetRepository = process.env.TARGET_REPOSITORY;
  const pullRequestNumber = process.env.PULL_REQUEST_NUMBER;

  assert(token, "LABEL_SYNC_TOKEN is required unless --validate-only is used.");
  assert(targetRepository, "TARGET_REPOSITORY is required.");
  assert(pullRequestNumber && /^\d+$/.test(pullRequestNumber), "PULL_REQUEST_NUMBER must be a number.");

  const pullRequestIssue = await getPullRequestIssue(token, targetRepository, pullRequestNumber);
  const isTeamMember = createTeamMembershipChecker(token, properties.organization);
  const isAutomationActor = createAutomationActorChecker(token);
  const loadIssueEvents = createIssueEventsLoader(token, targetRepository, pullRequestNumber);
  const loadChangedFiles = createChangedFilesLoader(token, targetRepository, pullRequestNumber);
  const hasMatchingPath = createPathMatchChecker(config, loadChangedFiles);
  const pathLabeled = await applyPathLabels({
    token,
    config,
    targetRepository,
    pullRequestNumber,
    pullRequestIssue,
    labels: Array.isArray(pullRequestIssue.labels) ? pullRequestIssue.labels : [],
    loadChangedFiles,
  });
  const stickyRestored = await restoreStickyLabels({
    token,
    config,
    targetRepository,
    pullRequestNumber,
    pullRequestIssue,
    labels: pathLabeled,
    isTeamMember,
    isAutomationActor,
    hasMatchingPath,
    loadIssueEvents,
  });
  const labels = await removeRestrictedLabels({
    token,
    config,
    targetRepository,
    pullRequestNumber,
    pullRequestIssue,
    labels: stickyRestored,
    isTeamMember,
    isAutomationActor,
    hasMatchingPath,
    loadIssueEvents,
  });
  const reviews = await getPullRequestReviews(token, targetRepository, pullRequestNumber);
  const result = await evaluatePrLabelTest({
    config,
    targetRepository,
    pullRequestAuthor: pullRequestIssue?.user?.login,
    prLabels: labels,
    reviews,
    isTeamMember,
  });

  printEvaluation(result);

  await welcomeFirstTimeContributor({
    token,
    config,
    organization: properties.organization,
    targetRepository,
    pullRequestNumber,
    pullRequestIssue,
    result,
  });

  await applyReviewRequests({
    token,
    config,
    targetRepository,
    pullRequestNumber,
    pullRequestIssue,
    labels,
    reviews,
    isTeamMember,
    isAutomationActor,
    loadIssueEvents,
  });

  if (!result.passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
