// Board maintenance never changes an issue, its labels or its thread.
// No item IDs, bodies, private board data or GraphQL errors in the public log.
const { PROJECT, FEEDBACK_ISSUE, FEEDBACK_EVENT } = process.env;
async function graphql(query, variables = {}) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + PROJECT, "content-type": "application/json",
      "user-agent": "Pollox-feedback-board" },
    body: JSON.stringify({ query, variables })
  });
  const result = response.ok && await response.json();
  if (!result.data || result.errors?.length) throw Error("Feedback board request failed. Check project permissions.");
  return result.data;
}

async function findCard(number) {
  const data = await graphql(`query($number:Int!) {
    organization(login:"Solurum") { projectV2(number:2) { id } }
    repository(owner:"Solurum",name:"Pollox-Feedback") {
      issue(number:$number) {
        number state repository { nameWithOwner }
        labels(first:100) { nodes { name } }
        projectItems(first:100,includeArchived:true) { nodes { id isArchived project { id } } }
      }
    }
  }`, { number });
  const projectId = data.organization?.projectV2?.id;
  if (!projectId) throw Error("Feedback board unavailable.");
  const issue = data.repository?.issue;
  if (issue?.number !== number || issue.repository.nameWithOwner !== "Solurum/Pollox-Feedback" ||
      !["OPEN", "CLOSED"].includes(issue.state) ||
      !["player-feedback", "routed"].every(name => issue.labels.nodes.some(label => label.name === name))) return;
  const item = issue.projectItems.nodes.find(card => card.project.id === projectId);
  if (item) return { projectId, itemId: item.id, archived: item.isArchived, closed: issue.state === "CLOSED" };
}

async function reconcile(number, reopened) {
  // Re-read the live issue. Events and search results can be stale.
  const card = await findCard(number);
  if (!card || card.archived === card.closed || (!card.closed && !reopened)) return;
  const operation = card.closed ? "archiveProjectV2Item" : "unarchiveProjectV2Item";
  const { projectId, itemId } = card;
  const data = await graphql(`mutation($projectId:ID!, $itemId:ID!) {
    change: ${operation}(input:{projectId:$projectId,itemId:$itemId}) { item { id isArchived } }
  }`, { projectId, itemId });
  if (data.change?.item?.id !== itemId || data.change.item.isArchived !== card.closed)
    throw Error("Could not verify the feedback card change.");
  console.log(card.closed ? "Archived a closed feedback card." : "Restored a reopened feedback card.");
}

async function sweep() {
  // Drain a bounded batch each run. Archiving removes it from the next search.
  const data = await graphql(`query {
    organization(login:"Solurum") { projectV2(number:2) {
      items(first:20,query:"repo:Solurum/Pollox-Feedback is:issue is:closed label:routed label:player-feedback") {
        nodes { isArchived content { ... on Issue { number state repository { nameWithOwner } } } }
      }
    }}
  }`);
  for (const { isArchived, content } of data.organization.projectV2.items.nodes) {
    if (!isArchived && content?.repository?.nameWithOwner === "Solurum/Pollox-Feedback" &&
        content.state === "CLOSED" && Number.isSafeInteger(content.number)) await reconcile(content.number, false);
  }
}

if (!PROJECT) console.warn("::warning::Board cleanup needs FEEDBACK_PROJECT_TOKEN");
else if (FEEDBACK_EVENT === "closed" || FEEDBACK_EVENT === "reopened") {
  if (!/^[1-9]\d{0,8}$/.test(FEEDBACK_ISSUE)) throw Error("Invalid feedback issue number.");
  await reconcile(Number(FEEDBACK_ISSUE), FEEDBACK_EVENT === "reopened");
} else await sweep();
