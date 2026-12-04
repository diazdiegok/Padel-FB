/** Lectura/escritura del repo en GitHub, allowlist del proxy del admin y snapshot en vivo. */
import { adminFixtureRows } from "../../src/lib/fixturer.js";
import {
  DATA_FILE,
  FIXTURE_PATH,
  IMAGE_FILE,
  LIVE_FILES,
  LIVE_SHA_CACHE,
  PAIRS_CONFIG_PATH,
  RESULTS_PATH,
  decodeBase64,
  encodeBase64,
} from "./core.js";

export async function github(env, path, options = {}) {
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  if (!(path === prefix || path.startsWith(`${prefix}/`))) {
    return new Response(JSON.stringify({ message: "Ruta no permitida." }), { status: 403 });
  }
  const method = String(options.method || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH"].includes(method)) {
    return new Response(JSON.stringify({ message: "Método no permitido." }), { status: 405 });
  }
  return fetch(`https://api.github.com${path}`, {
    method,
    cache: options.cache,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "Padel-FB-Worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: method === "GET" ? undefined : options.body,
  });
}

function writableFile(path) {
  return DATA_FILE.test(path) || IMAGE_FILE.test(path);
}

export function parseBody(body) {
  try {
    return JSON.parse(body || "{}");
  } catch {
    return null;
  }
}

// Solo deja pasar lo que usa el admin: leer y escribir datos/fotos y armar commits sobre main.
export function adminRequest(env, path, method, rawBody) {
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  if (!String(path || "").startsWith(`${prefix}/`)) return null;
  const [route, query = ""] = path.slice(prefix.length + 1).split("?");
  if (query && query !== "ref=main") return null;
  const body = method === "GET" ? undefined : parseBody(rawBody);
  if (body === null) return null;

  if (route.startsWith("contents/")) {
    const file = route.slice("contents/".length);
    if (!writableFile(file)) return null;
    if (method === "GET") return { path, method };
    if (method !== "PUT" || typeof body.content !== "string" || !body.message) return null;
    const clean = { message: String(body.message), content: body.content, branch: "main" };
    if (body.sha) clean.sha = String(body.sha);
    return { path: `${prefix}/${route}`, method, body: JSON.stringify(clean) };
  }
  if (route === "git/refs/heads/main") {
    if (method === "GET") return { path, method };
    if (method !== "PATCH" || !/^[0-9a-f]{40}$/.test(body.sha || "")) return null;
    return { path, method, body: JSON.stringify({ sha: body.sha, force: false }) };
  }
  if (/^git\/commits\/[0-9a-f]{40}$/.test(route) && method === "GET") return { path, method };
  if (route === "git/commits" && method === "POST") {
    const sha = /^[0-9a-f]{40}$/;
    const parents = Array.isArray(body.parents) ? body.parents : [];
    if (!sha.test(body.tree || "") || parents.length !== 1 || !sha.test(parents[0])) return null;
    return { path, method, body: JSON.stringify({ message: String(body.message || ""), tree: body.tree, parents }) };
  }
  // Fotos: el blob no toca main hasta que un árbol lo use en public/images/.
  if (route === "git/blobs" && method === "POST") {
    if (body.encoding !== "base64" || typeof body.content !== "string" || !body.content) return null;
    return { path, method, body: JSON.stringify({ content: body.content, encoding: "base64" }) };
  }
  if (route === "git/trees" && method === "POST") {
    const tree = Array.isArray(body.tree) ? body.tree : [];
    const sha = /^[0-9a-f]{40}$/;
    const entryOk = (f) =>
      writableFile(f.path) &&
      f.mode === "100644" &&
      f.type === "blob" &&
      (typeof f.content === "string" || (IMAGE_FILE.test(f.path) && sha.test(f.sha || "")));
    const ok = sha.test(body.base_tree || "") && tree.length > 0 && tree.every(entryOk);
    if (!ok) return null;
    const clean = tree.map((f) =>
      typeof f.content === "string"
        ? { path: f.path, mode: "100644", type: "blob", content: f.content }
        : { path: f.path, mode: "100644", type: "blob", sha: f.sha }
    );
    return { path, method, body: JSON.stringify({ base_tree: body.base_tree, tree: clean }) };
  }
  return null;
}

export async function readData(env, file, fallback) {
  const path = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${file}?ref=main`;
  const res = await github(env, path);
  if (res.status === 404 && fallback !== undefined) return { sha: undefined, json: fallback };
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || "No se pudieron leer los datos.");
  return { sha: data.sha, json: JSON.parse(decodeBase64(data.content)) };
}

export async function writeData(env, file, json, sha, message) {
  const body = { message, content: encodeBase64(JSON.stringify(json, null, 2) + "\n"), branch: "main" };
  if (sha) body.sha = sha;
  const path = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${file}`;
  const saved = await github(env, path, { method: "PUT", body: JSON.stringify(body) });
  if (saved.ok) {
    await forgetLiveSha();
    return true;
  }
  if (saved.status === 409 || saved.status === 422) return false;
  const data = await saved.json().catch(() => ({}));
  throw new Error(data.message || "No se pudo guardar.");
}

/** Un solo commit con varios archivos: o salen todos o no sale ninguno. */
export async function writeFiles(env, files, message) {
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const refRes = await github(env, `${prefix}/git/refs/heads/main`);
  const ref = await refRes.json();
  if (!refRes.ok) throw new Error(ref.message || "No se pudo leer main.");
  const baseSha = ref.object?.sha;
  if (!baseSha) throw new Error("No se encontró el commit actual de main.");

  const commitRes = await github(env, `${prefix}/git/commits/${baseSha}`);
  const baseCommit = await commitRes.json();
  if (!commitRes.ok) throw new Error(baseCommit.message || "No se pudo leer el commit base.");

  const treeRes = await github(env, `${prefix}/git/trees`, {
    method: "POST",
    body: JSON.stringify({
      base_tree: baseCommit.tree.sha,
      tree: files.map((f) => ({
        path: f.path,
        mode: "100644",
        type: "blob",
        content: typeof f.content === "string" ? f.content : JSON.stringify(f.content, null, 2) + "\n",
      })),
    }),
  });
  const tree = await treeRes.json();
  if (!treeRes.ok) throw new Error(tree.message || "No se pudo armar el commit.");

  const newCommitRes = await github(env, `${prefix}/git/commits`, {
    method: "POST",
    body: JSON.stringify({ message, tree: tree.sha, parents: [baseSha] }),
  });
  const newCommit = await newCommitRes.json();
  if (!newCommitRes.ok) throw new Error(newCommit.message || "No se pudo crear el commit.");

  const patchRes = await github(env, `${prefix}/git/refs/heads/main`, {
    method: "PATCH",
    body: JSON.stringify({ sha: newCommit.sha, force: false }),
  });
  if (patchRes.ok) {
    await forgetLiveSha();
    return true;
  }
  if (patchRes.status === 409 || patchRes.status === 422) return false;
  const patch = await patchRes.json().catch(() => ({}));
  throw new Error(patch.message || "No se pudo actualizar main.");
}

export async function forgetLiveSha() {
  try {
    await Promise.all([
      caches.default.delete(LIVE_SHA_CACHE),
      ...PUBLIC_DATA_FILES.map((file) => caches.default.delete(publicDataUrl(file))),
    ]);
  } catch {
    /* el próximo pedido vuelve a leer main */
  }
}

// Lo que leen las páginas públicas (inscripción, horarios) en cada visita. Se guarda
// unos segundos para no pedirle lo mismo a GitHub por cada visitante; al publicar
// desde el admin se borra (en el mismo punto de Cloudflare) y si no vence solo.
const PUBLIC_DATA_SECONDS = 20;
const PUBLIC_DATA_FILES = [PAIRS_CONFIG_PATH, "src/data/site.json", FIXTURE_PATH, RESULTS_PATH];
const publicDataUrl = (file) => `https://padel-fb-api.cache/public-data/v1/${encodeURIComponent(file)}`;

export async function readPublicData(env, file, fallback) {
  const url = publicDataUrl(file);
  try {
    const hit = await caches.default.match(url);
    if (hit) return { sha: undefined, json: await hit.json() };
  } catch {
    /* sin caché: se lee de GitHub */
  }
  const data = await readData(env, file, fallback);
  try {
    await caches.default.put(
      url,
      new Response(JSON.stringify(data.json), {
        headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${PUBLIC_DATA_SECONDS}` },
      })
    );
  } catch {
    /* la próxima visita vuelve a leer */
  }
  return data;
}

export async function readMainSha(env) {
  const hit = await caches.default.match(LIVE_SHA_CACHE);
  if (hit) return hit.text();
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const res = await github(env, `${prefix}/git/refs/heads/main`, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || "No se pudo leer main.");
  const sha = String(data.object?.sha || "");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("No se encontró el commit actual.");
  await caches.default.put(
    LIVE_SHA_CACHE,
    new Response(sha, { headers: { "Cache-Control": "max-age=20" } })
  );
  return sha;
}

export async function liveSnapshot(env, sha) {
  const cacheUrl = `https://padel-fb-api.cache/admin-live/v2/${sha}`;
  const hit = await caches.default.match(cacheUrl);
  if (hit) return hit.json();
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const commitRes = await github(env, `${prefix}/git/commits/${sha}`);
  const commit = await commitRes.json();
  if (!commitRes.ok) throw new Error(commit.message || "No se pudo leer el commit.");
  const treeRes = await github(env, `${prefix}/git/trees/${commit.tree.sha}?recursive=1`);
  const tree = await treeRes.json();
  if (!treeRes.ok) throw new Error(tree.message || "No se pudieron leer los archivos.");
  const files = {};
  if (tree.truncated) {
    await Promise.all(
      LIVE_FILES.map(async ([key, path]) => {
        const file = await readData(env, path, null);
        files[key] = file.json;
      })
    );
  } else {
    const byPath = new Map((tree.tree || []).map((node) => [node.path, node.sha]));
    await Promise.all(
      LIVE_FILES.map(async ([key, path]) => {
        const blobSha = byPath.get(path);
        if (!blobSha) {
          files[key] = null;
          return;
        }
        const blobRes = await github(env, `${prefix}/git/blobs/${blobSha}`);
        const blob = await blobRes.json();
        if (!blobRes.ok) throw new Error(blob.message || "No se pudo leer un archivo.");
        files[key] = JSON.parse(decodeBase64(blob.content));
      })
    );
  }
  files.fixture = adminFixtureRows(files.fixture, files.fixturePending);
  delete files.fixturePending;
  const payload = { sha, files };
  await caches.default.put(
    cacheUrl,
    new Response(JSON.stringify(payload), {
      headers: { "Content-Type": "application/json", "Cache-Control": "max-age=86400" },
    })
  );
  return payload;
}
