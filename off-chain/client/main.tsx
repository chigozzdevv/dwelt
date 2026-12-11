document.querySelector(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();
  document.getElementById("content")?.focus();
});

const path = window.location.pathname;
const page = /^\/demo\/?$/.test(path) ? import("./app")
  : /^\/feeds\/?$/.test(path) ? import("./feed-page") : import("./landing");
page.catch(() => {
  const status = document.querySelector(".boot");
  if (!status) return;
  const retry = document.createElement("a");
  retry.href = window.location.href;
  retry.textContent = "Reload";
  status.replaceChildren("Could not load Dwelt.", retry);
});
