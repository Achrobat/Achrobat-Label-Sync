import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { normalizeName, readJsonc } from "./lib/config-utils.mjs";
import {
  validateLabels,
  validateLabelTestWorkflowConfig,
  validateProperties,
  validateReadmeLabelTable,
} from "./lib/config-validation.mjs";

export const START_MARKER = "<!-- label-table:start -->";
export const END_MARKER = "<!-- label-table:end -->";

function escapeCell(text) {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function code(text) {
  return `\`${text.replace(/\|/g, "\\|")}\``;
}

function formatMember(member, organization) {
  if (member.type === "team") {
    return `[${member.slug} team](https://github.com/orgs/${organization}/teams/${member.slug})`;
  }

  const bot = member.login.match(/^(.+)\[bot\]$/i);
  if (bot) {
    return `[${member.login}](https://github.com/apps/${bot[1]})`;
  }

  return `[${member.login}](https://github.com/${member.login})`;
}

function joinOr(items) {
  if (items.length <= 2) {
    return items.join(" or ");
  }
  return `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

function groupMembers(entries, role, organization) {
  const groups = new Map();
  for (const entry of entries) {
    const key = normalizeName(entry.label);
    if (!groups.has(key)) {
      groups.set(key, { label: entry.label, members: [] });
    }
    groups.get(key).members.push(formatMember(entry[role], organization));
  }
  return groups;
}

// Builds one row per managed label, plus a row for any label a rule mentions that is not in
// config/labels.jsonc. Interactions are listed in the order Label Test applies them.
export function buildLabelRows({ labels, labelTestConfig, repositoryLabels = {}, organization }) {
  const rows = new Map();

  for (const label of labels) {
    rows.set(normalizeName(label.name), { name: label.name.trim(), managed: true, interactions: [] });
  }

  const add = (labelName, text) => {
    const key = normalizeName(labelName);
    if (!rows.has(key)) {
      rows.set(key, { name: labelName.trim(), managed: false, interactions: [] });
    }
    rows.get(key).interactions.push(text);
  };

  for (const name of labelTestConfig.requiredLabels) {
    add(name, "Required");
  }

  const repoRules = Object.entries(repositoryLabels);
  for (const [repository, rules] of repoRules) {
    for (const name of rules.requiredLabels ?? []) {
      add(name, `Required in ${code(repository.trim())}`);
    }
  }

  for (const name of labelTestConfig.failingLabels) {
    add(name, "Fails Label Test");
  }

  for (const [repository, rules] of repoRules) {
    for (const name of rules.failingLabels ?? []) {
      add(name, `Fails Label Test in ${code(repository.trim())}`);
    }
  }

  for (const entry of labelTestConfig.pathLabels) {
    add(entry.label, `Added when a PR changes ${entry.paths.map(code).join(", ")}${entry.ignoreDeletions ? " (deletions don't count)" : ""}`);
  }

  for (const group of groupMembers(labelTestConfig.protectedLabelApprovals, "approver", organization).values()) {
    add(group.label, `Needs approval from ${joinOr(group.members)}`);
  }

  for (const group of groupMembers(labelTestConfig.stickyLabels, "remover", organization).values()) {
    add(group.label, `Sticky, only ${joinOr(group.members)} can remove it`);
  }

  for (const group of groupMembers(labelTestConfig.restrictedLabels, "adder", organization).values()) {
    add(group.label, `Restricted, only ${joinOr(group.members)} can add it`);
  }

  for (const entry of labelTestConfig.reviewRequests) {
    const reviewer = formatMember(entry.reviewer, organization);
    let text = `Requests review from ${reviewer}`;
    if (entry.when === "afterApproval") {
      text += entry.approvedBy.length > 0
        ? ` after approval from ${joinOr(entry.approvedBy.map((member) => formatMember(member, organization)))}`
        : " once someone else approves";
    }
    add(entry.label, text);
  }

  return [...rows.values()];
}

export function renderLabelSection(rows, { hasRequiredLabels }) {
  const lines = [START_MARKER, "## Labels", ""];

  if (rows.length === 0) {
    lines.push("No labels are configured yet.");
  } else {
    lines.push("| Label | Interactions |", "| --- | --- |");
    for (const row of rows) {
      const name = escapeCell(row.name) + (row.managed ? "" : " *(not in labels.jsonc)*");
      lines.push(`| ${name} | ${row.interactions.map(escapeCell).join("<br>")} |`);
    }

    if (hasRequiredLabels) {
      lines.push("", "Every PR needs at least one **Required** label to pass Label Test.");
    }
  }

  lines.push("", "<sub>Generated from `config/` by 07 - Update-README-Labels. Edit the config, not this table.</sub>", END_MARKER);
  return lines.join("\n");
}

// Replaces the marked section, or inserts it before the first "## " heading so it sits right
// under the README introduction.
export function insertLabelSection(readme, section) {
  const start = readme.indexOf(START_MARKER);
  const end = readme.indexOf(END_MARKER);

  if (start !== -1 && end > start) {
    return readme.slice(0, start) + section + readme.slice(end + END_MARKER.length);
  }

  const heading = readme.search(/^## /m);
  if (heading === -1) {
    return `${readme.trimEnd()}\n\n${section}\n`;
  }

  return `${readme.slice(0, heading)}${section}\n\n${readme.slice(heading)}`;
}

async function loadConfig(root) {
  const configDir = path.join(root, "config");
  const rawProperties = await readJsonc(path.join(configDir, "properties.jsonc"));
  const rawLabelTest = await readJsonc(path.join(configDir, "label-test-workflow-config.jsonc"));

  return {
    organization: validateProperties(rawProperties, { requireOrganization: true }).organization,
    settings: validateReadmeLabelTable(rawProperties),
    labels: validateLabels(await readJsonc(path.join(configDir, "labels.jsonc"))),
    labelTestConfig: validateLabelTestWorkflowConfig(rawLabelTest),
    repositoryLabels: rawLabelTest.repositoryLabels ?? {},
  };
}

async function main() {
  const root = process.cwd();
  const config = await loadConfig(root);
  const args = process.argv.slice(2);

  if (args.includes("--validate-only")) {
    console.log("README label table config is valid.");
    return;
  }

  if (args.includes("--export-settings")) {
    const line = `update_on_push=${config.settings.updateOnPush}`;
    if (process.env.GITHUB_OUTPUT) {
      await fs.appendFile(process.env.GITHUB_OUTPUT, `${line}\n`, "utf8");
    }
    console.log(line);
    return;
  }

  const rows = buildLabelRows(config);
  const section = renderLabelSection(rows, {
    hasRequiredLabels: rows.some((row) => row.interactions.includes("Required")),
  });

  const readmePath = path.join(root, "README.md");
  const readme = await fs.readFile(readmePath, "utf8");
  const updated = insertLabelSection(readme, section);

  if (updated === readme) {
    console.log("README label table is already up to date.");
    return;
  }

  await fs.writeFile(readmePath, updated, "utf8");
  console.log(`Updated README label table with ${rows.length} labels.`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
