export const brief = {
  what: 'The staging migration design, which adds a second read path during the cut-over.',
  why: 'The fallback preserves existing reads, and the staging rehearsal passed.',
  risks: 'Two read paths temporarily increase maintenance work.',
  limits: 'Approval permits implementation for `cache-stage-example`, not production deployment.',
}
