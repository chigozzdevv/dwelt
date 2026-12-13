import { pairId } from "../src/feed-catalog.js";
import { nativeRequests, poolPrice, selectedFeed } from "./feed-requests";

document.querySelector(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();
  document.getElementById("content")?.focus();
});

const path = window.location.pathname.replace(/\/$/, "");
if (path === "/feeds" || path === "/demo") {
  const feed = selectedFeed(location.search);
  if (path === "/feeds" && feed?.pool) poolPrice(pairId(feed.pool)).preload();
  if (feed?.native !== undefined) {
    const requests = nativeRequests[feed.native];
    requests.config.preload();
    if (path === "/demo") {
      requests.collateral.preload();
      if (!feed.native || feed.native === "tusdm-ada") requests.pool.preload();
    }
    if (!feed.native) {
      if (path === "/feeds") requests.price.preload();
      if (path === "/feeds" || !["#borrow", "#preview", "#supply", "#lp"].includes(location.hash)) requests.history.preload();
    }
  }
}
const page = path === "/demo" ? import("./app")
  : path === "/feeds" ? import("./feed-page")
  : path === "/docs" || path.startsWith("/docs/") ? import("./docs")
  : import("./landing");
page.catch(() => {
  const status = document.querySelector(".boot");
  if (!status) return;
  const retry = document.createElement("a");
  retry.href = window.location.href;
  retry.textContent = "Reload";
  status.replaceChildren("Could not load Dwelt.", retry);
});
