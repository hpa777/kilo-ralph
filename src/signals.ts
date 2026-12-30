export function registerProcessSignals(handler: (signal: string) => void): () => void {
  const onSigint = (): void => {
    handler("SIGINT")
    process.exit(130)
  }
  const onSigterm = (): void => {
    handler("SIGTERM")
    process.exit(143)
  }
  process.once("SIGINT", onSigint)
  process.once("SIGTERM", onSigterm)
  return () => {
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
  }
}
