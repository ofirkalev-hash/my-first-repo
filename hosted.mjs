// Hosted deployment. Survey and response files stay in the private object bucket.
const uuid = /^[0-9a-f-]{36}$/;
const reply = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
async function owner(request, env) {
  const key = request.headers.get("X-Survey-Key") || "";
  if (!/^[a-f0-9]{64}$/.test(key)) return false;
  const hash = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
    ),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
  return (
    (await env.BUCKET.get("owner.json"))?.text().then((t) => t === hash) ??
    false
  );
}
async function files(bucket, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : null;
  } while (cursor);
  return keys.sort();
}
async function read(bucket, k) {
  const o = await bucket.get(k);
  return o ? o.json() : null;
}
async function save(bucket, k, x) {
  await bucket.put(k, JSON.stringify(x));
}
function accepts(q, x) {
  if (x === "" || (Array.isArray(x) && !x.length)) return !q.req;
  if (x?.voice)
    return (
      [5, 6].includes(q.k) &&
      typeof x.voice === "string" &&
      /^data:audio\/(webm|mp4|ogg|mpeg|wav|x-wav|x-m4a|aac);base64,[A-Za-z0-9+/]+=*$/.test(
        x.voice,
      )
    );
  if (q.k === 2)
    return (
      Array.isArray(x) &&
      x.every((v) => q.o.split("\n").includes(v)) &&
      new Set(x).size === x.length
    );
  if (typeof x !== "string" || !x.trim() || x.length > 5000) return false;
  return (
    [0, 6].includes(q.k) ||
    (q.k === 1 && q.o.split("\n").includes(x)) ||
    (q.k === 3 && /^[1-5]$/.test(x)) ||
    (q.k === 4 &&
      [
        "כלל לא מסכימ/ה",
        "לא מסכימ/ה",
        "ללא עמדה לכאן או לכאן",
        "מסכימ/ה",
        "מסכימ/ה מאוד",
      ].includes(x))
  );
}
export default {
  async fetch(req, env) {
    try {
      const u = new URL(req.url),
        b = env.BUCKET;
      if (["/", "/index.html"].includes(u.pathname))
        return new Response(HTML, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Permissions-Policy": "microphone=(self), camera=(self)",
          },
        });
      if (!b) return reply({}, 503);
      const [, api, action, id, rid, n] = u.pathname.split("/");
      if (api !== "api") return reply({}, 404);
      const post = req.method === "POST";
      if (
        post &&
        (req.headers.get("Content-Type") !== "application/json" ||
          (req.headers.get("Origin") && req.headers.get("Origin") !== u.origin))
      )
        return reply({}, 403);
      if (+req.headers.get("Content-Length") > 12000000) return reply({}, 413);
      if (action === "configured")
        return reply({ ready: !!(await b.head("owner.json")) });
      if (action === "setup" && post) {
        const key = req.headers.get("X-Survey-Key") || "";
        if (!/^[a-f0-9]{64}$/.test(key)) return reply({}, 400);
        const hash = Array.from(
          new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(key),
            ),
          ),
          (x) => x.toString(16).padStart(2, "0"),
        ).join("");
        if (
          !(await b.put("owner.json", hash, {
            onlyIf: { etagDoesNotMatch: "*" },
          }))
        )
          return reply({}, 409);
        return reply({ ok: true });
      }
      if (!["survey", "answer"].includes(action) && !(await owner(req, env)))
        return reply({}, 403);
      const body = post ? await req.json() : null;
      if (action === "publish" && post && body.title && body.qs?.length) {
        const sid = crypto.randomUUID();
        await save(b, "forms/" + sid, { ...body, ai: false });
        await save(b, "info/" + sid, {
          title: body.title,
          id: sid,
          created: Date.now(),
        });
        return reply({ id: sid }, 201);
      }
      if (action === "list") {
        let out = [];
        for (const k of await files(b, "info/")) {
          const meta = await read(b, k);
          out.push({
            ...meta,
            count: (await files(b, "rows/" + meta.id + "/")).length,
          });
        }
        return reply(out.sort((a, b) => b.created - a.created));
      }
      if (!uuid.test(id)) return reply({}, 404);
      const survey = await read(b, "forms/" + id);
      if (!survey) return reply({}, 404);
      if (action === "survey") return reply(survey);
      const prefix = "rows/" + id + "/";
      if (
        action === "answer" &&
        post &&
        body.consent === true &&
        Array.isArray(body.a) &&
        body.a.length === survey.qs.length &&
        survey.qs.every((q, i) => accepts(q, body.a[i]))
      ) {
        const uid = Date.now() + "-" + crypto.randomUUID(),
          a = [];
        for (const [j, x] of body.a.entries()) {
          if (x?.voice) {
            await save(b, "voice/" + id + "/" + uid + "/" + j, x.voice);
            a.push({ voice: true });
          } else a.push(x);
        }
        await save(b, prefix + uid, { uid, a, consent: true, text: [] });
        return reply({ ok: true }, 201);
      }
      if (action === "data") {
        const rows = [];
        const keys = await files(b, prefix);
        for (let i = 0; i < keys.length; i += 10)
          rows.push(
            ...(await Promise.all(
              keys.slice(i, i + 10).map((k) => read(b, k)),
            )),
          );
        return reply({ s: survey, rows });
      }
      if (!/^\d{13}-[a-f\d-]{36}$/.test(rid) || !/^\d+$/.test(n))
        return reply({}, 400);
      const obj = await b.get(prefix + rid),
        row = await obj?.json();
      if (!row?.a[n]?.voice) return reply({}, 404);
      if (action === "voice")
        return reply({
          voice: await read(b, "voice/" + id + "/" + rid + "/" + n),
        });
      if (
        action === "transcript" &&
        post &&
        typeof body.text === "string" &&
        body.text.length <= 20000
      ) {
        row.text[n] = body.text;
        if (
          !(await b.put(prefix + rid, JSON.stringify(row), {
            onlyIf: { etagMatches: obj.etag },
          }))
        )
          return reply({}, 409);
        return reply({ ok: true });
      }
      return reply({}, 400);
    } catch {
      return reply({}, 500);
    }
  },
};
