export class AgentError extends Error {
  constructor(
    readonly category: "quota" | "authentication" | "timeout" | "connection",
    message: string,
  ) {
    super(message)
    this.name = "AntigravityError"
  }
}

export function explain(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/quota|rate.?limit|resource.?exhausted|\b429\b/i.test(message))
    return new AgentError("quota", "Antigravity usage limit reached. Run /antigravity-usage to see when it resets.")
  if (/stopped responding|did not (answer|acknowledge)|timed out/i.test(message))
    return new AgentError("timeout", message)
  if (/not installed|could not start|CLI stopped|CLI input is closed/i.test(message))
    return new AgentError("connection", "Check your CLI installation and executable path with /antigravity-doctor.")
  if (/unauthenticated|unauthorized|log.?in|sign.?in|credential|\b401\b/i.test(message))
    return new AgentError("authentication", "Run `agy login` in a terminal, then /antigravity-refresh.")
  return error instanceof Error ? error : new Error(message)
}
