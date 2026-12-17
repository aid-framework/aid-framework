/**
 * `@aid-framework/spec` - the AID Framework specification language: the JSON Schema, a
 * position-aware YAML parser, and the local structural rules.
 *
 * It performs no cross-section validation - those are IR build-time gates. The
 * layering is `spec <- ir <- generator-sdk <- generators <- cli`.
 */

export {
  countBySeverity,
  DIAGNOSTIC_CODES,
  type Diagnostic,
  type DiagnosticCode,
  type DiagnosticInit,
  type DiagnosticPath,
  errorDiagnostic,
  formatDiagnostic,
  formatDiagnostics,
  formatPath,
  hasErrors,
  type PathSegment,
  SEVERITIES,
  type Severity,
  type SourcePosition,
  sortDiagnostics,
  warningDiagnostic,
} from './diagnostics.js';
export {
  applyOverlay,
  OVERLAY_DIAGNOSTIC_CODES,
  type OverlayApplyBaseResult,
  type OverlayApplyResult,
  type OverlayDiagnosticCode,
  type OverlayDocument,
  type OverlayParseResult,
  overlayJsonSchema,
  parseOverlay,
  parseOverlayBase,
  serializeResolved,
} from './overlay.js';
export {
  findMalformedTemplate,
  type ParseOptions,
  type ParseResult,
  parseSpecDocument,
} from './parse.js';
export {
  IMAGE_CREDENTIAL_FIELDS,
  IMAGE_REGISTRIES,
  IMAGE_REGISTRY_DESCRIPTORS,
  IMAGE_REGISTRY_FIELDS,
  type ImageCredentialField,
  type ImageRegistry,
  type ImageRegistryField,
  imageRegistry,
  type RegistryAuthKind,
  type RegistryDescriptor,
  type RegistryImageFields,
} from './registries.js';
export { SourceDocument } from './source-document.js';

export {
  AGENT_EVAL_TARGET_MIN_VERSION,
  ALERTS_MIN_VERSION,
  COMPOSITE_STEP_KINDS,
  DECISION_PROVIDER_MIN_VERSION,
  DEFERRED_SECTIONS,
  DEFERRED_STEP_KINDS,
  DEPLOYMENT_IMAGE_MIN_VERSION,
  GATEWAY_MIN_VERSION,
  GATEWAY_POLICY_ENGINE_MIN_VERSION,
  GEMINI_PROVIDER_MIN_VERSION,
  GOOGLE_PROVIDER_MIN_VERSION,
  IDENTITY_VERIFIED_BY_MIN_VERSION,
  KNOWLEDGE_BASE_MIN_VERSION,
  MAX_STEP_DEPTH,
  MODEL_CACHE_MIN_VERSION,
  OBSERVABILITY_EXPORT_CONFIG_MIN_VERSION,
  OBSERVABILITY_MIN_VERSION,
  REFRESH_SCHEDULE_MIN_VERSION,
  RESUME_OWNER_BINDING_MIN_VERSION,
  RESUME_SIGNING_MIN_VERSION,
  RETIRED_STEP_KINDS,
  RETRIEVAL_FILTERS_MIN_VERSION,
  RETRIEVAL_INCREMENTAL_MIN_VERSION,
  RETRIEVAL_REMOTE_SOURCE_MIN_VERSION,
  RETRIEVAL_SEMANTIC_CHUNKING_MIN_VERSION,
  ROUTE_MIN_VERSION,
  RUN_STATE_MIN_VERSION,
  RUNTIME_MIN_VERSION,
  SECTION_MIN_VERSION,
  type SpecVersion,
  SUPPORTED_SECTIONS,
  SUPPORTED_SPEC_VERSIONS,
  SUPPORTED_STEP_KINDS,
  specJsonSchema,
  specVersionAtLeast,
  TRAJECTORY_METRIC_MIN_VERSION,
  type ValidateOptions,
  validateSpec,
} from './validate.js';

import { type Diagnostic, hasErrors, sortDiagnostics } from './diagnostics.js';
import { type ParseOptions, parseSpecDocument } from './parse.js';
import type { SpecVersion } from './validate.js';
import { validateSpec } from './validate.js';

/**
 * The version `aid init` writes and the version every 0.1 fixture stays on. This
 * build also reads 0.2 through `SPEC_VERSION_LATEST` (`SUPPORTED_SPEC_VERSIONS`);
 * the later versions only add sections, so a 0.1 document is unaffected by them.
 */
export const SPEC_VERSION = '0.1';

/** The newest version this build reads. Sections above this are rejected, not ignored. */
export const SPEC_VERSION_LATEST: SpecVersion = '0.42';

export interface SpecCheckResult {
  /** True when no diagnostic has `error` severity. Warnings do not fail a check. */
  ok: boolean;
  /** The parsed value, or `undefined` when the YAML itself could not be parsed. */
  value: unknown;
  /** Sorted, positioned, ready to print. */
  diagnostics: Diagnostic[];
}

/**
 * Parses and validates spec source in one step - the entry point the CLI and the
 * test suite both use. Syntax errors short-circuit semantic validation on purpose.
 */
export function checkSpecText(text: string, options: ParseOptions = {}): SpecCheckResult {
  const parsed = parseSpecDocument(text, options);

  if (hasErrors(parsed.diagnostics)) {
    return {
      ok: false,
      value: parsed.value,
      diagnostics: sortDiagnostics(parsed.diagnostics),
    };
  }

  const diagnostics = sortDiagnostics([
    ...parsed.diagnostics,
    ...validateSpec(parsed.value, { document: parsed.document, file: options.file }),
  ]);

  return { ok: !hasErrors(diagnostics), value: parsed.value, diagnostics };
}
