// Antigravity's own message says what happened; add what to do about it.
export function explain(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/quota|rate.?limit|resource.?exhausted|\b429\b/i.test(message))
    return new Error(`Antigravity usage limit reached. Run /antigravity-usage to see when it resets. (${message})`)
  if (/unauthenticated|unauthorized|log.?in|sign.?in|credential|\b401\b/i.test(message))
    return new Error(`Antigravity needs you to sign in. Run \`agy login\` in a terminal, then try again. (${message})`)
  return error instanceof Error ? error : new Error(message)
}
