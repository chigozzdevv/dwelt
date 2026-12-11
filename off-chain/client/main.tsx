void (window.location.pathname.startsWith("/demo") ? import("./app")
  : /^\/feeds\/?$/.test(window.location.pathname) ? import("./feed-page") : import("./landing"));
