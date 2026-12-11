// Scripted consent on the agent-app-kit's local vlPDS: signs in with a
// leased disposable account and presses the primary button on each OAuth
// page until the PDS redirects back to the app.

const attr = (tag, name) =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1]?.replaceAll("&amp;", "&");

function primaryForm(html) {
  for (const form of html.match(/<form[\s\S]*?<\/form>/g) ?? []) {
    if (/\bid="pk"/.test(form)) continue;
    const fields = new URLSearchParams();
    for (const input of form.match(/<input\b[^>]*>/g) ?? []) {
      const name = attr(input, "name");
      if (
        !name ||
        (/type="checkbox"/.test(input) && !/\bchecked\b/.test(input))
      )
        continue;
      fields.append(name, attr(input, "value") ?? "");
    }
    const button = (form.match(/<button\b[^>]*>/g) ?? []).find((b) =>
      /class="[^"]*primary/.test(b),
    );
    if (!button) continue;
    if (attr(button, "name"))
      fields.set(attr(button, "name"), attr(button, "value") ?? "");
    return { action: attr(form, "action"), fields };
  }
}

export async function approve(
  authorizeUrl,
  { identifier, password },
  appOrigin,
) {
  const jar = new Map();
  const send = async (url, init = {}) => {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: {
        ...init.headers,
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0].split("=");
      jar.set(name, value);
    }
    return response;
  };
  let url = new URL(authorizeUrl);
  for (let step = 0; step < 10; step++) {
    const page = await send(url);
    if (page.status >= 300 && page.status < 400) {
      url = new URL(page.headers.get("location"), url);
      if (url.origin === appOrigin) return url;
      continue;
    }
    const html = await page.text();
    const form = primaryForm(html);
    if (!form) throw new Error(`No form on ${url.pathname} (${page.status})`);
    if (form.fields.has("password")) {
      form.fields.set("identifier", identifier);
      form.fields.set("password", password);
    }
    const posted = await send(new URL(form.action, url), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.fields,
    });
    if (posted.status < 300 || posted.status >= 400) {
      const text = await posted.text();
      const next = primaryForm(text);
      if (!next)
        throw new Error(`Consent stopped at ${form.action} (${posted.status})`);
      // The response is another form page; resubmit from its URL.
      url = new URL(form.action, url);
      const again = await send(new URL(next.action, url), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: next.fields,
      });
      if (again.status < 300 || again.status >= 400)
        throw new Error(`Consent stopped at ${next.action} (${again.status})`);
      url = new URL(again.headers.get("location"), url);
    } else {
      url = new URL(posted.headers.get("location"), url);
    }
    if (url.origin === appOrigin) return url;
  }
  throw new Error("Consent did not return to the app.");
}
