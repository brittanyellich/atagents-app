import { createApp } from "./app.js";
import { appOrigin } from "./config.js";

const origin = appOrigin(process.env.APP_ORIGIN);
const port = Number(process.env.PORT || new URL(origin).port || 3000);
const cloud = process.env.ATAGENTS_CLOUDFLARE === "1";

createApp().listen(port, cloud ? "0.0.0.0" : "127.0.0.1", () =>
  console.log("atagents.chat at " + origin),
);
