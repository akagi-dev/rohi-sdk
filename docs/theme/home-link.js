// Adds a link back to the ROHI start page to the menu bar of every page.
(function () {
  var bar = document.querySelector("#mdbook-menu-bar .right-buttons") || document.querySelector(".right-buttons");
  if (!bar) return;
  var link = document.createElement("a");
  link.href = "/";
  link.className = "menu-title";
  link.textContent = "ROHI home";
  link.style.marginRight = "1rem";
  bar.insertBefore(link, bar.firstChild);
})();
