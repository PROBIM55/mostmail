/** Accept only the public desktop-client format exported by Google Auth Platform. */
export function readGoogleRegistration(text: string) {
  try {
    const { installed } = JSON.parse(text);
    const id = installed?.client_id;
    const secret = installed?.client_secret;
    if (typeof id === "string" && /^[\w.-]+\.apps\.googleusercontent\.com$/.test(id.trim()) &&
        typeof secret === "string" && secret.trim()) {
      return { googleClientId: id.trim(), googleClientSecret: secret.trim() };
    }
  } catch {
    // Avoid including file contents in parsing errors.
  }
  return null;
}
