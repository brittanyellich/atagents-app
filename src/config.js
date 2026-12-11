export function appOrigin(value = "http://127.0.0.1:3000") {
  const url = new URL(value);
  if (
    url.href !== url.origin + "/" ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1")
    )
  ) {
    throw new Error(
      "APP_ORIGIN must be an HTTPS origin or http://127.0.0.1 with an optional port.",
    );
  }
  return url.origin;
}
