import fs from "node:fs";
import path from "node:path";

const BACKUP_PATH = process.env.BACKUP_JSON || "mgt_curriculum_backup.json";
const OUT_DIR = process.env.OUT_DIR || "scout_digests";
const PAGES_DIR = path.join("docs", "scout");
const LEDGER_PATH = path.join(OUT_DIR, "seen_dois.json");
const MAILTO = process.env.CONTACT_EMAIL || "research@example.org";

function extractDois(articles) {
  const dois = new Set();
  for (const a of articles) {
    const hay = `${a.url || ""} ${a.citation || ""}`;
    const matches = hay.match(/10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/g) || [];
    for (const m of matches) dois.add(m.replace(/[.,;)]+$/, "").toLowerCase());
  }
  return [...dois];
}

function extractLeadAuthors(articles) {
  const authors = new Set();
  for (const a of articles) {
    const lead = (a.citation || "").split("(")[0]?.split(",")[0]?.trim();
    if (lead && lead.length > 1 && !/^(American|Group|Journal)/i.test(lead)) {
      authors.add(lead);
    }
  }
  return [...authors].slice(0, 40);
}

async function fetchJson(url) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}mailto=${encodeURIComponent(MAILTO)}`);
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return res.json();
}

function loadLedger() {
  try {
    return new Set(JSON.parse(fs.readFileSync(LEDGER_PATH, "utf8")));
  } catch {
    return new Set();
  }
}

function escapeHtml(s = "") {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function renderCard(item) {
  const meta = [item.matchedAuthor, item.venue, item.year || "n.d."].filter(Boolean).join(" · ");
  const doiLink = item.doi
    ? `<a href="${escapeHtml(item.doi)}" target="_blank" rel="noreferrer">${escapeHtml(item.doi)}</a>`
    : "No DOI";
  return `<article class="card" data-type="${escapeHtml(item.type)}">
    <h3>${escapeHtml(item.title || "Untitled")}</h3>
    <div class="meta">${escapeHtml(meta)}</div>
    <div class="doi">${doiLink}</div>
  </article>`;
}

async function main() {
  const raw = JSON.parse(fs.readFileSync(BACKUP_PATH, "utf8"));
  const articles = Array.isArray(raw) ? raw : raw.articles || [];
  const sinceDate = new Date(Date.now() - 14 * 86400e3).toISOString().slice(0, 10);

  const existingDois = extractDois(articles);
  const seenDois = new Set([...loadLedger(), ...existingDois]);
  const authorNames = extractLeadAuthors(articles);

  // 1. Resolve known DOIs to OpenAlex IDs
  const seedIds = [];
  for (let i = 0; i < existingDois.length; i += 25) {
    const chunk = existingDois.slice(i, i + 25).map((d) => `https://doi.org/${d}`).join("|");
    const data = await fetchJson(
      `https://api.openalex.org/works?filter=doi:${encodeURIComponent(chunk)}&per-page=200`
    );
    for (const w of data.results || []) seedIds.push(w.id.split("/").pop());
  }

  // 2. New works citing your references
  const citingHits = [];
  for (let i = 0; i < seedIds.length; i += 25) {
    const chunk = seedIds.slice(i, i + 25).join("|");
    const data = await fetchJson(
      `https://api.openalex.org/works?filter=cites:${chunk},from_publication_date:${sinceDate}&sort=publication_date:desc&per-page=50`
    );
    for (const w of data.results || []) {
      citingHits.push({
        type: "cites_existing",
        title: w.title,
        year: w.publication_year,
        date: w.publication_date,
        doi: w.doi || "",
        venue: w.primary_location?.source?.display_name || "",
      });
    }
  }

  // 3. New works by cited lead authors
  const authorHits = [];
  for (const name of authorNames.slice(0, 20)) {
    const data = await fetchJson(
      `https://api.openalex.org/works?search=${encodeURIComponent(name)}&filter=from_publication_date:${sinceDate}&sort=publication_date:desc&per-page=10`
    );
    for (const w of data.results || []) {
      const matchesAuthor = (w.authorships || []).some((au) =>
        (au.author?.display_name || "").toLowerCase().includes(name.toLowerCase())
      );
      if (!matchesAuthor) continue;
      authorHits.push({
        type: "by_cited_author",
        matchedAuthor: name,
        title: w.title,
        year: w.publication_year,
        date: w.publication_date,
        doi: w.doi || "",
        venue: w.primary_location?.source?.display_name || "",
      });
    }
  }

  // 4. Related themes
  const topicData = await fetchJson(
    `https://api.openalex.org/works?search=${encodeURIComponent(
      "group psychotherapy countertransference alliance"
    )}&filter=from_publication_date:${sinceDate}&sort=publication_date:desc&per-page=25`
  );
  const topicHits = (topicData.results || []).map((w) => ({
    type: "related_theme",
    title: w.title,
    year: w.publication_year,
    date: w.publication_date,
    doi: w.doi || "",
    venue: w.primary_location?.source?.display_name || "",
  }));

  const allItems = [...citingHits, ...authorHits, ...topicHits];
  const newItems = allItems.filter((item) => {
    const key = (item.doi || item.title || "").trim().toLowerCase();
    if (!key || seenDois.has(key)) return false;
    seenDois.add(key);
    return true;
  });

  // Do nothing if there are no new items
  if (newItems.length === 0) {
    console.log("No new items found. Exiting without changes.");
    return;
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const newCiting = newItems.filter((x) => x.type === "cites_existing");
  const newAuthors = newItems.filter((x) => x.type === "by_cited_author");
  const newTopics = newItems.filter((x) => x.type === "related_theme");

  // This bundle of data is the "payload"
  const payload = {
    generatedAt: new Date().toISOString(),
    sinceDate,
    newCount: newItems.length,
    citingHits: newCiting,
    authorHits: newAuthors,
    topicHits: newTopics,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(PAGES_DIR, { recursive: true });

  fs.writeFileSync(LEDGER_PATH, JSON.stringify([...seenDois], null, 2));
  fs.writeFileSync(path.join(OUT_DIR, `digest-${stamp}.json`), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(PAGES_DIR, "latest.json"), JSON.stringify(payload, null, 2));

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Literature Scout Digest (${stamp})</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 2rem auto; padding: 0 1rem; background: #f7f5f0; color: #1c1917; }
    .controls { display: flex; gap: .5rem; flex-wrap: wrap; margin: 1rem 0; }
    button, input { padding: .5rem .75rem; border-radius: 8px; border: 1px solid #d6d3d1; background: #fff; cursor: pointer; }
    button.active { background: #1c1917; color: #fff; border-color: #1c1917; }
    .card { background: #fff; border: 1px solid #e7e5e4; border-radius: 10px; padding: 1rem; margin-bottom: .75rem; }
    .card h3 { margin: 0 0 .35rem; font-size: 1rem; }
    .meta { font-size: .85rem; color: #57534e; margin-bottom: .4rem; }
    .doi a { font-size: .85rem; color: #065f46; word-break: break-all; }
  </style>
</head>
<body>
  <h1>Weekly Literature Scout</h1>
  <p>Digest: <strong>${stamp}</strong> · Window since <strong>${sinceDate}</strong> · New finds: <strong>${newItems.length}</strong></p>
  <div class="controls">
    <input id="q" type="search" placeholder="Filter title, author, venue..." />
    <button class="active" data-filter="all">All (${newItems.length})</button>
    <button data-filter="cites_existing">Citing (${newCiting.length})</button>
    <button data-filter="by_cited_author">By Authors (${newAuthors.length})</button>
    <button data-filter="related_theme">Related (${newTopics.length})</button>
  </div>
  <div id="list">
    ${newItems.map(renderCard).join("\n")}
  </div>
  <script>
    const q = document.getElementById("q");
    const buttons = [...document.querySelectorAll("button[data-filter]")];
    const cards = [...document.querySelectorAll(".card")];
    let filter = "all";
    function apply() {
      const term = q.value.trim().toLowerCase();
      for (const c of cards) {
        const okType = filter === "all" || c.dataset.type === filter;
        const okText = !term || c.textContent.toLowerCase().includes(term);
        c.style.display = okType && okText ? "" : "none";
      }
    }
    buttons.forEach(b => b.addEventListener("click", () => {
      filter = b.dataset.filter;
      buttons.forEach(x => x.classList.toggle("active", x === b));
      apply();
    }));
    q.addEventListener("input", apply);
  </script>
</body>
</html>`;

  fs.writeFileSync(path.join(PAGES_DIR, "index.html"), html);
  console.log(`Saved ${newItems.length} new items to digest-${stamp}.json and docs/scout/index.html`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
