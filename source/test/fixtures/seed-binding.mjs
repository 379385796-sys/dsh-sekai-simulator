// Restore and prompt tests start with a binding from an older persisted profile.
// They intentionally bypass the production binding endpoint and its host checks.
export async function seedBinding(service, sessionId, storyId) {
  const binding = { sessionId, storyId, createdAt: 1, updatedAt: 1 }
  const bindings = new Map(service.bindings).set(sessionId, binding)
  await service.persistBindings(bindings)
  return binding
}
