import { feedHistory, feedPrice, marketConfig } from "./feed-requests";

document.querySelector(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();
  document.getElementById("content")?.focus();
});

const path = window.location.pathname.replace(/\/$/, "");
if (path === "/feeds" || path === "/demo") {
  marketConfig.preload();
  feedPrice.preload();
  if (path === "/feeds" || !["#borrow", "#preview", "#supply", "#lp"].includes(location.hash)) feedHistory.preload();
}
const page = path === "/demo" ? import("./app") : path === "/feeds" ? import("./feed-page") : import("./landing");
page.catch(() => {
  const status = document.querySelector(".boot");
  if (!status) return;
  const retry = document.createElement("a");
  retry.href = window.location.href;
  retry.textContent = "Reload";
  status.replaceChildren("Could not load Dwelt.", retry);
});
