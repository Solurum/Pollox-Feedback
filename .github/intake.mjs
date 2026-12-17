// Scheduled on main only. No PR code, shell interpolation or diagnostic access.
const { GH_TOKEN, PROJECT, SYNC } = process.env;
const relay = "https://pollox-feedback.staelensjan.workers.dev/v1";
const repo = "https://api.github.com/repos/Solurum/Pollox-Feedback";
async function request(url, token, method = "GET", data) {
  const response = await fetch(url, {
    method, redirect: "error", signal: AbortSignal.timeout(url === relay + "/pending" ? 100000 : 20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json",
      "x-github-api-version": "2026-03-10", "user-agent": "Pollox-feedback-sync" },
    body: JSON.stringify(data)
  });
  if (!response.ok) throw new Error(method + " " + new URL(url).hostname + " returned " + response.status);
  if (response.headers.get("X-Feedback-Deferred") === "1")
    console.warn("::warning::Daily AI limit reached. Feedback is queued for the next UTC day.");
  return response.json();
}

async function* issues(query) {
  for (let page = 1; ; page++) {
    const rows = await request(repo + "/issues?per_page=100&page=" + page + "&" + query, GH_TOKEN);
    for (const row of rows) if (!row.pull_request) yield row;
    if (rows.length < 100) return;
  }
}

const references = body => [...(body ?? "").matchAll(/Pollox feedback reference `([a-f0-9]{32})`/g)].map(m => m[1]);
const labeled = (issue, name) => issue.labels.some(label => label.name === name);
function eligible(issue, kind) {
  return issue?.state === "open" && !issue.locked && labeled(issue, "source: in-game") &&
    labeled(issue, kind === "bug" ? "bug" : "enhancement") && !labeled(issue, "needs review") &&
    !labeled(issue, "duplicate") && issue.body?.length < 60000 && /^[A-Za-z -]{5,95}$/.test(issue.title);
}

async function publish() {
  if (!await request(relay + "/ready", SYNC)) return;
  // Recover both creates and edits even if the previous job died before acknowledging.
  const posted = new Map(), candidates = [];
  for await (const issue of issues("state=all&creator=github-actions%5Bbot%5D")) {
    if (issue.user.login !== "github-actions[bot]") continue;
    const ids = references(issue.body);
    for (const id of ids) posted.set(id, issue);
    const kind = labeled(issue, "bug") ? "bug" : "feature";
    if (ids.length && eligible(issue, kind) && candidates.length < 200)
      candidates.push({ id: ids[0], kind, summary: issue.title });
  }
  const batch = await request(relay + "/pending", SYNC, "POST", candidates);
  // A second report in the same batch can refer to the first before it has an issue number.
  batch.sort((a, b) => Number(!!a.match) - Number(!!b.match));
  for (const { id, summary, kind, review, match } of batch) {
    if (!/^[a-f0-9]{32}$/.test(id) || typeof summary !== "string" ||
        typeof review !== "boolean" || !/^[A-Za-z -]{5,95}$/.test(summary) ||
        !["bug", "feature"].includes(kind)) throw new Error("Invalid report");
    const reference = "Pollox feedback reference \x60" + id + "\x60";
    let issue = posted.get(id);
    const target = posted.get(match);
    if (!issue && !review && eligible(target, kind)) {
      // Re-read after AI review so closures, triage notes and label changes are respected.
      const url = repo + "/issues/" + target.number;
      const current = await request(url, GH_TOKEN);
      const ids = references(current.body);
      if (current.user.login === "github-actions[bot]" && eligible(current, kind) &&
          current.title === target.title && ids.includes(match)) {
        const content = current.body.replace(/^\*\*Reports: \d+\*\*\s*/, "");
        const body = "**Reports: " + (ids.length + 1) + "**\n\n" + content + "\n\n" + reference + " — " + summary;
        issue = ids.includes(id) ? current : await request(url, GH_TOKEN, "PATCH", { body });
      }
    }
    if (!issue) issue = await request(repo + "/issues", GH_TOKEN, "POST", {
      title: summary, body: "**Reports: 1**\n\n" + reference,
      labels: ["player-feedback", "source: in-game", kind === "bug" ? "bug" : "enhancement",
        ...(review ? ["needs review"] : [])]
    });
    posted.set(id, issue);
    await request(relay + "/link/" + id + "/" + issue.number, SYNC, "PUT");
  }
}

async function route() {
  if (!PROJECT) return console.warn("::warning::Project sync needs FEEDBACK_PROJECT_TOKEN");
  for await (const issue of issues("state=open&labels=player-feedback")) {
    if (issue.labels.some(label => label.name === "routed")) continue;
    await request("https://api.github.com/orgs/Solurum/projectsV2/2/items", PROJECT, "POST",
      { type: "Issue", id: issue.id });
    await request(repo + "/issues/" + issue.number + "/labels", GH_TOKEN, "POST", { labels: ["routed"] });
  }
}

await publish();
await route();
