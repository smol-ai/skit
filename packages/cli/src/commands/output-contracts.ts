import { DaemonServiceResult } from "../platform/daemon/output.js";
import { DaemonEvent, DaemonStatus } from "@smolai/skit-core/daemon";
import { securityOutputContracts } from "../library/security/output.js";
import { SkillAssessmentDecision, SkillAudit } from "@smolai/skit-core/audit";
import { InvocationMetadataGeneration, SkitValidationDiagnostic } from "@smolai/skit-core/author";
import {
  AuthorSkitDeleteResponse,
  AuthorSkitSummary,
  releasePublishResponseSchema,
} from "@smolai/skit-core/api";
import { Hash } from "@smolai/skit-core/shared";
import { VersionReport } from "../releases.js";
import { CredentialRotationWarning } from "../registry/auth-failures.js";

import { Schema } from "effect";
import { setupOutputContracts } from "../library/setup.js";
import { enableOutputContracts } from "../library/enable.js";
import { recoveryOutputContracts } from "../library/recovery/output.js";
import { historyOutputContracts } from "../library/history/output.js";
import { AuditReportV1Alpha4 } from "@smolai/skit-core/audit";
import { HarnessProbeReport } from "@smolai/skit-core/harnesses";
import { RegistryRemoteChange, RegistryRemoteList } from "../registry/contracts.js";
import { AuthorSyncResult } from "../author/contracts.js";
import { AuthorWatchOutput } from "../author/watch-output.js";
import { removeOutputContracts } from "../library/remove/output.js";
import { checkOutputContracts } from "../library/check/output.js";
import { addOutputContracts } from "../library/add/output.js";
import { updateOutputContracts } from "../library/update/output.js";
import { syncOutputContracts } from "../library/sync.js";
import { listOutputContracts } from "../library/list.js";
import { repositoryOutputContracts } from "../library/repository/output.js";
import { usageOutputContracts } from "../library/usage/output.js";

import { inventoryOutputContracts } from "../library/inventory/output.js";
import { doctorOutputContracts } from "../library/doctor/output.js";

function effectOutput<
  const TId extends string,
  TSchema extends Schema.ConstraintCodec<unknown, unknown, any, any>,
>(id: TId, schema: TSchema) {
  return { id, schema } as const;
}

const effectValidation = Schema.Struct({
  valid: Schema.Boolean,
  status: Schema.Literals(["valid", "valid-with-warnings", "policy-blocked", "invalid"]),
  identity: Schema.Struct({
    slug: Schema.String,
    release: Schema.String,
    releaseContentHash: Hash,
    skills: Schema.Array(Schema.Struct({ name: Schema.String, contentHash: Hash })),
  }),
  diagnostics: Schema.Array(SkitValidationDiagnostic),
  audits: Schema.Record(Schema.String, SkillAudit),
  assessments: Schema.Record(Schema.String, SkillAssessmentDecision),
});

export const outputContracts = {
  daemonService: effectOutput("skit.daemon.service.v1", DaemonServiceResult),
  daemonEvent: effectOutput("skit.daemon.event.v1", DaemonEvent),
  daemonStatus: effectOutput("skit.daemon.status.v1", DaemonStatus),
  authorWatch: effectOutput("skit.author.watch.v1", AuthorWatchOutput),
  setupUndo: setupOutputContracts.setupUndo,
  setupComparison: setupOutputContracts.setupComparison,
  setupReview: setupOutputContracts.setupReview,
  setupFailed: setupOutputContracts.setupFailed,
  recoveryList: recoveryOutputContracts.recoveryList,
  recovery: recoveryOutputContracts.recovery,
  usage: usageOutputContracts.usage,
  versionReport: effectOutput("skit.version.v3", VersionReport),
  version: effectOutput("skit.version.v1", Schema.Struct({ version: Schema.String })),
  completions: effectOutput(
    "skit.completions.v1",
    Schema.Struct({
      shell: Schema.Literals(["bash", "zsh", "fish", "powershell"]),
      script: Schema.String,
    }),
  ),
  init: effectOutput(
    "skit.init.v1",
    Schema.Struct({
      path: Schema.String,
      library_registration: Schema.Literals(["registered", "removed"]),
      discovered: Schema.optionalKey(
        Schema.Struct({
          skills: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          skillEntries: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
          readme: Schema.Boolean,
          git: Schema.Boolean,
          skillsLock: Schema.Struct({
            present: Schema.Boolean,
            entries: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          }),
        }),
      ),
    }),
  ),
  validate: effectOutput("skit.validate.v3", effectValidation),
  authorInvocation: effectOutput(
    "skit.author.invocation.v1",
    Schema.Struct({
      path: Schema.String,
      dryRun: Schema.Boolean,
      generated: Schema.Array(InvocationMetadataGeneration),
    }),
  ),
  authorList: effectOutput(
    "skit.author.list.v2",
    Schema.Struct({
      registry: Schema.String,
      skits: Schema.Array(
        Schema.Struct({
          identity: Schema.String,
          visibility: AuthorSkitSummary.fields.visibility,
          current_revision_id: AuthorSkitSummary.fields.current_revision_id,
          current_revision_published: AuthorSkitSummary.fields.current_revision_published,
          most_recent_release_version: AuthorSkitSummary.fields.most_recent_release_version,
        }),
      ),
    }),
  ),
  authorDelete: effectOutput("skit.author.delete.v2", AuthorSkitDeleteResponse),
  authorPull: effectOutput(
    "skit.author.pull.v1",
    Schema.Struct({
      identity: Schema.String,
      directory: Schema.String,
      revision_id: Schema.String,
      paths: Schema.Array(Schema.String),
    }),
  ),
  add: addOutputContracts.add,
  addPreview: addOutputContracts.addPreview,
  list: listOutputContracts.list,
  securityReview: securityOutputContracts.securityReview,
  securityAccept: securityOutputContracts.securityAccept,
  inventory: inventoryOutputContracts.inventory,
  doctor: doctorOutputContracts.doctor,
  check: checkOutputContracts.check,
  update: updateOutputContracts.update,
  updatePlan: updateOutputContracts.updatePlan,
  installedEdit: updateOutputContracts.installedEdit,
  installedEditPlan: updateOutputContracts.installedEditPlan,
  remove: removeOutputContracts.remove,
  removePlan: removeOutputContracts.removePlan,
  enable: enableOutputContracts.enable,
  enablePlan: enableOutputContracts.enablePlan,
  disable: enableOutputContracts.disable,
  disablePlan: enableOutputContracts.disablePlan,
  publish: effectOutput("skit.publish.v1", releasePublishResponseSchema),
  sync: effectOutput("skit.author.sync.v5", AuthorSyncResult),
  librarySync: syncOutputContracts.librarySync,
  libraryHistory: historyOutputContracts.libraryHistory,
  setup: setupOutputContracts.setup,
  setupApplied: setupOutputContracts.setupApplied,
  repositoryPolicy: repositoryOutputContracts.repositoryPolicy,
  serverBootstrap: effectOutput(
    "skit.server.bootstrap.v1",
    Schema.Struct({
      origin: Schema.String,
      status: Schema.Literals(["complete", "already_complete"]),
    }),
  ),
  authLogin: effectOutput(
    "skit.auth.login.v3",
    Schema.Struct({
      origin: Schema.String,
      tokenPrefix: Schema.String,
      scopes: Schema.Array(Schema.String),
      expiresAt: Schema.optionalKey(Schema.String),
      warning: Schema.optionalKey(CredentialRotationWarning),
      alias: Schema.optionalKey(Schema.String),
      defaultRegistry: Schema.optionalKey(Schema.String),
      alreadyAuthenticated: Schema.optionalKey(Schema.Boolean),
      credentialPath: Schema.optionalKey(Schema.String),
    }),
  ),
  authLoginPending: effectOutput(
    "skit.auth.login.pending.v1",
    Schema.Struct({
      origin: Schema.String,
      /** The code the user enters at `verificationUri`. */
      userCode: Schema.String,
      verificationUri: Schema.String,
      expiresAt: Schema.String,
      /** Run once the user has approved the code; it waits for approval if they have not yet. */
      next: Schema.String,
    }),
  ),
  authStatus: effectOutput(
    "skit.auth.status.v3",
    Schema.Struct({
      credentials: Schema.Array(
        Schema.Struct({
          origin: Schema.String,
          aliases: Schema.Array(Schema.String),
          tokenPrefix: Schema.String,
          scopes: Schema.Array(Schema.String),
          expiresAt: Schema.optionalKey(Schema.String),
          expiry: Schema.Literals(["known", "unknown"]),
          expired: Schema.Boolean,
          isDefault: Schema.Boolean,
          source: Schema.Literals(["environment", "stored"]),
          /** Where the token is kept: an OS store, the 0600 credential file, or the environment. */
          storage: Schema.Literals(["keychain", "secret-service", "file", "environment"]),
        }),
      ),
    }),
  ),
  registryRemote: effectOutput("skit.registry.remote.v1", RegistryRemoteChange),
  registryList: effectOutput("skit.registry.list.v1", RegistryRemoteList),
  authLogout: effectOutput(
    "skit.auth.logout.v1",
    Schema.Struct({ origin: Schema.String, revoked: Schema.Boolean }),
  ),
  feedbackSend: effectOutput(
    "skit.feedback.send.v1",
    Schema.Struct({
      id: Schema.String,
      createdAt: Schema.String,
      recipient: Schema.String,
      signedIn: Schema.Boolean,
      email: Schema.optionalKey(Schema.String),
    }),
  ),
  experimentalHarnessProbe: effectOutput(
    "skit.experimental.harness-probe.v1alpha1",
    HarnessProbeReport,
  ),
  experimentalAuditV1Alpha4: effectOutput("skit.experimental.audit.v1alpha4", AuditReportV1Alpha4),
} as const;

export type AnyOutputContract = (typeof outputContracts)[keyof typeof outputContracts];
type ContractId = AnyOutputContract["id"];
type ContractFor<I extends ContractId> = Extract<AnyOutputContract, { readonly id: I }>;
export type ContractDataOf<C extends AnyOutputContract> = C["schema"]["Type"];
export type ContractDataForId<I extends ContractId> = ContractDataOf<ContractFor<I>>;
export type ContractKey = keyof typeof outputContracts;
export type ContractData<K extends ContractKey> = ContractDataOf<(typeof outputContracts)[K]>;
/** K itself when it names one contract, `never` for a union, so a key cannot pair with another key's data. */
export type SingleContractKey<K extends ContractKey> = {
  [P in K]: [Exclude<K, P>] extends [never] ? P : never;
}[K];
