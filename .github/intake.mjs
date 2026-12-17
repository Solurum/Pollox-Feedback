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

async function publish() {
  const batch = await request(relay + "/pending", SYNC);
  if (!batch.length) return;
  // Recover a successful create even if the previous job died before acknowledging.
  const posted = new Map();
  for await (const issue of issues("state=all&creator=github-actions%5Bbot%5D")) {
    if (issue.user.login === "github-actions[bot]") posted.set(issue.body, issue.number);
  }
  for (const { id, summary, kind, review } of batch) {
    if (!/^[a-f0-9]{32}$/.test(id) || typeof summary !== "string" ||
        typeof review !== "boolean" || !/^[A-Za-z -]{5,95}$/.test(summary) ||
        !["bug", "feature"].includes(kind)) throw new Error("Invalid report");
    const body = "Pollox feedback reference \x60" + id + "\x60";
    const number = posted.get(body) ?? (await request(repo + "/issues", GH_TOKEN, "POST", {
      title: summary, body, labels: ["player-feedback", "source: in-game", kind === "bug" ? "bug" : "enhancement",
        ...(review ? ["needs review"] : [])]
    })).number;
    await request(relay + "/link/" + id + "/" + number, SYNC, "PUT");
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
