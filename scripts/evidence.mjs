/**
 * Compatibility entry: the implementation lives in `scripts/lib/evidence.mjs`.
 * Existing acceptance scripts import this path; new code should import the lib
 * module directly.
 */
export { PUBLISH_EVIDENCE, evidenceRoot, prepareEvidence, reportEvidence } from './lib/evidence.mjs'
