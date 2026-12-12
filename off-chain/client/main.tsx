import { feedHistory, feedPrice, marketConfig, poolPrice } from "./feed-requests";

document.querySelector(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();
  document.getElementById("content")?.focus();
});

const path = window.location.pathname.replace(/\/$/, "");
if (path === "/feeds" || path === "/demo") {
  marketConfig.preload();
  const id = path === "/feeds" && new URLSearchParams(location.search).get("pair")?.toLowerCase();
  if (id && /^[a-z]{2,8}-ada$/.test(id)) poolPrice(id).preload();
  else {
    feedPrice.preload();
    if (path === "/feeds" || !["#borrow", "#preview", "#supply", "#lp"].includes(location.hash)) feedHistory.preload();
  }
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
