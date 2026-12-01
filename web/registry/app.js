// Read-only client-side search & inspection viewer for the static public ownership backup.
// Loads ONLY same-origin ./manifest.json, ./ownership.json, and ./holders.json with zero writes.
const GH_BRANCH_BASE = "https://github.com/maximusmaximus/poa-domains";
const EXPLORER_ORIGIN = "https://poadomains.link";
const PAGE_SIZE = 60;

const el = (id) => document.getElementById(id);
const mk = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
};

const shortAddr = (addr) => {
  const s = String(addr || "");
  return s.length > 16 ? `${s.slice(0, 9)}…${s.slice(-5)}` : s;
};

const state = {
  view: "domains",
  query: "",
  filter: "all",
  sort: "name-asc",
  limit: PAGE_SIZE,
  manifest: null,
  domains: [],
  holders: [],
  primaryNames: {},
};

function domainSearchHaystack(d) {
  const p = d.currentProfile || {};
  return [
    d.name,
    d.parent || "",
    d.owner,
    d.deedId,
    d.latestCid || "",
    p.schema || "",
    p.description || "",
    p.poa || "",
    p.btc || "",
    p.eth || "",
    p.image || "",
  ]
    .join(" ")
    .toLowerCase();
}

function holderSearchHaystack(h) {
  return [h.owner, h.primaryName || "", ...(h.roots || []), ...(h.subdomains || [])]
    .join(" ")
    .toLowerCase();
}

function filteredDomains() {
  const q = state.query.trim().toLowerCase();
  const list = state.domains.filter((d) => {
    if (d.retired) return false;
    if (state.filter === "root" && d.kind !== "root") return false;
    if (state.filter === "subdomain" && d.kind !== "subdomain") return false;
    if (state.filter === "profile" && d.currentProfile?.schema !== "poa-domains.profile.v1") return false;
    if (state.filter === "image" && !d.currentProfile?.image) return false;
    if (state.filter === "primary" && !d.isPrimary) return false;
    if (q && !d._haystack.includes(q)) return false;
    return true;
  });

  if (state.sort === "version-desc") {
    list.sort((a, b) => (b.metadataCount || 0) - (a.metadataCount || 0) || (b.version || 0) - (a.version || 0) || a.name.localeCompare(b.name, "en"));
  } else if (state.sort === "owner-asc") {
    list.sort((a, b) => a.owner.localeCompare(b.owner, "en") || a.name.localeCompare(b.name, "en"));
  } else if (state.sort === "sub-first") {
    list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "subdomain" ? -1 : 1) || a.name.localeCompare(b.name, "en"));
  } else {
    list.sort((a, b) => a.name.localeCompare(b.name, "en"));
  }
  return list;
}

function filteredHolders() {
  const q = state.query.trim().toLowerCase();
  return state.holders.filter((h) => !q || h._haystack.includes(q));
}

function addMetaRow(dl, label, value, isCode = false) {
  if (value == null || value === "") return;
  dl.append(mk("dt", label));
  const dd = mk("dd");
  dd.append(isCode ? mk("code", value) : document.createTextNode(String(value)));
  dl.append(dd);
}

function renderDomainCard(d) {
  const card = mk("article", null, "registry-card");

  const top = mk("div", null, "registry-card-top");
  const titleWrap = mk("div", null, "registry-title-wrap");
  const nameLink = mk("a", d.name, "registry-domain-name");
  nameLink.href = `${EXPLORER_ORIGIN}/d/${encodeURIComponent(d.name)}`;
  nameLink.rel = "noreferrer";
  titleWrap.append(nameLink);

  const kindPill = mk("span", d.kind === "subdomain" ? "Subdomain" : "Root", d.kind === "subdomain" ? "pill-poa" : "pill-ok");
  titleWrap.append(kindPill);
  if (d.isPrimary) titleWrap.append(mk("span", "⭐ Main", "pill-info"));
  if (d.currentProfile?.schema === "poa-domains.profile.v1") titleWrap.append(mk("span", "🪪 Profile", "pill-info"));
  if (d.currentProfile?.image) titleWrap.append(mk("span", "🖼️ Avatar URI", "pill-info"));
  top.append(titleWrap);

  const ownerWrap = mk("div", null, "registry-owner-wrap");
  ownerWrap.append(mk("span", "Holder: ", "muted"));
  const ownerLink = mk("a", shortAddr(d.owner), "registry-owner-link");
  ownerLink.href = `${EXPLORER_ORIGIN}/p/${encodeURIComponent(d.owner)}`;
  ownerLink.rel = "noreferrer";
  ownerLink.title = d.owner;
  ownerWrap.append(ownerLink);
  const ownerMain = state.primaryNames[d.owner];
  if (ownerMain && ownerMain !== d.name) {
    ownerWrap.append(mk("span", ` (${ownerMain})`, "muted"));
  }
  top.append(ownerWrap);
  card.append(top);

  const p = d.currentProfile;
  if (p?.description) {
    card.append(mk("p", p.description, "registry-bio"));
  }

  const details = mk("details", null, "registry-details");
  const summary = mk("summary", `Metadata, holder & GitHub history (${d.metadataCount || 0} metadata version${d.metadataCount === 1 ? "" : "s"})`);
  details.append(summary);

  const dl = mk("dl", null, "registry-meta-dl");
  addMetaRow(dl, "Full holder address", d.owner, true);
  if (d.parent) addMetaRow(dl, "Parent domain", d.parent, true);
  addMetaRow(dl, "Deed ID", d.deedId, true);
  addMetaRow(dl, "Generation / Version", `gen ${d.generation ?? 1} · v${d.version ?? 1}`);
  const rightsLabel = typeof d.rights === "string" ? d.rights : d.rights?.kind || "permanent";
  addMetaRow(dl, "Rights", rightsLabel);
  addMetaRow(dl, "Rights hash", d.rightsHash, true);
  if (p) {
    addMetaRow(dl, "Metadata schema", p.schema, true);
    addMetaRow(dl, "Latest CID", d.latestCid, true);
    addMetaRow(dl, "POA address", p.poa, true);
    addMetaRow(dl, "BTC address", p.btc, true);
    addMetaRow(dl, "ETH / Base address", p.eth, true);
    addMetaRow(dl, "Avatar image URI / CID", p.image, true);
  }
  if (Array.isArray(d.records) && d.records.length) {
    addMetaRow(dl, "Attached records", JSON.stringify(d.records), true);
  }
  details.append(dl);

  if (d.file) {
    const links = mk("div", null, "registry-card-links");
    const fileLink = mk("a", "📄 View JSON on GitHub ↗");
    fileLink.href = `${GH_BRANCH_BASE}/blob/registry-backups/${d.file}`;
    fileLink.rel = "noreferrer";
    const histLink = mk("a", "🕒 Git Commit History ↗");
    histLink.href = `${GH_BRANCH_BASE}/commits/registry-backups/${d.file}`;
    histLink.rel = "noreferrer";
    links.append(fileLink, histLink);
    details.append(links);
  }
  card.append(details);
  return card;
}

function renderHolderCard(h) {
  const card = mk("article", null, "registry-card");
  const top = mk("div", null, "registry-card-top");
  const titleWrap = mk("div", null, "registry-title-wrap");
  const ownerLink = mk("a", h.primaryName ? `${h.primaryName} (${shortAddr(h.owner)})` : shortAddr(h.owner), "registry-domain-name");
  ownerLink.href = `${EXPLORER_ORIGIN}/p/${encodeURIComponent(h.owner)}`;
  ownerLink.rel = "noreferrer";
  ownerLink.title = h.owner;
  titleWrap.append(ownerLink);
  titleWrap.append(mk("span", `${h.totalCount} total`, "pill-ok"));
  if (h.rootCount) titleWrap.append(mk("span", `${h.rootCount} root${h.rootCount === 1 ? "" : "s"}`, "pill-info"));
  if (h.subdomainCount) titleWrap.append(mk("span", `${h.subdomainCount} sub${h.subdomainCount === 1 ? "" : "s"}`, "pill-poa"));
  top.append(titleWrap);
  card.append(top);

  const addrLine = mk("p", null, "muted");
  addrLine.append(mk("code", h.owner));
  card.append(addrLine);

  const details = mk("details", null, "registry-details");
  details.append(mk("summary", `Show held domains (${h.totalCount})`));
  const chips = mk("div", null, "registry-domain-chips");
  for (const name of [...(h.roots || []), ...(h.subdomains || [])]) {
    const a = mk("a", name, "registry-chip");
    a.href = `${EXPLORER_ORIGIN}/d/${encodeURIComponent(name)}`;
    a.rel = "noreferrer";
    chips.append(a);
  }
  details.append(chips);
  card.append(details);
  return card;
}

function renderList() {
  const container = el("directoryResults");
  const status = el("directoryStatus");
  const moreBtn = el("loadMoreBtn");
  container.replaceChildren();

  if (state.manifest?.status === "awaiting-first-snapshot" && state.domains.length === 0) {
    status.textContent = "Awaiting the first scheduled 6-hour snapshot from poadomains.link — check the GitHub registry-backups branch or Live Explorer.";
    moreBtn.hidden = true;
    return;
  }

  if (state.view === "domains") {
    const items = filteredDomains();
    const visible = items.slice(0, state.limit);
    status.textContent = `Showing ${visible.length.toLocaleString()} of ${items.length.toLocaleString()} matching active domain${items.length === 1 ? "" : "s"}.`;
    if (visible.length === 0) {
      container.append(mk("p", "No domains match your current search or filter.", "muted"));
    } else {
      const frag = document.createDocumentFragment();
      for (const d of visible) frag.append(renderDomainCard(d));
      container.append(frag);
    }
    moreBtn.hidden = visible.length >= items.length;
    moreBtn.textContent = `Show more (${(items.length - visible.length).toLocaleString()} remaining)`;
  } else {
    const items = filteredHolders();
    const visible = items.slice(0, state.limit);
    status.textContent = `Showing ${visible.length.toLocaleString()} of ${items.length.toLocaleString()} matching holder${items.length === 1 ? "" : "s"}.`;
    if (visible.length === 0) {
      container.append(mk("p", "No holders match your search.", "muted"));
    } else {
      const frag = document.createDocumentFragment();
      for (const h of visible) frag.append(renderHolderCard(h));
      container.append(frag);
    }
    moreBtn.hidden = visible.length >= items.length;
    moreBtn.textContent = `Show more (${(items.length - visible.length).toLocaleString()} remaining)`;
  }
}

function setView(view) {
  state.view = view === "holders" ? "holders" : "domains";
  state.limit = PAGE_SIZE;
  const domBtn = el("viewDomainsBtn");
  const holBtn = el("viewHoldersBtn");
  const isDom = state.view === "domains";
  domBtn.classList.toggle("is-active", isDom);
  domBtn.setAttribute("aria-selected", isDom ? "true" : "false");
  holBtn.classList.toggle("is-active", !isDom);
  holBtn.setAttribute("aria-selected", !isDom ? "true" : "false");
  el("directoryResults").setAttribute("aria-labelledby", isDom ? "viewDomainsBtn" : "viewHoldersBtn");
  el("filterKindWrap").hidden = !isDom;
  el("sortWrap").hidden = !isDom;
  renderList();
}

async function fetchLocalJson(rel) {
  const res = await fetch(rel, { method: "GET", credentials: "omit", redirect: "error", cache: "no-store" });
  if (!res.ok) throw new Error(`Could not load ${rel} (HTTP ${res.status})`);
  return res.json();
}

async function init() {
  el("viewDomainsBtn").addEventListener("click", () => setView("domains"));
  el("viewHoldersBtn").addEventListener("click", () => setView("holders"));
  el("registrySearch").addEventListener("input", (e) => {
    state.query = e.target.value || "";
    state.limit = PAGE_SIZE;
    renderList();
  });
  el("registryFilter").addEventListener("change", (e) => {
    state.filter = e.target.value || "all";
    state.limit = PAGE_SIZE;
    renderList();
  });
  el("registrySort").addEventListener("change", (e) => {
    state.sort = e.target.value || "name-asc";
    state.limit = PAGE_SIZE;
    renderList();
  });
  el("loadMoreBtn").addEventListener("click", () => {
    state.limit += PAGE_SIZE;
    renderList();
  });

  try {
    const [manifest, ownership, holders] = await Promise.all([
      fetchLocalJson("./manifest.json"),
      fetchLocalJson("./ownership.json"),
      fetchLocalJson("./holders.json"),
    ]);
    state.manifest = manifest;
    state.primaryNames = ownership?.primaryNames || {};
    state.domains = (Array.isArray(ownership?.domains) ? ownership.domains : []).map((d) => ({
      ...d,
      _haystack: domainSearchHaystack(d),
    }));
    state.holders = (Array.isArray(holders?.holders) ? holders.holders : []).map((h) => ({
      ...h,
      _haystack: holderSearchHaystack(h),
    }));

    const c = manifest?.counts || ownership?.counts || {};
    el("statActive").textContent = Number(c.active ?? 0).toLocaleString();
    el("statSplit").textContent = `${Number(c.roots ?? 0).toLocaleString()} roots · ${Number(c.subdomains ?? 0).toLocaleString()} subdomains`;
    el("statHolders").textContent = Number(c.uniqueHolders ?? 0).toLocaleString();
    el("statPrimary").textContent = `Main domains: ${Number(c.primaryNames ?? 0).toLocaleString()}`;
    el("statProfiles").textContent = Number(c.withProfile ?? 0).toLocaleString();
    el("statMetaVersions").textContent = `${Number(c.metadataVersions ?? 0).toLocaleString()} metadata versions · ${Number(c.withImageUri ?? 0).toLocaleString()} avatar URIs`;
    el("statSequence").textContent = manifest?.sequence != null ? `#${Number(manifest.sequence).toLocaleString()}` : "—";
    el("statCaptured").textContent = manifest?.capturedAt ? `UTC ${String(manifest.capturedAt).replace("T", " ").replace(/\.\d+Z$/, "Z")}` : "Awaiting snapshot";

    const hashText = manifest?.stateHash ? `stateHash: ${manifest.stateHash}` : "stateHash: pending first live run";
    const coreText = manifest?.coreSha256 ? ` · coreSha256: ${manifest.coreSha256.slice(0, 16)}…` : "";
    el("snapshotProof").textContent = `${hashText}${coreText}`;
    renderList();
  } catch (err) {
    el("directoryStatus").textContent = `⚠️ ${err?.message || "Failed to load public ownership backup."}`;
  }
}

init();
