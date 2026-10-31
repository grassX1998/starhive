/**
 * Evidence output policy shared by acceptance/assertion scripts.
 *
 * Default runs write to `.tmp/evidence/<scope>` (gitignored) so regression
 * reruns never dirty the tracked repository. Set `PUBLISH_EVIDENCE=1` to write
 * into `docs/evidence/<scope>`: the entries this run rewrites are cleared
 * first, and the published file list is printed at the end.
 *
 * @module scripts/lib/evidence
 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'

export const PUBLISH_EVIDENCE = process.env.PUBLISH_EVIDENCE === '1'

/** Output root for one scope: tracked docs only when publishing. */
export function evidenceRoot(repo, scope) {
  return PUBLISH_EVIDENCE
    ? join(repo, 'docs', 'evidence', scope)
    : join(repo, '.tmp', 'evidence', scope)
}

/** Create the output root and clear the entries this run will rewrite. */
export function prepareEvidence(root, clear = []) {
  for (const entry of clear) rmSync(join(root, entry), { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
}

function listFiles(dir, root) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? listFiles(path, root) : [relative(root, path)]
    })
    .sort()
}

/** Closing line: the `.tmp` hint, or the published manifest. */
export function reportEvidence(repo, root) {
  const shown = relative(repo, root)
  if (!PUBLISH_EVIDENCE) {
    console.log(`evidence: ${shown}（未发布，PUBLISH_EVIDENCE=1 可发布）`)
    return
  }
  console.log(`published: ${shown}`)
  for (const file of listFiles(root, root)) console.log(`  ${join(shown, file)}`)
}
