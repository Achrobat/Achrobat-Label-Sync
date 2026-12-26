import assert from "node:assert/strict";
import test from "node:test";

import { validateLabelTestWorkflowConfig, validateReadmeLabelTable } from "../scripts/lib/config-validation.mjs";
import {
  END_MARKER,
  START_MARKER,
  buildLabelRows,
  insertLabelSection,
  renderLabelSection,
} from "../scripts/update-readme-labels.mjs";

const labels = [
  { name: "Affects Balance", color: "603ad8", description: "" },
  { name: "Asset Change", color: "ff48c2", description: "" },
  { name: "Bug Fix", color: "7ff74f", description: "" },
  { name: "Plain", color: "ededed", description: "" },
];

const repositoryLabels = { "Org/Special": { requiredLabels: ["Zen"] } };

const labelTestConfig = validateLabelTestWorkflowConfig({
  requiredLabels: ["Bug Fix"],
  failingLabels: ["plain"],
  repositoryLabels,
  protectedLabelApprovals: [{ label: "Affects Balance", approver: "teams/admin, UltraProdigy" }],
  pathLabels: [{ label: "Asset Change", paths: ["**/assets/**"] }],
  stickyLabels: [{ label: "Asset Change", remover: "teams/admin, my-app[bot]" }],
  restrictedLabels: [{ label: "Plain", adder: "teams/admin" }],
  reviewRequests: [
    { label: "Affects Balance", reviewer: "teams/balance", when: "afterApproval" },
    { label: "Bug Fix", reviewer: "UltraProdigy", when: "afterApproval", approvedBy: "Someone" },
  ],
});

test("buildLabelRows lists every label and describes each interaction", () => {
  const rows = buildLabelRows({ labels, labelTestConfig, repositoryLabels, organization: "Org" });
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));

  assert.deepEqual(rows.map((row) => row.name), ["Affects Balance", "Asset Change", "Bug Fix", "Plain", "Zen"]);
  assert.deepEqual(byName.Plain.interactions, [
    "Fails Label Test",
    "Restricted, only [admin team](https://github.com/orgs/Org/teams/admin) can add it",
  ]);
  assert.deepEqual(byName["Affects Balance"].interactions, [
    "Needs approval from [admin team](https://github.com/orgs/Org/teams/admin) or [UltraProdigy](https://github.com/UltraProdigy)",
    "Requests review from [balance team](https://github.com/orgs/Org/teams/balance) once someone else approves",
  ]);
  assert.deepEqual(byName["Asset Change"].interactions, [
    "Added when a PR changes `**/assets/**`",
    "Sticky, only [admin team](https://github.com/orgs/Org/teams/admin) or [my-app[bot]](https://github.com/apps/my-app) can remove it",
  ]);
  assert.deepEqual(byName["Bug Fix"].interactions, [
    "Required",
    "Requests review from [UltraProdigy](https://github.com/UltraProdigy) after approval from [Someone](https://github.com/Someone)",
  ]);
  assert.equal(byName.Zen.managed, false);
  assert.deepEqual(byName.Zen.interactions, ["Required in `Org/Special`"]);
});

test("renderLabelSection builds a marked table and handles an empty label set", () => {
  const rows = [{ name: "A | B", managed: true, interactions: ["Required", "Fails Label Test"] }];
  const section = renderLabelSection(rows, { hasRequiredLabels: true });

  assert.ok(section.startsWith(START_MARKER));
  assert.ok(section.endsWith(END_MARKER));
  assert.match(section, /\| A \\\| B \| Required<br>Fails Label Test \|/);
  assert.match(section, /at least one \*\*Required\*\* label/);
  assert.match(renderLabelSection([], { hasRequiredLabels: false }), /No labels are configured yet\./);
});

test("insertLabelSection places the table before the first section and replaces it later", () => {
  const readme = "# Title\n\nIntro.\n\n## Documentation\n\nDocs.\n";
  const first = insertLabelSection(readme, `${START_MARKER}\nold\n${END_MARKER}`);

  assert.equal(first, `# Title\n\nIntro.\n\n${START_MARKER}\nold\n${END_MARKER}\n\n## Documentation\n\nDocs.\n`);

  const second = insertLabelSection(first, `${START_MARKER}\nnew\n${END_MARKER}`);
  assert.equal(second, first.replace("old", "new"));
  assert.equal(insertLabelSection("# Title\n", "S"), "# Title\n\nS\n");
});

test("validateReadmeLabelTable defaults to off and rejects non-booleans", () => {
  assert.deepEqual(validateReadmeLabelTable({}), { updateOnPush: false });
  assert.deepEqual(validateReadmeLabelTable({ readmeLabelTable: { updateOnPush: true } }), { updateOnPush: true });
  assert.throws(() => validateReadmeLabelTable({ readmeLabelTable: { updateOnPush: "yes" } }), /must be true or false/);
});
