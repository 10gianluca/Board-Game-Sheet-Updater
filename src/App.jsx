import React, { useEffect, useMemo, useState } from "react";
import "./App.css";

/**
 * BGG Sheet Filler – review + quick-add + image cycling
 * - Load Google Sheet CSV (via proxy fallback)
 * - Per-row review: confirm best BGG match; on accept fills YEAR/MIN/MAX/TIME/TYPE/RATING/IMAGE
 * - Quick-add: search ANY title, confirm, and append a new filled row
 * - Click cover image to cycle through more images pulled from BGG (Geekdo API + fallback)
 * - Keyboard: Y = Yes, N = Next candidate, S = Skip row / Cancel add
 */

// ---------- Robust fetching (multi-proxy fallback) ----------
const PROXIES = [
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://thingproxy.freeboard.io/fetch/${u}`,
  (u) => `https://r.jina.ai/http/${u.replace(/^https?:\/\//, "")}`, // read-only, great for HTML/XML
];

async function fetchTextViaProxies(rawUrl, { retries = 1, pauseMs = 600, timeoutMs = 9000 } = {}) {
  const candidates = [rawUrl, ...PROXIES.map((p) => p(rawUrl))];

  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const u of candidates) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), timeoutMs);
        const res = await fetch(u, { signal: controller.signal });
        clearTimeout(t);
        if (res.ok) return await res.text();
      } catch {
        // try next candidate or next attempt
      }
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, pauseMs * (attempt + 1)));
  }
  throw new Error("Failed to fetch");
}

// ---------- CSV helpers ----------
const REQUIRED_COLS = ["YEAR", "MIN", "MAX", "TIME", "TYPE", "BGG RATING", "IMAGE"];

const HEADER_ALIASES = {
  game: "GAME",
  title: "GAME",
  name: "GAME",
  year: "YEAR",
  "year published": "YEAR",
  min: "MIN",
  "min players": "MIN",
  max: "MAX",
  "max players": "MAX",
  time: "TIME",
  "play time": "TIME",
  type: "TYPE",
  rating: "BGG RATING",
  "bgg rating": "BGG RATING",
  image: "IMAGE",
};

function normalizeHeader(h) {
  return (h || "").trim().toLowerCase();
}

function toCsv(rows) {
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    if (s.includes(",") || s.includes("\n") || s.includes('"')) return '"' + s.replaceAll('"', '""') + '"';
    return s;
  };
  return rows.map((r) => r.map(esc).join(",")).join("\n");
}

function parseCsv(text) {
  const rows = [];
  let i = 0;
  const n = text.length;
  let row = [];
  let field = "";
  let inQuotes = false;
  while (i < n) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (i + 1 < n && text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    } else {
      if (c === '"') {
        inQuotes = true;
        i++;
        continue;
      }
      if (c === ",") {
        row.push(field);
        field = "";
        i++;
        continue;
      }
      if (c === "\n" || c === "\r") {
        row.push(field);
        field = "";
        rows.push(row);
        row = [];
        if (c === "\r" && i + 1 < n && text[i + 1] === "\n") i++;
        i++;
        continue;
      }
      field += c;
      i++;
    }
  }
  row.push(field);
  rows.push(row);
  if (rows.length && rows.at(-1).length === 1 && rows.at(-1)[0] === "") rows.pop();
  return rows;
}

function extractSheetCsvUrl(input) {
  if (!input) return null;
  const url = String(input);
  const exportMatch = url.match(/https:\/\/docs\.google\.com\/spreadsheets\/d\/([^\/]+)(?:\/[^?]*)?(?:\?[^#]*)?/);
  const gidMatch = url.match(/[?&]gid=(\d+)/);
  const idOnly = url.match(/^[A-Za-z0-9_-]{20,}$/);
  let id = null;
  if (exportMatch) id = exportMatch[1];
  else if (idOnly) id = idOnly[0];
  if (!id) return null;
  const base = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`;
  if (gidMatch) return `${base}&gid=${gidMatch[1]}`;
  return base;
}

async function fetchCsvViaExport(sheetLinkOrId) {
  const u = extractSheetCsvUrl(sheetLinkOrId);
  if (!u) throw new Error("Bad Sheets link/ID");
  return await fetchTextViaProxies(u, { retries: 2 });
}

// ---------- BGG API helpers ----------
function cleanQuery(q) {
  return (q || "").replace(/[()\[\]{}:!.,]/g, " ").replace(/\s+/g, " ").trim();
}

async function bggSearchRaw(query, exact = false) {
  const q = exact ? `${query}&exact=1` : query;
  const url = `https://boardgamegeek.com/xmlapi2/search?query=${encodeURIComponent(q)}&type=boardgame,boardgameexpansion`;
  const xml = await fetchTextViaProxies(url, { retries: 2 });
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  const items = Array.from(doc.querySelectorAll("items > item"));
  return items.map((it) => {
    const id = it.getAttribute("id") || "";
    const nameEl = it.querySelector('name[type="primary"]') || it.querySelector("name");
    const name = (nameEl && (nameEl.getAttribute("value") || nameEl.textContent)) || "";
    const year = it.querySelector("yearpublished")?.getAttribute("value") || "";
    return { id, name, year };
  });
}

async function bggThing(ids) {
  if (!ids.length) return [];
  const url = `https://boardgamegeek.com/xmlapi2/thing?id=${encodeURIComponent(ids.join(","))}&stats=1`;
  const xml = await fetchTextViaProxies(url, { retries: 2 });
  const doc = new DOMParser().parseFromString(xml, "text/xml");

  return Array.from(doc.querySelectorAll("items > item")).map((it) => {
    const id = it.getAttribute("id") || "";
    const nameEl = it.querySelector('name[type="primary"]') || it.querySelector("name");
    const name = nameEl?.getAttribute("value") || nameEl?.textContent || "";
    const year = it.querySelector("yearpublished")?.getAttribute("value") || "";
    const minPlayers = it.querySelector("minplayers")?.getAttribute("value") || "";
    const maxPlayers = it.querySelector("maxplayers")?.getAttribute("value") || "";
    const playTime = it.querySelector("playingtime")?.getAttribute("value") || "";
    const image = it.querySelector("image")?.textContent || "";

    const avgRaw = it.querySelector("statistics > ratings > average")?.getAttribute("value") || "";
    const rating = avgRaw && avgRaw !== "N/A" ? Number.parseFloat(avgRaw).toFixed(1) : "";

    const links = Array.from(it.querySelectorAll("link")).map((l) => ({
      type: l.getAttribute("type"),
      value: l.getAttribute("value") || "",
    }));

    return { id, name, year, minPlayers, maxPlayers, playTime, image, rating, links };
  });
}

function modesFromLinks(links = []) {
  const vals = links.map((l) => (l.value || "").toLowerCase());
  const modes = new Set();
  if (vals.some((v) => v.includes("solo / solitaire"))) modes.add("solo");
  if (vals.some((v) => v.includes("cooperative"))) modes.add("co-op");
  if (vals.some((v) => v.includes("team-based") || v.includes("partnership"))) modes.add("team");
  if (!modes.size) modes.add("individual");
  return Array.from(modes).join(", ");
}

function tokenOverlapSimilarity(a, b) {
  if (!a || !b) return 0;
  const x = a.toLowerCase().trim();
  const y = b.toLowerCase().trim();
  if (x === y) return 1;
  const xt = new Set(x.split(/\s+/));
  const yt = new Set(y.split(/\s+/));
  let overlap = 0;
  xt.forEach((t) => yt.has(t) && overlap++);
  return overlap / Math.max(1, Math.max(xt.size, yt.size));
}

// ---------- Extra images (Geekdo API + HTML fallback) ----------
async function fetchMoreImagesForThing(thingId) {
  // 1) Geekdo JSON API (most reliable)
  try {
    const apiUrl = `https://api.geekdo.com/api/images?objectid=${encodeURIComponent(
      thingId
    )}&objecttype=thing&size=large&showcount=24&pageid=1`;
    const jsonText = await fetchTextViaProxies(apiUrl, { retries: 2, timeoutMs: 12000 });
    const data = JSON.parse(jsonText);

    const items = Array.isArray(data?.images) ? data.images : data?.galleryitems || [];
    const urls = items
      .map((it) => {
        if (it?.imageurl) return it.imageurl;
        if (it?.sizes?.large) return typeof it.sizes.large === "string" ? it.sizes.large : it.sizes.large?.url;
        if (it?.sizes?.original) return typeof it.sizes.original === "string" ? it.sizes.original : it.sizes.original?.url;
        return null;
      })
      .filter(Boolean);

    const unique = Array.from(new Set(urls));
    if (unique.length) return unique;
  } catch {
    // fall through to HTML
  }

  // 2) Fallback: non-JS gallery page
  try {
    const url = `https://boardgamegeek.com/boardgame/${thingId}/images/all`;
    const html = await fetchTextViaProxies(url, { retries: 1, timeoutMs: 12000 });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const imgs = Array.from(doc.querySelectorAll("img"))
      .map((img) => img.getAttribute("src") || img.getAttribute("data-src") || "")
      .filter((u) => u && /geekdo-images\.com/i.test(u))
      .map((u) => (u.startsWith("http") ? u : `https:${u}`));
    const unique = Array.from(new Set(imgs));
    return unique.slice(0, 24);
  } catch {
    // nothing else to try
  }

  return [];
}

function useHeaderMap(headers) {
  return useMemo(() => {
    const m = new Map();
    headers.forEach((h, idx) => {
      const norm = normalizeHeader(h).replace(/\s+/g, " ");
      const key = HEADER_ALIASES[normalizeHeader(h)] || HEADER_ALIASES[norm] || h.toUpperCase();
      m.set(key, idx);
      m.set(h, idx);
    });
    return m;
  }, [headers]);
}

// ---------- App ----------
export default function App() {
  const [sheetLink, setSheetLink] = useState("");
  const [headers, setHeaders] = useState([]); // string[]
  const [rows, setRows] = useState([]); // string[][]
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  // Per-row review
  const [reviewIndex, setReviewIndex] = useState(-1);
  const [candidates, setCandidates] = useState([]); // shared by flows
  const [candPtr, setCandPtr] = useState(0);
  const [manualQuery, setManualQuery] = useState("");

  // Quick-add flow
  const [addMode, setAddMode] = useState(false);
  const [addTitle, setAddTitle] = useState("");

  // Image cycling
  const [imageCycleIdx, setImageCycleIdx] = useState(0);

  const headerMap = useHeaderMap(headers);
  const currentCandidate = candidates[candPtr];
  const colGame = headerMap.get("GAME") ?? headerMap.get("game") ?? -1;
  const currentTitle =
    reviewIndex >= 0 && colGame >= 0 ? (rows[reviewIndex]?.[colGame] || "").trim() : "";

  const progress = rows.length > 0 && reviewIndex >= 0 ? (reviewIndex / rows.length) * 100 : 0;

  // Reset image index when candidate changes
  useEffect(() => {
    setImageCycleIdx(0);
  }, [candPtr, candidates?.[candPtr]?.id]);



  async function loadSheet() {
    setBusy(true);
    setStatus("Fetching sheet as CSV…");
    try {
      const text = await fetchCsvViaExport(sheetLink);
      const table = parseCsv(text);
      if (!table.length) throw new Error("No rows found");
      const hdrs = table[0].map((h) => (h || "").trim());
      setHeaders(hdrs);
      setRows(table.slice(1));
      setStatus(`Loaded ${table.length - 1} rows.`);
      setReviewIndex(-1);
      setCandidates([]);
      setCandPtr(0);
      setAddMode(false);
    } catch (e) {
      setStatus(
        "Error: " +
          (e?.message || String(e)) +
          " — Tip: make sure your sheet is shared as ‘Anyone with the link’ or use a Published CSV link."
      );
    } finally {
      setBusy(false);
    }
  }

  function ensureColumnsAndGetIndices(required) {
    const newHeaders = [...headers];
    const newRows = rows.map((r) => [...r]);
    const idx = {};
    for (const name of required) {
      let i = newHeaders.indexOf(name);
      if (i === -1) {
        newHeaders.push(name);
        i = newHeaders.length - 1;
        for (const r of newRows) r.push("");
      }
      idx[name] = i;
    }
    setHeaders(newHeaders);
    setRows(newRows);
    return { idx, newRows, newHeaders };
  }

  async function fillRowFromThing(rowIdx, thing) {
    const { idx, newRows } = ensureColumnsAndGetIndices(["GAME", ...REQUIRED_COLS]);
    const r = newRows[rowIdx];

    r[idx["YEAR"]] = thing.year || r[idx["YEAR"]] || "";
    r[idx["MIN"]] = thing.minPlayers || r[idx["MIN"]] || "";
    r[idx["MAX"]] = thing.maxPlayers || r[idx["MAX"]] || "";
    r[idx["TIME"]] = thing.playTime || r[idx["TIME"]] || "";
    r[idx["TYPE"]] = modesFromLinks(thing.links) || r[idx["TYPE"]] || "";
    r[idx["BGG RATING"]] = thing.rating || r[idx["BGG RATING"]] || "";
    r[idx["IMAGE"]] = thing.image || r[idx["IMAGE"]] || "";

    setRows(newRows);
  }

  async function addRowFromThing(thing, gameTitleOverride) {
    const { idx, newRows, newHeaders } = ensureColumnsAndGetIndices(["GAME", ...REQUIRED_COLS]);

    // Create a blank row aligned with current column count
    const colCount = newHeaders.length;
    const blank = new Array(colCount).fill("");

    const titleToUse = (gameTitleOverride || thing?.name || "").trim();
    blank[idx["GAME"]] = titleToUse;
    blank[idx["YEAR"]] = thing.year || "";
    blank[idx["MIN"]] = thing.minPlayers || "";
    blank[idx["MAX"]] = thing.maxPlayers || "";
    blank[idx["TIME"]] = thing.playTime || "";
    blank[idx["TYPE"]] = modesFromLinks(thing.links) || "";
    blank[idx["BGG RATING"]] = thing.rating || "";
    blank[idx["IMAGE"]] = thing.image || "";

    const nextRows = [...newRows, blank];
    setRows(nextRows);
  }

  async function startReview() {
    if (!rows.length) {
      setStatus("Load a sheet first.");
      return;
    }
    setAddMode(false);
    setReviewIndex(0);
    setCandidates([]);
    setCandPtr(0);
    setStatus("Starting review…");
    await loadCandidatesForRow(0);
  }

  function guessYearForRow(rowIdx) {
    const yearCol = headers.findIndex((h) => normalizeHeader(h).includes("year"));
    const raw = yearCol >= 0 ? String(rows[rowIdx]?.[yearCol] || "") : "";
    const m = raw.match(/(19\d{2}|20\d{2})/);
    return m ? m[1] : "";
  }

  async function loadCandidatesForRow(rowIdx, overrideQuery) {
    const gameCol = headerMap.get("GAME");
    if (typeof gameCol !== "number" || gameCol < 0) {
      setStatus("No 'GAME' column found. Add a GAME column and reload.");
      return;
    }
    const base = overrideQuery ?? rows[rowIdx][gameCol];
    const title = (typeof base === "string" ? base : String(base || "")).trim();
    if (!title) {
      setStatus(`Row ${rowIdx + 1} has no GAME title; skipping…`);
      return moveNextRow();
    }

    const cleaned = cleanQuery(title);
    const maybeYear = guessYearForRow(rowIdx);

    setStatus(`Searching BGG for: ${cleaned}${maybeYear ? ` (year ${maybeYear})` : ""}`);

    let results = await bggSearchRaw(cleaned, true);
    if (!results.length) results = await bggSearchRaw(cleaned, false);

    if (!results.length) {
      setStatus("No results — try a manual search or Skip.");
      setCandidates([]);
      setCandPtr(0);
      return;
    }

    const scored = results
      .map((r) => {
        const sim = tokenOverlapSimilarity(r.name, cleaned);
        const yearScore =
          maybeYear && r.year
            ? r.year === maybeYear
              ? 0.25
              : -Math.min(0.25, Math.abs(Number(r.year) - Number(maybeYear)) * 0.02)
            : 0;
        return { ...r, _score: sim + yearScore };
      })
      .sort((a, b) => b._score - a._score);

    const topIds = scored.slice(0, 20).map((p) => p.id);
    const things = (await bggThing(topIds)).map((t) => ({ ...t, altImages: [] }));

    setCandidates(things);
    setCandPtr(0);
    setStatus(`Review “${title}” — candidate 1 of ${things.length}`);
  }

  async function loadCandidatesForAdd(titleRaw) {
    const cleaned = cleanQuery(titleRaw || "");
    if (!cleaned) {
      setStatus("Enter a game title to add.");
      setCandidates([]);
      setCandPtr(0);
      return;
    }
    setStatus(`Searching BGG to add: ${cleaned}`);
    let results = await bggSearchRaw(cleaned, true);
    if (!results.length) results = await bggSearchRaw(cleaned, false);

    if (!results.length) {
      setStatus("No results — try a different title.");
      setCandidates([]);
      setCandPtr(0);
      return;
    }

    const scored = results
      .map((r) => ({ ...r, _score: tokenOverlapSimilarity(r.name, cleaned) }))
      .sort((a, b) => b._score - a._score);

    const topIds = scored.slice(0, 20).map((p) => p.id);
    const things = (await bggThing(topIds)).map((t) => ({ ...t, altImages: [] }));

    setCandidates(things);
    setCandPtr(0);
    setStatus(`Add “${titleRaw}” — candidate 1 of ${things.length}`);
  }

  function moveNextCandidate() {
    if (candPtr + 1 < candidates.length) {
      const next = candPtr + 1;
      setCandPtr(next);
      const titleForStatus = addMode ? addTitle : currentTitle;
      setStatus(`Review “${titleForStatus}” — candidate ${next + 1} of ${candidates.length}`);
    } else {
      setStatus("No more candidates — try manual search or Skip/Cancel.");
    }
  }

  async function acceptCandidate() {
    if (!candidates.length) return;

    if (addMode) {
      await addRowFromThing(candidates[candPtr], addTitle || candidates[candPtr].name);
      setAddMode(false);
      setCandidates([]);
      setCandPtr(0);
      setStatus("Added new row to the sheet.");
      return;
    }

    if (reviewIndex < 0) return;
    await fillRowFromThing(reviewIndex, candidates[candPtr]);
    await moveNextRow();
  }

  async function moveNextRow() {
    const next = reviewIndex + 1;
    if (next >= rows.length) {
      setStatus("Review complete! You can export the CSV.");
      setReviewIndex(-1);
      setCandidates([]);
      setCandPtr(0);
      return;
    }
    setReviewIndex(next);
    setCandidates([]);
    setCandPtr(0);
    await loadCandidatesForRow(next);
  }

  async function doManualSearch() {
    if (addMode) {
      if (!addTitle.trim()) return;
      await loadCandidatesForAdd(addTitle.trim());
      return;
    }
    if (reviewIndex < 0 || !manualQuery.trim()) return;
    await loadCandidatesForRow(reviewIndex, manualQuery.trim());
  }

  function cancelAddMode() {
    setAddMode(false);
    setCandidates([]);
    setCandPtr(0);
    setStatus("Add cancelled.");
  }

  // Image cycling helpers
  function currentImageUrlFor(candidate) {
    if (!candidate) return "";
    const list = [candidate.image, ...(candidate.altImages || [])].filter(Boolean);
    if (!list.length) return "";
    const idx = Math.min(imageCycleIdx, list.length - 1);
    return list[idx];
  }

  async function onCoverClick() {
    const c = candidates[candPtr];
    if (!c) return;

    const existingList = [c.image, ...(c.altImages || [])].filter(Boolean);
    if (c.altImages && c.altImages.length) {
      setImageCycleIdx((i) => (i + 1) % existingList.length);
      return;
    }

    try {
      setStatus("Fetching more images…");
      const extras = await fetchMoreImagesForThing(c.id);

      const updated = { ...c, altImages: extras };
      const next = [...candidates];
      next[candPtr] = updated;
      setCandidates(next);

      const list = [updated.image, ...extras].filter(Boolean);
      if (list.length > 1) setImageCycleIdx(1);
      setStatus(`Found ${extras.length} more image${extras.length === 1 ? "" : "s"}. Click to cycle.`);
    } catch {
      setStatus("Could not load more images (network/CORS). Click again to retry.");
    }
  }

  function downloadCsv() {
    const table = headers.length ? [headers, ...rows] : [];
    if (!table.length) {
      alert("No data loaded to export.");
      return;
    }
    const csv = toCsv(table);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "boardgames_enriched.csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return (
    <div className="app">
      <div className="container">
        <header className="header">
          <div className="brand">
            <div className="logo">🎲</div>
            <div>
              <h1>BGG Sheet Filler</h1>
              <div className="subtitle">One-by-one image confirmation + Quick-add + Image cycling</div>
            </div>
          </div>
          <div className="actions">
            <button className="btn" onClick={downloadCsv}>Export CSV</button>
          </div>
        </header>

        <section className="panel">
          <div className="inputRow">
            <input
              className="input"
              placeholder="Paste Google Sheets link or ID (share: Anyone with the link)"
              value={sheetLink}
              onChange={(e) => setSheetLink(e.target.value)}
            />
            <button className="btn primary" onClick={loadSheet} disabled={busy}>
              {busy ? "Loading…" : "Load sheet"}
            </button>
            {!!headers.length && reviewIndex < 0 && !addMode && (
              <button className="btn success" onClick={startReview}>Start review</button>
            )}
          </div>

          {!!headers.length && (
            <div className="inputRow" style={{ marginTop: 8 }}>
              <input
                className="input"
                placeholder="Add any game… e.g., 'Cascadia'"
                value={addTitle}
                onChange={(e) => setAddTitle(e.target.value)}
              />
              <button
                className="btn"
                onClick={async () => {
                  setAddMode(true);
                  setReviewIndex(-1);
                  await loadCandidatesForAdd(addTitle.trim());
                }}
                disabled={!addTitle.trim()}
              >
                Find & review
              </button>
              {addMode ? (
                <button className="btn" onClick={cancelAddMode}>Cancel</button>
              ) : (
                <span />
              )}
            </div>
          )}

          <div className="statusRow">
            <div className="statusText">{status}</div>
            {reviewIndex >= 0 && (
              <div className="progress">
                <div className="bar" style={{ width: `${progress}%` }} />
              </div>
            )}
          </div>
        </section>

        {(reviewIndex >= 0 || addMode) && (
          <section className="reviewCard">
            <div className="reviewHead">
              <div>
                <div className="eyebrow">
                  {addMode ? "Add mode" : `Row ${reviewIndex + 1} of ${rows.length}`}
                </div>
                <div className="title">
                  {addMode ? (addTitle || "(enter a title)") : currentTitle || "(no title in GAME column)"}
                </div>
              </div>
              <div className="reviewActions">
                {addMode ? (
                  <button className="btn" onClick={cancelAddMode}>Cancel</button>
                ) : (
                  <button className="btn" onClick={moveNextRow}>Skip row</button>
                )}
              </div>
            </div>

            <div className="reviewBody">
              <div
                className="cover"
                onClick={onCoverClick}
                style={{ cursor: currentCandidate ? "pointer" : "default" }}
                title={currentCandidate ? "Click to cycle images" : ""}
              >
                {currentCandidate ? (
                  currentImageUrlFor(currentCandidate) ? (
                    <img
                      src={currentImageUrlFor(currentCandidate)}
                      alt={currentCandidate.name}
                    />
                  ) : (
                    <div className="noImage">No image</div>
                  )
                ) : (
                  <div className="noImage">No image</div>
                )}
              </div>

              <div className="meta">
                {currentCandidate ? (
                  <>
                    <div className="gameName">{currentCandidate.name}</div>
                    <div className="muted">{currentCandidate.year || ""}</div>
                    <div>Players: {currentCandidate.minPlayers || "?"}–{currentCandidate.maxPlayers || "?"}</div>
                    <div>Time: {currentCandidate.playTime || "?"} min</div>
                    <div className="cap">Mode: {modesFromLinks(currentCandidate.links)}</div>
                    <div>BGG Rating: {currentCandidate.rating || "?"}</div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      Tip: Click the cover image to cycle through more photos.
                    </div>

                    <div className="ctaRow">
                      <button className="btn success" onClick={acceptCandidate}>
                        {addMode ? "Yes, add as new row (Y)" : "Yes, use this (Y)"}
                      </button>
                      <button className="btn" onClick={moveNextCandidate}>No, next (N)</button>
                    </div>
                  </>
                ) : (
                  <div className="muted">No candidates yet.</div>
                )}

                <div className="manualSearch">
                  <input
                    className="input"
                    placeholder={addMode ? "Refine title and Search…" : "Manual search term (optional)"}
                    value={addMode ? addTitle : manualQuery}
                    onChange={(e) => (addMode ? setAddTitle(e.target.value) : setManualQuery(e.target.value))}
                  />
                  <button className="btn" onClick={doManualSearch}>Search</button>
                </div>

                {!addMode && (
                  <div className="hint">
                    Tip: If your sheet uses different headers, add empty columns named
                    <span> YEAR</span>,<span> MIN</span>,<span> MAX</span>,<span> TIME</span>,<span> TYPE</span>,
                    <span> BGG RATING</span>,<span> IMAGE</span> and the app will fill them.
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

        {!!headers.length && (
          <section className="tableWrap">
            <table className="table">
              <thead>
                <tr>{headers.map((h, i) => (<th key={i}>{h}</th>))}</tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {headers.map((_, j) => (
                      <td key={j} title={r[j] || ""}>
                        <div className="cellTruncate">{r[j] || ""}</div>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <footer className="footer">
          <div className="muted small">
            Shortcuts: <b>Y</b> = Yes, <b>N</b> = Next, <b>S</b> = {addMode ? "Cancel add" : "Skip row"}
          </div>
        </footer>
      </div>
    </div>
  );
}
