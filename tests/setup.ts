// The suite must never see real credentials or enable Gemini by accident, so
// the enrichment settings are removed from the environment before any test.
for (
  const name of [
    "GEMINI_API_KEY",
    "GEMINI_ENRICHMENT_TOKEN",
    "ENABLE_GEMINI_ENRICHMENT",
  ]
) {
  delete process.env[name];
}
