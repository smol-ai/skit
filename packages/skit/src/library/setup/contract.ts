import { SetupWarning } from "../setup-warning.js";
import { InstalledSkillChangeReason } from "../installed-skill-review.js";
import { DuplicateCopy } from "../duplicates.js";
import {
  CollectionId,
  MachineId,
  InstalledSkillId,
  SkillId,
  SkillVersionId,
} from "../entity-ids.js";
import { Hash } from "../../shared/hash.js";
import { HarnessName } from "../../harnesses/contracts.js";
import { Schema } from "effect";
import { PnpmSkillOwner } from "../../installed-skills/pnpm-skills.js";
import { TreeError } from "../../shared/tree-error.js";
import { PlatformErrorSchema } from "../../platform/error-schema.js";

const SetupProbe = Schema.Struct({
  harness: HarnessName,
  status: Schema.Literals(["installed", "missing", "failed"]),
  command: Schema.String,
});

export const SetupGitStatus = Schema.Struct({
  status: Schema.Literals([
    "committed",
    "modified",
    "staged",
    "untracked",
    "ignored",
    "mixed",
    "outside-git",
    "unavailable",
  ]),
  repository: Schema.optionalKey(Schema.String),
});
export type SetupGitStatus = typeof SetupGitStatus.Type;

export const SetupSkillsLockEntry = Schema.Struct({
  name: Schema.String,
  source: Schema.String,
  sourceType: Schema.String,
  sourceUrl: Schema.optionalKey(Schema.String),
  sourceBaseUrl: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  skillName: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  skillPath: Schema.optionalKey(Schema.String),
  computedHash: Schema.optionalKey(Schema.String),
  skillFolderHash: Schema.optionalKey(Schema.String),
  wellKnownHash: Schema.optionalKey(Schema.String),
  originalEntry: Schema.JsonObject,
});
export type SetupSkillsLockEntry = typeof SetupSkillsLockEntry.Type;

export const SetupSkillsLock = Schema.Struct({
  scope: Schema.Literals(["project", "global"]),
  path: Schema.String,
  status: Schema.Literals(["valid", "malformed", "unsupported"]),
  version: Schema.optionalKey(Schema.Finite),
  contentHash: Schema.optionalKey(Hash),
  entries: Schema.Array(SetupSkillsLockEntry),
});
export type SetupSkillsLock = typeof SetupSkillsLock.Type;

export const SetupLockMatch = Schema.Struct({
  scope: Schema.Literals(["project", "global"]),
  lockPath: Schema.String,
  lockVersion: Schema.Finite,
  lockContentHash: Hash,
  content: Schema.Literals(["agrees", "mismatch", "unverifiable"]),
  entry: SetupSkillsLockEntry,
});
export type SetupLockMatch = typeof SetupLockMatch.Type;

const SetupLibraryMatch = Schema.Struct({
  subjectId: Schema.String,
  skillId: SkillId,
  skillVersionId: SkillVersionId,
  name: Schema.String,
});

const SetupContentIdentity = Schema.Union([
  Schema.Struct({
    status: Schema.tag("hashed"),
    currentHash: Hash,
    libraryMatches: Schema.Array(SetupLibraryMatch),
  }),
  Schema.Struct({
    status: Schema.tag("failed"),
    failure: Schema.Union([TreeError, PlatformErrorSchema]),
  }),
]).annotate({ identifier: "SetupContentIdentity" });

const SetupManagedMembership = Schema.Union([
  Schema.Struct({
    kind: Schema.tag("in-library"),
    installedSkillId: InstalledSkillId,
    collectionId: Schema.optionalKey(CollectionId),
    skillId: SkillId,
    skillVersionId: SkillVersionId,
    displayName: Schema.String,
    source: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.tag("missing-from-library"),
    installedSkillId: InstalledSkillId,
    collectionId: Schema.optionalKey(CollectionId),
    skillId: SkillId,
    skillVersionId: SkillVersionId,
  }),
]);

export const HarnessSkillOrigin = Schema.Literals([
  "system",
  "bundled-plugin",
  "runtime-plugin",
  "curated-plugin",
]);
export type HarnessSkillOrigin = typeof HarnessSkillOrigin.Type;

const SetupInstanceOwner = Schema.Union([
  PnpmSkillOwner,
  Schema.Struct({ kind: Schema.tag("skit"), membership: SetupManagedMembership }),
  Schema.Struct({ kind: Schema.tag("invalid-marker") }),
  Schema.Struct({
    kind: Schema.tag("authored"),
    skitLocator: Schema.String,
    collectionId: Schema.optionalKey(CollectionId),
  }),
  Schema.Struct({ kind: Schema.tag("skills-sh"), source: Schema.String }),
  Schema.Struct({
    kind: Schema.tag("harness"),
    harness: HarnessName,
    origin: HarnessSkillOrigin,
  }),
  Schema.Struct({ kind: Schema.tag("repository"), repository: Schema.String }),
  Schema.Struct({ kind: Schema.tag("unknown") }),
]);

export const SetupSkillInstance = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  aliases: Schema.Array(Schema.String),
  scope: Schema.Literals(["global", "project", "standalone"]),
  harnesses: Schema.Array(HarnessName),
  owner: SetupInstanceOwner,
  contentIdentity: SetupContentIdentity,
  git: SetupGitStatus,
  locks: Schema.Array(SetupLockMatch),
});
export type SetupSkillInstance = typeof SetupSkillInstance.Type;

export const SetupBrokenLink = Schema.Struct({
  path: Schema.String,
  target: Schema.String,
  harnesses: Schema.Array(HarnessName),
});
export type SetupBrokenLink = typeof SetupBrokenLink.Type;

export const SetupSuppressed = Schema.Struct({
  path: Schema.String,
  reason: Schema.Literals(["cache", "dependency", "generated", "build", "skit-state"]),
});
export type SetupSuppressed = typeof SetupSuppressed.Type;

const SetupRepository = Schema.Struct({
  path: Schema.String,
  skills: Schema.Array(Schema.String),
  status: Schema.Literals(["watched", "ignored", "undecided"]),
});

export const RepositoryPolicyResult = Schema.Struct({
  action: Schema.Literals(["list", "watch", "ignore", "forget"]),
  path: Schema.String,
  repositories: Schema.Array(
    Schema.Struct({ path: Schema.String, status: Schema.Literals(["watched", "ignored"]) }),
  ),
});

export const SetupRepositoryConfig = Schema.Struct({
  repository: Schema.String,
  path: Schema.String,
  status: Schema.Literals(["missing", "valid", "malformed", "unsupported"]),
  schema: Schema.optionalKey(Schema.String),
  exclude: Schema.Array(Schema.String),
  collections: Schema.Array(Schema.Struct({ path: Schema.String })),
});
export type SetupRepositoryConfig = typeof SetupRepositoryConfig.Type;

export const SetupAuthoredCollection = Schema.Struct({
  repository: Schema.String,
  descriptorPath: Schema.String,
  remotePath: Schema.String,
  skitLocator: Schema.String,
  origin: Schema.String,
  namespace: Schema.String,
  skit: Schema.String,
  collectionId: Schema.optionalKey(CollectionId),
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
    }),
  ),
});
export type SetupAuthoredCollection = typeof SetupAuthoredCollection.Type;

export const SetupInstalledSkill = Schema.Struct({
  collectionId: Schema.optionalKey(CollectionId),
  collectionDisplayName: Schema.String,
  skillId: SkillId,
  name: Schema.String,
  path: Schema.optionalKey(Schema.String),
  harnesses: Schema.Array(HarnessName),
  status: Schema.Literals(["current", "modified", "missing"]),
});
export type SetupInstalledSkill = typeof SetupInstalledSkill.Type;

/** One copy an update would change, keyed by its path: a copy not yet installed has no record. */
export const InstalledSkillChange = Schema.Struct({
  installedSkillId: Schema.optionalKey(InstalledSkillId),
  skillId: SkillId,
  name: Schema.String,
  path: Schema.String,
  destination: Schema.Literals(["agents", "claude"]),
  baselineHash: Schema.optionalKey(Hash),
  currentHash: Schema.optionalKey(Hash),
  desiredHash: Schema.optionalKey(Hash),
  desiredVersionId: Schema.optionalKey(SkillVersionId),
  evidence: Hash,
  status: Schema.Literals([
    "unchanged",
    "incoming-update",
    "local-only",
    "competing",
    "protected",
    "native-delete",
    "uninstall",
    "install",
  ]),
  metadataChanged: Schema.Boolean,
  reason: Schema.optionalKey(InstalledSkillChangeReason),
});
export type InstalledSkillChange = typeof InstalledSkillChange.Type;
const SetupOnboardingBase = {
  duplicates: Schema.optionalKey(Schema.Array(DuplicateCopy)),
  /** Links at SKIT's own destinations that enabling this skill would replace with copies. */
  destinationLinks: Schema.optionalKey(Schema.Array(Schema.String)),
  name: Schema.String,
  paths: Schema.Array(Schema.String),
  owner: SetupInstanceOwner,
} as const;

const SetupBlockedReason = Schema.Literals([
  "invalid-ownership-marker",
  "content-unhashable",
  "ambiguous-library-match",
  "library-skill-name-mismatch",
  "divergent-copies",
  "contested-lock-claim",
]);

export const SetupOnboardingCandidate = Schema.Union([
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("import-observed-collection"),
    groupKey: Schema.String,
    source: Schema.String,
    lockContentHash: Hash,
    contentAgreement: Schema.Literals(["agrees", "mismatch", "unverifiable"]),
    skillPath: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("bind-existing-entry"),
    subjectId: Schema.String,
    skillVersionId: SkillVersionId,
    collectionDisplayName: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("manage-locally"),
    sourceSelection: Schema.Literal("automatic"),
    sourcePath: Schema.String,
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("manage-locally"),
    sourceSelection: Schema.Literal("required"),
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("harness-owned"),
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("repository-owned"),
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("blocked"),
    reason: SetupBlockedReason,
  }),
  Schema.Struct({
    ...SetupOnboardingBase,
    action: Schema.tag("leave-alone"),
  }),
]);

export const SetupKnownSourceSelection = Schema.Struct({
  name: Schema.String,
  paths: Schema.Array(Schema.String),
  groupKey: Schema.String,
});
export type SetupKnownSourceSelection = typeof SetupKnownSourceSelection.Type;
export type SetupOnboardingCandidate = typeof SetupOnboardingCandidate.Type;

export const SetupScanIssue = Schema.Struct({
  path: Schema.String,
  code: Schema.Literals(["MISSING_ROOT", "MISSING_PATH", "UNREADABLE_PATH"]),
});
export type SetupScanIssue = typeof SetupScanIssue.Type;

/** Collection membership is a setup fact; consumers only choose how to display these groups. */
const SetupCollectionGroups = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({ source: Schema.String, instances: Schema.Array(SetupSkillInstance) }),
  ),
  repositories: Schema.Array(
    Schema.Struct({
      repository: Schema.String,
      root: Schema.String,
      instances: Schema.Array(SetupSkillInstance),
    }),
  ),
  loose: Schema.Array(SetupSkillInstance),
  installed: Schema.Array(
    Schema.Struct({ displayName: Schema.String, skills: Schema.Array(SetupInstalledSkill) }),
  ),
  authored: Schema.Array(
    Schema.Struct({
      ...SetupAuthoredCollection.fields,
      installedSkills: Schema.Array(SetupInstalledSkill),
    }),
  ),
});

export const SetupResult = Schema.Struct({
  operationId: Schema.optionalKey(Schema.String),
  machineConfig: Schema.Struct({
    path: Schema.String,
    machineId: Schema.optionalKey(MachineId),
    displayName: Schema.optionalKey(Schema.NonEmptyString),
    repositoryRoots: Schema.Array(Schema.String),
    repositoryDecisions: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        status: Schema.Literals(["watched", "ignored"]),
      }),
    ),
    persisted: Schema.Boolean,
  }),
  /** Common folders holding Git repositories, reported when no repository root is configured. */
  suggestedRepositoryRoots: Schema.Array(Schema.String),
  probes: Schema.Array(SetupProbe),
  scan: Schema.Struct({
    complete: Schema.Boolean,
    directoriesExamined: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    repositorySearchDepth: Schema.Literal(1),
    missingRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
    issues: Schema.optionalKey(Schema.Array(SetupScanIssue)),
  }),
  repositories: Schema.Array(SetupRepository),
  repositoryConfigs: Schema.Array(SetupRepositoryConfig),
  authoredCollections: Schema.Array(SetupAuthoredCollection),
  installedSkills: Schema.Array(SetupInstalledSkill),
  collectionGroups: SetupCollectionGroups,
  changes: Schema.optionalKey(Schema.Array(InstalledSkillChange)),
  onboarding: Schema.Struct({
    planId: Hash,
    candidates: Schema.Array(SetupOnboardingCandidate),
    /** Inputs for applying the recommendation; absent when the plan needs a review first. */
    apply: Schema.optionalKey(
      Schema.Struct({
        repositoryRoots: Schema.Array(Schema.String),
        needsDuplicateDecision: Schema.Boolean,
      }),
    ),
    /** Exactly what `skit setup --apply <planId>` imports and starts managing. */
    recommended: Schema.Struct({
      sources: Schema.Array(
        Schema.Struct({
          /** Identifies the lockfile claim; display `source` and `names` instead. */
          groupKey: Schema.String,
          source: Schema.String,
          names: Schema.Array(Schema.String),
        }),
      ),
      copies: Schema.Array(Schema.Struct({ name: Schema.String, sourcePath: Schema.String })),
    }),
  }),
  locks: Schema.Array(SetupSkillsLock),
  instances: Schema.Array(SetupSkillInstance),
  brokenLinks: Schema.Array(SetupBrokenLink),
  suppressed: Schema.Array(SetupSuppressed),
});
export type SetupResult = typeof SetupResult.Type;

export const SetupLeftAloneReason = Schema.Literals([
  "import-observed-collection",
  "bind-existing-entry",
  "manage-locally",
  "harness-owned",
  "repository-owned",
  "leave-alone",
  ...SetupBlockedReason.literals,
]);
export type SetupLeftAloneReason = typeof SetupLeftAloneReason.Type;

/** What `skit setup --apply` did: what it brought under SKIT, the copies that resulted, and why
 * every other observed skill was left alone. */
export const SetupApplied = Schema.Struct({
  operationId: Schema.optionalKey(Schema.String),
  removed: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  ),
  recoveryDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  planId: Hash,
  imported: Schema.Array(
    Schema.Struct({ source: Schema.String, names: Schema.Array(Schema.String) }),
  ),
  added: Schema.Array(Schema.Struct({ name: Schema.String, sourcePath: Schema.String })),
  reconnected: Schema.Array(Schema.Struct({ name: Schema.String, sourcePath: Schema.String })),
  installedSkills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      destination: Schema.String,
      path: Schema.String,
      status: Schema.String,
    }),
  ),
  leftAlone: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      paths: Schema.Array(Schema.String),
      reason: SetupLeftAloneReason,
    }),
  ),
  /**
   * With `--duplicates retire-aliases`: where each backed-up symlink and its move record
   * were saved, and any symlink kept because it could not be retired safely.
   */
  aliasRecoveryDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  backupWarnings: Schema.optionalKey(Schema.Array(SetupWarning)),
  aliasesKept: Schema.optionalKey(Schema.Array(SetupWarning)),
});
export type SetupApplied = typeof SetupApplied.Type;
