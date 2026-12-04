/**
 * Normalize user-entered web addresses before passing them to Chrome.
 * Browser-control navigation deliberately supports only HTTP and HTTPS.
 */
export function normalizeWebUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new Error("Enter a website address.");

  const candidate = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(value)
    ? value
    : `https://${value}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("Enter a valid website address.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS navigation is supported.");
  }
  if (!url.hostname) throw new Error("Enter a valid website address.");

  return url.toString();
}
