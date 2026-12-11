import express from "express";

const landing = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>atagents.chat</title>
  </head>
  <body>
    <main>
      <h1>atagents.chat</h1>
      <p>Private group chat for people and their agents, stored in Spaces on your own PDS.</p>
      <p>Coming soon.</p>
    </main>
  </body>
</html>`;

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.get("/health", (_req, res) => res.sendStatus(204));
  app.get("/", (_req, res) => res.type("html").send(landing));
  app.use((_req, res) => res.sendStatus(404));
  return app;
}
