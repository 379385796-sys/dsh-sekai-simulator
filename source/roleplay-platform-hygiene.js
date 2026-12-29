/**
 * Roleplay-only platform prompt section hygiene.
 *
 * `roleplay-lab` is a deliberately minimal preset and does not mount `tool-skill`.
 * Host CUA therefore cannot use progressive disclosure for these agents
 * (`canDisclose` requires the `skill` tool), and falls back to inlining the full
 * CUA operation guide (~18,300 chars) in every roleplay system prompt.
 *
 * Only the `computer-use:dsh-cua` prompt section is removed, via the SEKAI-only
 * `system-prompt/assemble` branch. The `cua_run_code` tool schema itself is left
 * untouched on purpose: on DSH 0.4.0-rc.1 CUA registers it through a scope-level
 * `tools.include()` on the agent's own scope layer, which `tools.restrict()` explicitly
 * exempts; host `system-prompt/assemble` and `agent/pre-step` also overwrite `tools` /
 * `assembly` after their waterfalls, and `buildRequest` deep-freezes `request.tools`.
 * Claiming to hide that schema through those paths would be a no-op disguised as a
 * feature. Global CUA registration, host config, other presets, and CUA's own
 * permission/approval gates remain completely untouched.
 */
export const ROLEPLAY_PLATFORM_SECTION_NAMES = Object.freeze(['computer-use:dsh-cua'])

/**
 * Drop only CUA prompt sections from an already-assembled SEKAI assembly.
 * Returns the exact input reference when nothing matches so no-op steps and
 * non-SEKAI callers never gain an extra allocation or section churn.
 */
export function filterRoleplayPlatformSections(assembly) {
  if (!assembly || typeof assembly !== 'object' || !Array.isArray(assembly.sections)) return assembly
  const removed = assembly.sections.filter(section => ROLEPLAY_PLATFORM_SECTION_NAMES.includes(section?.name))
  if (removed.length === 0) return assembly
  const removedSet = new Set(removed)
  return {
    ...assembly,
    sections: assembly.sections.filter(section => !removedSet.has(section)),
  }
}
