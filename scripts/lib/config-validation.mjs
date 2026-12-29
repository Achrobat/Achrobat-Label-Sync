import {
  DEFAULT_FIRST_TIME_CONTRIBUTOR_COMMENT,
  DEFAULT_RESTRICTED_LABEL_COMMENT,
  DEFAULT_STICKY_LABEL_COMMENT,
} from "./label-test-workflow.mjs";
import {
  assert,
  labelSpecKey,
  normalizeColor,
  normalizeLabelSpec,
  normalizeName,
  normalizeRepositoryRef,
} from "./config-utils.mjs";

function isFullRepositoryName(value) {
  return /^[^/\s]+\/[^/\s]+$/.test(value);
}

function isRepositoryName(value) {
  return /^[^/\s]+$/.test(value);
}

function isSecretName(value) {
  return typeof value === "string" && /^[A-Z_][A-Z0-9_]*$/.test(value.trim());
}

function validateSecretName(value, path) {
  assert(isSecretName(value), `${path} must look like a GitHub secret name.`);
  return value.trim();
}

function emptyAppAuthentication() {
  return {
    appId: "",
    privateKeySecretName: "",
  };
}

function validateAppId(value, path) {
  const text = typeof value === "number" ? String(value) : value;
  assert(typeof text === "string" && /^[1-9]\d*$/.test(text.trim()), `${path} must be a GitHub App ID (a positive number).`);
  return text.trim();
}

// The App ID is public and the installation is looked up from the organization, so the private key is the only
// secret a copy needs.
function validateAppAuthentication(app, path, { required }) {
  assert(app && typeof app === "object" && !Array.isArray(app), `${path} must be an object when provided.`);

  assert(
    app.appIdSecretName === undefined && app.installationIdSecretName === undefined,
    `${path}.appIdSecretName and installationIdSecretName are no longer supported. Set ${path}.appId instead.`,
  );

  const validated = emptyAppAuthentication();

  if (app.appId !== undefined && app.appId !== null && app.appId !== "") {
    validated.appId = validateAppId(app.appId, `${path}.appId`);
  }
  if (app.privateKeySecretName !== undefined) {
    validated.privateKeySecretName = validateSecretName(app.privateKeySecretName, `${path}.privateKeySecretName`);
  }

  if (required) {
    assert(validated.appId, `${path}.appId is required.`);
    assert(validated.privateKeySecretName, `${path}.privateKeySecretName must look like a GitHub secret name.`);
  }

  return validated;
}

function validateAuthentication(properties, { requireAuth, legacyTokenSecretRequired }) {
  const legacyPatSecretName = properties.labelSyncTokenSecretName;

  if (properties.authentication === undefined) {
    if (legacyTokenSecretRequired || legacyPatSecretName !== undefined) {
      return {
        mode: "pat",
        pat: {
          tokenSecretName: validateSecretName(legacyPatSecretName, "properties.labelSyncTokenSecretName"),
        },
        githubApp: emptyAppAuthentication(),
      };
    }

    assert(!requireAuth, "properties.authentication is required.");
    return undefined;
  }

  const { authentication } = properties;
  assert(
    authentication && typeof authentication === "object" && !Array.isArray(authentication),
    "properties.authentication must be an object.",
  );
  assert(
    authentication.mode === "pat" || authentication.mode === "githubApp",
    'properties.authentication.mode must be either "pat" or "githubApp".',
  );

  const pat = authentication.pat ?? {};
  assert(pat && typeof pat === "object" && !Array.isArray(pat), "properties.authentication.pat must be an object when provided.");

  const validated = {
    mode: authentication.mode,
    pat: {
      tokenSecretName: "",
    },
    githubApp: validateAppAuthentication(authentication.githubApp ?? {}, "properties.authentication.githubApp", {
      required: authentication.mode === "githubApp",
    }),
  };

  if (authentication.mode === "pat") {
    validated.pat.tokenSecretName = validateSecretName(
      pat.tokenSecretName ?? legacyPatSecretName,
      "properties.authentication.pat.tokenSecretName",
    );
  } else if (pat.tokenSecretName !== undefined || legacyPatSecretName !== undefined) {
    validated.pat.tokenSecretName = validateSecretName(
      pat.tokenSecretName ?? legacyPatSecretName,
      "properties.authentication.pat.tokenSecretName",
    );
  }

  return validated;
}

export function validateProperties(properties, options = {}) {
  const {
    requireOrganization = false,
    requireLabelSyncTokenSecretName = false,
    requireAuthentication = requireLabelSyncTokenSecretName,
    includeSourceRepository = false,
    defaultSourceRepository = "",
  } = options;

  assert(properties && typeof properties === "object" && !Array.isArray(properties), "config/properties.jsonc must contain an object.");

  const validated = {};

  if (requireOrganization) {
    assert(
      typeof properties.organization === "string" && properties.organization.trim(),
      "properties.organization must be a non-empty string.",
    );
    validated.organization = properties.organization.trim();
  }

  const authentication = validateAuthentication(properties, {
    requireAuth: requireAuthentication,
    legacyTokenSecretRequired: requireLabelSyncTokenSecretName && properties.authentication === undefined,
  });

  if (authentication) {
    validated.authentication = authentication;
    validated.authMode = authentication.mode;
    validated.labelSyncTokenSecretName = authentication.pat.tokenSecretName;
    validated.githubAppPrivateKeySecretName = authentication.githubApp.privateKeySecretName;
  }

  if (properties.sourceRepository !== undefined) {
    assert(
      typeof properties.sourceRepository === "string" && /^[^/\s]+\/[^/\s]+$/.test(properties.sourceRepository.trim()),
      "properties.sourceRepository must match owner/repo when provided.",
    );
  }

  if (includeSourceRepository) {
    validated.sourceRepository = (properties.sourceRepository ?? defaultSourceRepository).trim();
  }

  return validated;
}

export function validateReadmeLabelTable(properties) {
  const settings = properties.readmeLabelTable ?? {};
  assert(
    settings && typeof settings === "object" && !Array.isArray(settings),
    'config/properties.jsonc field "readmeLabelTable" must be an object.',
  );
  assert(
    settings.updateOnPush === undefined || typeof settings.updateOnPush === "boolean",
    'config/properties.jsonc field "readmeLabelTable.updateOnPush" must be true or false.',
  );
  return { updateOnPush: settings.updateOnPush ?? false };
}

function validateLabelSpecs(labels, { configPath, itemLabel }) {
  assert(Array.isArray(labels), `${configPath} must contain an array.`);

  const seen = new Set();

  return labels.map((label, index) => {
    assert(label && typeof label === "object" && !Array.isArray(label), `${itemLabel} at index ${index} must be an object.`);
    assert(typeof label.name === "string" && label.name.trim(), `${itemLabel} at index ${index} is missing a valid name.`);
    assert(typeof label.color === "string" && /^[0-9a-fA-F]{6}$/.test(normalizeColor(label.color)), `${itemLabel} "${label.name}" must have a 6-character hex color.`);

    const key = normalizeName(label.name);
    assert(!seen.has(key), `Duplicate ${itemLabel.toLowerCase()} name detected: "${label.name}".`);
    seen.add(key);

    if (label.description !== undefined) {
      assert(typeof label.description === "string", `${itemLabel} "${label.name}" has a non-string description.`);
    }

    return normalizeLabelSpec(label);
  });
}

export function validateLabels(labels) {
  return validateLabelSpecs(labels, {
    configPath: "config/labels.jsonc",
    itemLabel: "Label",
  });
}

export function validateDeletedLabels(deletedLabels) {
  return validateLabelSpecs(deletedLabels, {
    configPath: "config/deleted-labels.jsonc",
    itemLabel: "Deleted label",
  });
}

export function assertNoManagedDeletedLabelOverlap(managedLabels, deletedLabels) {
  const managedByName = new Map(managedLabels.map((label) => [normalizeName(label.name), label.name]));
  const overlappingLabels = deletedLabels
    .filter((label) => managedByName.has(normalizeName(label.name)))
    .map((label) => label.name);

  assert(
    overlappingLabels.length === 0,
    `Labels cannot be both managed and deleted: ${overlappingLabels.join(", ")}.`,
  );
}

export function validateGithubDefaultLabels(githubDefaultLabels) {
  assert(Array.isArray(githubDefaultLabels), "config/github-default-labels.jsonc must contain an array.");

  const seen = new Set();

  return githubDefaultLabels.map((entry, index) => {
    assert(entry && typeof entry === "object" && !Array.isArray(entry), `GitHub default label at index ${index} must be an object.`);
    assert(typeof entry.name === "string" && entry.name.trim(), `GitHub default label at index ${index} is missing a valid name.`);
    assert(typeof entry.color === "string" && /^[0-9a-fA-F]{6}$/.test(normalizeColor(entry.color)), `GitHub default label "${entry.name}" must have a 6-character hex color.`);
    assert(typeof entry.description === "string", `GitHub default label "${entry.name}" must include a string description.`);

    const normalized = normalizeLabelSpec(entry);
    const key = labelSpecKey(normalized);
    assert(!seen.has(key), `Duplicate GitHub default label detected: "${normalized.name}".`);
    seen.add(key);
    return normalized;
  });
}

export function validateRepositoryEntries(entries, configKey, { configPath = "config/repository-filter.jsonc" } = {}) {
  assert(Array.isArray(entries), `${configPath} field "${configKey}" must contain an array.`);

  const seen = new Set();

  return new Set(entries.map((entry, index) => {
    assert(typeof entry === "string" && entry.trim(), `"${configKey}" entry at index ${index} must be a non-empty string.`);

    const name = entry.trim();
    assert(isRepositoryName(name) || isFullRepositoryName(name), `"${configKey}" entry "${name}" must be either "repo-name" or "owner/repo-name".`);

    const key = normalizeRepositoryRef(name);
    assert(!seen.has(key), `Duplicate "${configKey}" entry detected: "${name}".`);
    seen.add(key);
    return key;
  }));
}

const FILTER_MODES = new Map([
  ["whitelist", "whitelist"],
  ["blacklist", "blacklist"],
  ["customproperty", "customProperty"],
]);
const CUSTOM_PROPERTY_LOGIC = new Set(["AND", "OR"]);
const CUSTOM_PROPERTY_RULE_MODES = new Set(["whitelist", "blacklist"]);
const CUSTOM_PROPERTY_RULE_SHAPE = '["Property Name", "whitelist" or "blacklist", "Option", "Another Option", ...]';

function validateFilterMode(value, configKey, { configPath, defaultMode }) {
  if (value === undefined) {
    return defaultMode;
  }

  const mode = typeof value === "string" ? FILTER_MODES.get(value.trim().toLowerCase()) : undefined;
  assert(mode, `${configPath} field "${configKey}" must be "whitelist", "blacklist", or "customProperty".`);
  return mode;
}

// Custom property rules select repositories by their organization custom property values. Each rule is one list:
// ["Property Name", "whitelist" | "blacklist", "Option", "Another Option", ...]. "logic" ("AND" or "OR") decides
// whether a repository must pass every rule or at least one. Names and options compare case-insensitively.
export function validateCustomPropertyFilter(
  value,
  configKey,
  { configPath = "config/repository-filter.jsonc", requireRules = false, modeKey = "filterMode" } = {},
) {
  const customProperties = value ?? {};
  assert(
    customProperties && typeof customProperties === "object" && !Array.isArray(customProperties),
    `${configPath} field "${configKey}" must be an object with "logic" and "rules".`,
  );

  const rawLogic = customProperties.logic ?? "AND";
  const logic = typeof rawLogic === "string" ? rawLogic.trim().toUpperCase() : "";
  assert(CUSTOM_PROPERTY_LOGIC.has(logic), `${configPath} field "${configKey}.logic" must be "AND" or "OR".`);

  const rawRules = customProperties.rules ?? [];
  assert(Array.isArray(rawRules), `${configPath} field "${configKey}.rules" must contain an array.`);

  const seenRules = new Set();
  const rules = rawRules.map((rule, index) => {
    assert(
      Array.isArray(rule) && rule.length >= 3 && rule.every((part) => typeof part === "string" && part.trim()),
      `"${configKey}.rules" entry at index ${index} must be a list of non-empty strings shaped like ${CUSTOM_PROPERTY_RULE_SHAPE}.`,
    );

    const [property, rawMode, ...options] = rule.map((part) => part.trim());
    const mode = rawMode.toLowerCase();
    assert(
      CUSTOM_PROPERTY_RULE_MODES.has(mode),
      `"${configKey}.rules" entry for "${property}" must use "whitelist" or "blacklist" as its second value, not "${rawMode}".`,
    );

    const ruleKey = `${normalizeName(property)}\0${mode}`;
    assert(
      !seenRules.has(ruleKey),
      `Duplicate "${configKey}.rules" entry detected: "${property}" with ${mode}. Combine its options into one entry.`,
    );
    seenRules.add(ruleKey);

    const seenOptions = new Set();
    for (const option of options) {
      const optionKey = normalizeName(option);
      assert(
        !seenOptions.has(optionKey),
        `"${configKey}.rules" entry for "${property}" lists option "${option}" more than once.`,
      );
      seenOptions.add(optionKey);
    }

    return { property, mode, options };
  });

  assert(
    !requireRules || rules.length > 0,
    `${configPath} field "${configKey}.rules" must contain at least one rule when "${modeKey}" is "customProperty".`,
  );

  return { logic, rules };
}

// Shared by config/repository-filter.jsonc and "workflowDistribution" in config/label-test-workflow-config.jsonc.
export function validateRepositorySelection(selection, { configPath, keyPrefix = "", defaultMode }) {
  const modeKey = `${keyPrefix}filterMode`;
  const filterMode = validateFilterMode(selection.filterMode, modeKey, { configPath, defaultMode });

  return {
    filterMode,
    whitelist: validateRepositoryEntries(selection.whitelist ?? [], `${keyPrefix}whitelist`, { configPath }),
    blacklist: validateRepositoryEntries(selection.blacklist ?? [], `${keyPrefix}blacklist`, { configPath }),
    customProperties: validateCustomPropertyFilter(selection.customProperties, `${keyPrefix}customProperties`, {
      configPath,
      requireRules: filterMode === "customProperty",
      modeKey,
    }),
  };
}

export function parseLabelReplacements(value) {
  if (!value || !value.trim()) {
    return [];
  }

  const seenOldNames = new Set();

  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separatorIndex = entry.indexOf("=");
      assert(separatorIndex > 0 && separatorIndex < entry.length - 1, `Invalid label replacement "${entry}". Use old=new.`);
      assert(entry.indexOf("=", separatorIndex + 1) === -1, `Invalid label replacement "${entry}". Label replacement names cannot contain "=".`);

      const oldName = entry.slice(0, separatorIndex).trim();
      const newName = entry.slice(separatorIndex + 1).trim();
      assert(oldName, `Invalid label replacement "${entry}". Old label name is empty.`);
      assert(newName, `Invalid label replacement "${entry}". New label name is empty.`);

      const oldKey = normalizeName(oldName);
      const newKey = normalizeName(newName);
      assert(oldKey !== newKey, `Label replacement "${entry}" points to the same normalized label name.`);
      assert(!seenOldNames.has(oldKey), `Duplicate label replacement source detected: "${oldName}".`);
      seenOldNames.add(oldKey);

      return { oldName, newName, oldKey, newKey };
    });
}

export function validateRepositoryFilter(repositoryFilter) {
  assert(
    repositoryFilter && typeof repositoryFilter === "object" && !Array.isArray(repositoryFilter),
    "config/repository-filter.jsonc must contain an object.",
  );

  assert(
    repositoryFilter.useWhitelist === undefined,
    'config/repository-filter.jsonc field "useWhitelist" was replaced by "filterMode". Remove "useWhitelist" and set "filterMode" to "whitelist", "blacklist", or "customProperty".',
  );

  if (repositoryFilter.automaticSync !== undefined) {
    assert(
      repositoryFilter.automaticSync
        && typeof repositoryFilter.automaticSync === "object"
        && !Array.isArray(repositoryFilter.automaticSync),
      'config/repository-filter.jsonc field "automaticSync" must be an object.',
    );
  }

  const automaticSync = repositoryFilter.automaticSync ?? {};
  const automaticFields = [
    "enabled",
    "deleteMissing",
    "deleteGithubDefaultLabels",
  ];

  for (const field of automaticFields) {
    if (automaticSync[field] !== undefined) {
      assert(
        typeof automaticSync[field] === "boolean",
        `config/repository-filter.jsonc field "automaticSync.${field}" must be a boolean.`,
      );
    }
  }

  if (automaticSync.labelReplacements !== undefined) {
    assert(
      typeof automaticSync.labelReplacements === "string",
      'config/repository-filter.jsonc field "automaticSync.labelReplacements" must be a string.',
    );
  }

  const labelReplacements = automaticSync.labelReplacements ?? "";
  parseLabelReplacements(labelReplacements);

  return {
    ...validateRepositorySelection(repositoryFilter, {
      configPath: "config/repository-filter.jsonc",
      defaultMode: "blacklist",
    }),
    automaticSync: {
      enabled: automaticSync.enabled ?? false,
      deleteMissing: automaticSync.deleteMissing ?? false,
      deleteGithubDefaultLabels: automaticSync.deleteGithubDefaultLabels ?? true,
      labelReplacements,
    },
  };
}

function validateLabelNameEntries(entries, configKey) {
  assert(Array.isArray(entries), `config/label-test-workflow-config.jsonc field "${configKey}" must contain an array.`);

  const seen = new Set();

  return entries.map((entry, index) => {
    assert(typeof entry === "string" && entry.trim(), `"${configKey}" entry at index ${index} must be a non-empty string.`);

    const labelName = entry.trim();
    const key = normalizeName(labelName);
    assert(!seen.has(key), `Duplicate ${configKey} entry detected: "${labelName}".`);
    seen.add(key);
    return labelName;
  });
}

function validatePullRequestAuthorEntries(entries) {
  const configKey = "ignoredPullRequestAuthors";
  assert(
    Array.isArray(entries),
    `config/label-test-workflow-config.jsonc field "${configKey}" must contain an array.`,
  );

  const seen = new Set();

  return entries.map((entry, index) => {
    assert(
      typeof entry === "string" && entry.trim(),
      `"${configKey}" entry at index ${index} must be a non-empty string.`,
    );

    const author = entry.trim();
    assert(
      !/[\/\s]/.test(author),
      `"${configKey}" entry "${author}" must be a GitHub login without whitespace or "/".`,
    );

    const key = normalizeName(author);
    assert(!seen.has(key), `Duplicate ${configKey} entry detected: "${author}".`);
    seen.add(key);
    return author;
  });
}

function validateRepositoryLabelEntries(repositoryLabels) {
  assert(
    repositoryLabels && typeof repositoryLabels === "object" && !Array.isArray(repositoryLabels),
    'config/label-test-workflow-config.jsonc field "repositoryLabels" must contain an object.',
  );

  const validated = new Map();

  for (const [repositoryName, rules] of Object.entries(repositoryLabels)) {
    const name = repositoryName.trim();
    assert(
      isFullRepositoryName(name),
      `repositoryLabels key "${repositoryName}" must be an "owner/repository" name.`,
    );

    const key = normalizeRepositoryRef(name);
    assert(!validated.has(key), `Duplicate repositoryLabels key detected: "${repositoryName}".`);
    assert(
      rules && typeof rules === "object" && !Array.isArray(rules),
      `repositoryLabels entry "${repositoryName}" must contain an object.`,
    );

    validated.set(key, {
      requiredLabels: validateLabelNameEntries(
        rules.requiredLabels ?? [],
        `repositoryLabels.${repositoryName}.requiredLabels`,
      ),
      failingLabels: validateLabelNameEntries(
        rules.failingLabels ?? [],
        `repositoryLabels.${repositoryName}.failingLabels`,
      ),
    });
  }

  return validated;
}

function validateLabelMember(value, { configKey, role, allowBotLogins = false }) {
  assert(typeof value === "string" && value.trim(), `${configKey} ${role} must be a non-empty string.`);

  const member = value.trim();

  if (member.startsWith("teams/")) {
    const slug = member.slice("teams/".length).trim();
    assert(slug, `${configKey} ${role} "${member}" must include a team slug after "teams/".`);
    assert(!slug.includes("/"), `${configKey} ${role} "${member}" must include only one "teams/" prefix.`);
    assert(/^[A-Za-z0-9_.-]+$/.test(slug), `${configKey} team slug "${slug}" contains invalid characters.`);
    return {
      type: "team",
      slug,
      value: member,
    };
  }

  assert(!member.includes("/"), `${configKey} user ${role} "${member}" must not contain "/". Use "teams/<slug>" for teams.`);

  const login = allowBotLogins ? member.replace(/\[bot\]$/i, "") : member;
  assert(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login),
    `${configKey} user ${role} "${member}" is not a valid GitHub username.`,
  );

  return {
    type: "user",
    login: member,
    value: member,
  };
}

// A member field can hold one user or team, a comma-separated list such as "teams/admin, UltraProdigy",
// or an array of either. Empty items, for example from a trailing comma, are ignored, but at least one
// member is required.
function splitLabelMemberList(value, { configKey, role }) {
  const values = Array.isArray(value) ? value : [value];
  const members = [];

  for (const item of values) {
    assert(typeof item === "string" && item.trim(), `${configKey} ${role} must be a non-empty string.`);
    members.push(...item.split(",").map((part) => part.trim()).filter(Boolean));
  }

  assert(members.length > 0, `${configKey} ${role} must be a non-empty string.`);
  return members;
}

function validateLabelMemberEntries(entries, { configKey, role, allowBotLogins = false }) {
  assert(
    Array.isArray(entries),
    `config/label-test-workflow-config.jsonc field "${configKey}" must contain an array.`,
  );

  const seen = new Set();

  // Entries listing several members are expanded to one validated entry per member, so the rest of
  // Label Test keeps working with a single member per entry.
  return entries.flatMap((entry, index) => {
    assert(
      entry && typeof entry === "object" && !Array.isArray(entry),
      `${configKey} entry at index ${index} must be an object.`,
    );
    assert(
      typeof entry.label === "string" && entry.label.trim(),
      `${configKey} entry at index ${index} must include a non-empty label.`,
    );

    const label = entry.label.trim();

    return splitLabelMemberList(entry[role], { configKey, role }).map((value) => {
      const member = validateLabelMember(value, { configKey, role, allowBotLogins });
      const key = `${normalizeName(label)}\0${normalizeName(member.value)}`;
      assert(
        !seen.has(key),
        `Duplicate ${configKey} entry detected: "${label}" with ${role} "${member.value}".`,
      );
      seen.add(key);

      return {
        label,
        [role]: member,
      };
    });
  });
}

function validateProtectedLabelApprovals(entries) {
  return validateLabelMemberEntries(entries, {
    configKey: "protectedLabelApprovals",
    role: "approver",
  });
}

// Sticky label removers may include GitHub App bot logins such as "label-sync-app[bot]" so an
// automation identity (for example the Remove-Labels workflow token) can be allowed to remove them.
function validateStickyLabels(entries) {
  return validateLabelMemberEntries(entries, {
    configKey: "stickyLabels",
    role: "remover",
    allowBotLogins: true,
  });
}

// Bot logins are allowed so other automation, such as a separate GitHub App, can add the label.
function validateRestrictedLabels(entries) {
  return validateLabelMemberEntries(entries, {
    configKey: "restrictedLabels",
    role: "adder",
    allowBotLogins: true,
  });
}

const REVIEW_REQUEST_TIMINGS = new Set(["labeled", "afterApproval"]);

// Review requests ask a user or team to review a PR that has the label. "labeled" requests as soon as the
// label is present; "afterApproval" waits for an approval from someone with write access who is not the
// reviewer (or not on the reviewer team). "approvedBy" optionally sets which approvals count in order to
// trigger the request.
function validateReviewRequests(entries) {
  const configKey = "reviewRequests";
  assert(
    Array.isArray(entries),
    `config/label-test-workflow-config.jsonc field "${configKey}" must contain an array.`,
  );

  const seen = new Set();

  return entries.map((entry, index) => {
    assert(
      entry && typeof entry === "object" && !Array.isArray(entry),
      `${configKey} entry at index ${index} must be an object.`,
    );
    assert(
      typeof entry.label === "string" && entry.label.trim(),
      `${configKey} entry at index ${index} must include a non-empty label.`,
    );

    const label = entry.label.trim();
    const reviewer = validateLabelMember(entry.reviewer, { configKey, role: "reviewer" });
    const when = entry.when ?? "labeled";
    assert(
      REVIEW_REQUEST_TIMINGS.has(when),
      `${configKey} entry "${label}" field "when" must be "labeled" or "afterApproval".`,
    );

    let approvedBy = [];

    if (entry.approvedBy !== undefined) {
      assert(
        when === "afterApproval",
        `${configKey} entry "${label}" field "approvedBy" can only be used with "when": "afterApproval".`,
      );

      assert(
        typeof entry.approvedBy === "string" || Array.isArray(entry.approvedBy),
        `${configKey} entry "${label}" field "approvedBy" must be a user, a "teams/<slug>" team, or a list of them.`,
      );

      const values = splitLabelMemberList(entry.approvedBy, { configKey, role: "approvedBy" });
      const seenApprovers = new Set();
      approvedBy = values.map((value) => {
        const member = validateLabelMember(value, { configKey, role: "approvedBy" });
        const memberKey = normalizeName(member.value);
        assert(
          !seenApprovers.has(memberKey),
          `${configKey} entry "${label}" lists approvedBy "${member.value}" more than once.`,
        );
        seenApprovers.add(memberKey);
        return member;
      });
    }

    const key = `${normalizeName(label)}\0${normalizeName(reviewer.value)}`;
    assert(
      !seen.has(key),
      `Duplicate ${configKey} entry detected: "${label}" with reviewer "${reviewer.value}".`,
    );
    seen.add(key);

    return {
      label,
      reviewer,
      when,
      approvedBy,
    };
  });
}

// Path labels are added to a PR when it changes a file matching one of the globs. Globs are relative to
// the repository root.
function validatePathLabels(entries) {
  const configKey = "pathLabels";
  assert(
    Array.isArray(entries),
    `config/label-test-workflow-config.jsonc field "${configKey}" must contain an array.`,
  );

  const seen = new Set();

  return entries.map((entry, index) => {
    assert(
      entry && typeof entry === "object" && !Array.isArray(entry),
      `${configKey} entry at index ${index} must be an object.`,
    );
    assert(
      typeof entry.label === "string" && entry.label.trim(),
      `${configKey} entry at index ${index} must include a non-empty label.`,
    );

    const label = entry.label.trim();
    const key = normalizeName(label);
    assert(!seen.has(key), `Duplicate ${configKey} entry detected: "${label}". List all of its paths in one entry.`);
    seen.add(key);

    const values = Array.isArray(entry.paths) ? entry.paths : [entry.paths];
    assert(values.length > 0, `${configKey} entry "${label}" must include at least one path.`);

    const paths = values.map((value) => {
      assert(
        typeof value === "string" && value.trim(),
        `${configKey} entry "${label}" paths must be non-empty strings.`,
      );
      const glob = value.trim();
      assert(
        !glob.startsWith("/") && !glob.includes("\\"),
        `${configKey} entry "${label}" path "${glob}" must be relative to the repository root and use "/".`,
      );
      return glob;
    });

    assert(
      entry.ignoreDeletions === undefined || typeof entry.ignoreDeletions === "boolean",
      `${configKey} entry "${label}" ignoreDeletions must be true or false.`,
    );

    return { label, paths: [...new Set(paths)], ignoreDeletions: entry.ignoreDeletions ?? false };
  });
}

function validateLabelTestBoolean(value, configKey) {
  assert(
    typeof value === "boolean",
    `config/label-test-workflow-config.jsonc field "${configKey}" must be true or false.`,
  );
  return value;
}

// "placeholders" lists what the text may use; {label} is required when it is one of them, because the comment is
// posted once per label.
function validateCommentText(value, configKey, placeholders = []) {
  const field = `config/label-test-workflow-config.jsonc field "${configKey}"`;
  assert(typeof value === "string" && value.trim(), `${field} must be a non-empty string.`);

  if (placeholders.length > 0) {
    const used = [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
    const unknown = used.find((name) => !placeholders.includes(name));
    assert(
      unknown === undefined,
      `${field} has unknown placeholder "{${unknown}}". Use ${placeholders.map((name) => `{${name}}`).join(" or ")}.`,
    );
    assert(used.includes("label"), `${field} must include {label}.`);
  }

  return value.trim();
}

export function validateLabelTestWorkflowConfig(labelTestWorkflowConfig) {
  assert(
    labelTestWorkflowConfig && typeof labelTestWorkflowConfig === "object" && !Array.isArray(labelTestWorkflowConfig),
    "config/label-test-workflow-config.jsonc must contain an object.",
  );

  const workflowDistribution = labelTestWorkflowConfig.workflowDistribution ?? {};
  assert(
    workflowDistribution && typeof workflowDistribution === "object" && !Array.isArray(workflowDistribution),
    'config/label-test-workflow-config.jsonc field "workflowDistribution" must contain an object.',
  );

  const failingLabels = validateLabelNameEntries(labelTestWorkflowConfig.failingLabels ?? [], "failingLabels");
  const stickyLabels = validateStickyLabels(labelTestWorkflowConfig.stickyLabels ?? []);

  return {
    requiredLabels: validateLabelNameEntries(labelTestWorkflowConfig.requiredLabels ?? [], "requiredLabels"),
    firstTimeContributorComment: validateLabelTestBoolean(
      labelTestWorkflowConfig.firstTimeContributorComment ?? false,
      "firstTimeContributorComment",
    ),
    firstTimeContributorCommentText: validateCommentText(
      labelTestWorkflowConfig.firstTimeContributorCommentText ?? DEFAULT_FIRST_TIME_CONTRIBUTOR_COMMENT,
      "firstTimeContributorCommentText",
    ),
    failingLabels,
    ignoredPullRequestAuthors: validatePullRequestAuthorEntries(
      labelTestWorkflowConfig.ignoredPullRequestAuthors ?? [],
    ),
    repositoryLabels: validateRepositoryLabelEntries(labelTestWorkflowConfig.repositoryLabels ?? {}),
    protectedLabelApprovals: validateProtectedLabelApprovals(labelTestWorkflowConfig.protectedLabelApprovals ?? []),
    stickyLabels,
    stickyLabelComment: validateLabelTestBoolean(
      labelTestWorkflowConfig.stickyLabelComment ?? false,
      "stickyLabelComment",
    ),
    stickyLabelCommentText: validateCommentText(
      labelTestWorkflowConfig.stickyLabelCommentText ?? DEFAULT_STICKY_LABEL_COMMENT,
      "stickyLabelCommentText",
      ["label", "removers"],
    ),
    restrictedLabels: validateRestrictedLabels(labelTestWorkflowConfig.restrictedLabels ?? []),
    restrictedLabelComment: validateLabelTestBoolean(
      labelTestWorkflowConfig.restrictedLabelComment ?? false,
      "restrictedLabelComment",
    ),
    restrictedLabelCommentText: validateCommentText(
      labelTestWorkflowConfig.restrictedLabelCommentText ?? DEFAULT_RESTRICTED_LABEL_COMMENT,
      "restrictedLabelCommentText",
      ["label", "adders"],
    ),
    reviewRequests: validateReviewRequests(labelTestWorkflowConfig.reviewRequests ?? []),
    pathLabels: validatePathLabels(labelTestWorkflowConfig.pathLabels ?? []),
    // Defaults to whitelist so a config without "filterMode" distributes to no repositories until some are listed.
    workflowDistribution: validateRepositorySelection(workflowDistribution, {
      configPath: "config/label-test-workflow-config.jsonc",
      keyPrefix: "workflowDistribution.",
      defaultMode: "whitelist",
    }),
  };
}
