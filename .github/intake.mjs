// Scheduled on main only. No PR code, shell interpolation or diagnostic access.
const { GH_TOKEN, PROJECT, SYNC } = process.env;
const relay = "https://pollox-feedback.staelensjan.workers.dev/v1";
const repo = "https://api.github.com/repos/Solurum/Pollox-Feedback";
const projectItems = "https://api.github.com/orgs/Solurum/projectsV2/2/items";
async function request(url, token, method = "GET", data) {
  const response = await fetch(url, {
    method, redirect: "error", signal: AbortSignal.timeout(url === relay + "/pending" || url.startsWith(relay + "/self-test") ? 100000 : 20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json",
      "x-github-api-version": "2026-03-10", "user-agent": "Pollox-feedback-sync" },
    body: JSON.stringify(data)
  });
  // A retry after project insertion but before labelling returns this specific GitHub error.
  if (url === projectItems && response.status === 422 &&
      (await response.json()).message === "Content already exists in this project") return;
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
// Plain prose only. No markdown, mentions, links, IDs or newlines.
function plain(text, max) {
  return typeof text === "string" && text.length >= 5 && text.length <= max &&
    /^[A-Za-z][A-Za-z ,.'’()-]+$/.test(text) && !/[a-z]\.[a-z]/i.test(text);
}

const category = kind => kind === "bug" ? "bug" : "enhancement";

function eligible(issue, kind) {
  return issue?.state === "open" && !issue.locked && labeled(issue, "source: in-game") &&
    (kind ? labeled(issue, category(kind)) : labeled(issue, "bug") || labeled(issue, "enhancement")) &&
    !labeled(issue, "needs review") &&
    !labeled(issue, "duplicate") && issue.body?.length < 60000 && plain(issue.title, 95);
}

function mediaMarkup(id, media) {
  return Array.isArray(media) && media.length <= 7
      ? [...new Set(media)].filter(name => typeof name === "string" && /^(?:[1-5]\.png|clip)$/.test(name))
        .map(name => {
          const base = relay + "/shared/" + id + "/";
          if (name !== "clip") return "\n\n![Gameplay screenshot " + name[0] + "](" + base + name + ")";
          const preview = media.includes("clip.gif")
            ? "\n\n[![Animated gameplay preview](" + base + "clip.gif)](" + base + "clip)" : "";
          return preview + "\n\n[Watch silent gameplay clip](" + base + "clip)";
        }).join("") : "";
}

const placeholder = kind => "The team needs to review this " + (kind === "bug" ? "bug report" : "feature request") +
  " before sharing more details. The original report is private.";

// Corrections never create issues, change counts or move a report to another issue.
// Only replace the exact generated passage belonging to this reference. A human edit,
// ambiguous match or changed trigger on a shared issue requires manual review.
async function correct(id, kind, update, summary, detail, reference, review) {
  if (!Number.isSafeInteger(update.number) || update.number < 1) throw Error("Invalid linked issue");
  const url = repo + "/issues/" + update.number;
  const current = await request(url, GH_TOKEN);
  if (current.user.login !== "github-actions[bot]" || current.pull_request) throw Error("Unexpected issue author");
  const ids = references(current.body);
  const primary = ids[0] === id;
  const passage = text => primary ? text + "\n\n" + reference : reference + " — " + text;
  const before = passage(update.priorDetail || update.previous + ".");
  const after = passage(detail);
  const lines = current.body?.split("\n\n") ?? [];
  const exact = text => primary ? current.body.startsWith(lines[0] + "\n\n" + text) :
    ("\n\n" + current.body + "\n\n").includes("\n\n" + text + "\n\n");
  const single = ids.length === 1;
  if (update.replay && update.held) {
    // A held intake has a fixed body. Never clear a human review flag on a
    // normal report, a duplicate, a changed issue, or a shared conversation.
    const labels = ["player-feedback", "source: in-game", kind === "bug" ? "bug" : "enhancement", "needs review"];
    if (labeled(current, "routed")) labels.push("routed");
    const untouched = issue => issue.user.login === "github-actions[bot]" && !issue.pull_request &&
      issue.title === update.previous && issue.state === "open" && !issue.locked &&
      issue.labels.length === labels.length && labels.every(name => labeled(issue, name)) &&
      issue.body === "**Reports: 1**\n\n" + placeholder(kind) + "\n\n" + reference;
    if (review || !untouched(current)) return current;
    const media = await request(relay + "/restore/" + id + "/" + update.number, SYNC, "POST");
    const latest = await request(url, GH_TOKEN);
    if (!untouched(latest)) return latest;
    return request(url, GH_TOKEN, "PATCH", {
      title: summary, body: "**Reports: 1**\n\n" + after + mediaMarkup(id, media),
      labels: labels.filter(name => name !== "needs review")
    });
  }
  const trusted = ids.filter(value => value === id).length === 1 && eligible(current, kind) &&
    !review && (update.replay ? single : update.related && (single || update.same)) &&
    (!primary || current.title === update.previous);
  if (exact(after) && (!primary || !single || current.title === summary)) return current;
  if (!trusted || !exact(before) || current.body.indexOf(before) !== current.body.lastIndexOf(before)) {
    if (update.replay) {
      console.warn("::warning::Skipped rewrite because the issue changed or is no longer eligible.");
      return current;
    }
    await request(url + "/labels", GH_TOKEN, "POST", { labels: ["needs review"] });
    return current;
  }
  return request(url, GH_TOKEN, "PATCH", {
    body: current.body.replace(before, after), ...(single ? { title: summary } : {})
  });
}

async function publish() {
  const created = [];
  if (!await request(relay + "/ready", SYNC)) return created;
  // Recover both creates and edits even if the previous job died before acknowledging.
  const posted = new Map(), candidates = [];
  for await (const issue of issues("state=all&creator=github-actions%5Bbot%5D")) {
    if (issue.user.login !== "github-actions[bot]") continue;
    const ids = references(issue.body);
    for (const id of ids) posted.set(id, issue);
    const kind = labeled(issue, "bug") ? "bug" : "feature";
    if (ids.length && eligible(issue, kind) && candidates.length < 200) {
      // Only a short public first paragraph. Exclude references, media and comments.
      const first = issue.body.split("\n\n", 2)[1]?.slice(0, 240);
      const excerpt = first !== issue.title + "." && plain(first, 240) ? first : undefined;
      candidates.push({ id: ids[0], kind, summary: issue.title, excerpt });
    }
  }
  const batch = await request(relay + "/pending", SYNC, "POST", candidates);
  // A second report in the same batch can refer to the first before it has an issue number.
  batch.sort((a, b) => Number(!!a.match) - Number(!!b.match));
  for (const { id, summary, kind, review, match, description, update, media } of batch) {
    if (!/^[a-f0-9]{32}$/.test(id) || typeof summary !== "string" ||
        typeof review !== "boolean" || !plain(summary, 95) ||
        !["bug", "feature"].includes(kind)) throw new Error("Invalid report");
    const reference = "Pollox feedback reference \x60" + id + "\x60";
    const attachments = review ? "" : mediaMarkup(id, media);
    const safe = typeof description === "string" && description.length >= 5 && description.length <= 5600 &&
      /^[A-Za-z0-9][A-Za-z0-9 ,.'’()!?\n-]+$/.test(description) && !/[a-z0-9]\.[a-z]|\d{7}/i.test(description);
    if (update?.replay && !safe) throw Error("Unsafe replay body");
    const detail = safe && !review ? description : review ? placeholder(kind) : summary + ".";
    if (update) {
      const current = await correct(id, kind, update, summary, detail, reference, review);
      const applied = current.title === summary && current.body.includes(detail + "\n\n" + reference);
      await request(relay + "/link/" + id + "/" + current.number, SYNC, "PUT",
        update.replay ? { applied } : undefined);
      continue;
    }
    let issue = posted.get(id);
    const target = posted.get(match);
    if (!issue && !review && eligible(target)) {
      // Re-read after AI review so closures, triage notes and label changes are respected.
      const url = repo + "/issues/" + target.number;
      const current = await request(url, GH_TOKEN);
      const ids = references(current.body);
      if (current.user.login === "github-actions[bot]" && eligible(current) &&
          current.title === target.title && ids.includes(match)) {
        const content = current.body.replace(/^\*\*Reports: \d+\*\*\s*/m, "");
        const mixed = !labeled(current, category(kind)) || (labeled(current, "bug") && labeled(current, "enhancement"));
        const heading = mixed ? (kind === "bug" ? "**Bug report**" : "**Feature request**") + "\n\n" : "";
        const body = "**Reports: " + (ids.length + 1) + "**\n\n" + content + "\n\n" + heading + reference + " — " + detail + attachments;
        issue = ids.includes(id) ? current : await request(url, GH_TOKEN, "PATCH", { body });
      }
    }
    if (!issue) {
      issue = await request(repo + "/issues", GH_TOKEN, "POST", {
        title: summary, body: "**Reports: 1**\n\n" + detail + "\n\n" + reference + attachments,
        labels: ["player-feedback", "source: in-game", kind === "bug" ? "bug" : "enhancement",
          ...(review ? ["needs review"] : [])]
      });
      created.push(issue);
    }
    // Append only the incoming label. Retry after a lost response without
    // appending the contribution twice or replacing team-managed labels.
    if (match && !review && eligible(issue) && !labeled(issue, category(kind)))
      await request(repo + "/issues/" + issue.number + "/labels", GH_TOKEN, "POST", { labels: [category(kind)] });
    posted.set(id, issue);
    await request(relay + "/link/" + id + "/" + issue.number, SYNC, "PUT");
  }
  return created;
}

// The REST endpoint can fail to resolve a new issue by its numeric ID. Try the
// GraphQL node ID with the same limited credential. Never print project data.
async function routeByNode(issue) {
  const graphql = "https://api.github.com/graphql";
  const lookup = await request(graphql, PROJECT, "POST", {
    query: 'query { organization(login:"Solurum") { projectV2(number:2) { id } } }'
  });
  const projectId = lookup.data?.organization?.projectV2?.id;
  if (!projectId || !issue.node_id) throw Error("Project or issue unavailable");
  const result = await request(graphql, PROJECT, "POST", {
    query: "mutation($projectId:ID!, $contentId:ID!) { addProjectV2ItemById(input:{projectId:$projectId,contentId:$contentId}) { item { id } } }",
    variables: { projectId, contentId: issue.node_id }
  });
  if (!result.data?.addProjectV2ItemById?.item?.id) throw Error("Could not verify project insertion");
}

async function route(created) {
  if (process.env.VERIFY_PROJECT === "true") {
    if (!PROJECT) throw Error("Missing FEEDBACK_PROJECT_TOKEN");
    const test = await request(repo + "/issues/1", GH_TOKEN);
    if (test.id !== 7079715698) throw Error("Unexpected test issue");
    await request(projectItems, PROJECT, "POST", { type: "Issue", id: test.id });
    await routeByNode(test);
    console.log("Verified both project routes with the original synthetic issue.");
    const results = await request(relay + "/self-test", SYNC, "POST");
    console.log("Isolated rewrite fixture passed:", !!results[4]?.description && !results[4].review,
      "Title accepted:", results[4]?.review === false);
  }
  if (!PROJECT) return console.warn("::warning::Project sync needs FEEDBACK_PROJECT_TOKEN");
  // Newly created issues may take time to appear in the filtered issues list.
  const fresh = new Set(created.map(issue => issue.number));
  async function* unrouted() {
    yield* created;
    for await (const issue of issues("state=open&labels=player-feedback"))
      if (!fresh.has(issue.number) && !labeled(issue, "routed")) yield issue;
  }
  for await (const issue of unrouted()) {
    try {
      await request(projectItems, PROJECT, "POST", { type: "Issue", id: issue.id });
    } catch (error) {
      if (error.message !== "POST api.github.com returned 404") throw error;
      await routeByNode(issue);
    }
    await request(repo + "/issues/" + issue.number + "/labels", GH_TOKEN, "POST", { labels: ["routed"] });
  }
}

if (process.env.VERIFY_MATCH === "true") {
  const result = await request(relay + "/self-test/match", SYNC, "POST");
  console.log("Isolated bug matched a feature request:", result.duplicate === true, "Review held:", result.review === true);
  if (!result.duplicate) {
    const stages = result.stages?.filter(s => /^[a-z-]{1,30}$/.test(s)).slice(0, 6);
    throw Error("Match check failed at " + (stages?.join(", ") || "review"));
  }
} else await route(await publish());
