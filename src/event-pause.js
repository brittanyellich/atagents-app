const pauseCodes = new Set([
  "DELIVERY_AUTH",
  "HISTORY",
  "HISTORY_AUTH",
  "WATERMARK",
  "DELIVERY_REAUTH",
  "MEMBERSHIP",
  "DISCONNECTED",
  "KEEPALIVE_AUTH",
  "SUBSCRIBE",
  "SlowClient",
]);
export const pauseCode = (value) => (pauseCodes.has(value) ? value : "OTHER");
