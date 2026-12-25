// Page events (clicks, forms, scrolling, slider) and start-up
// Part of the site scripts. Loaded in order by index.html; they share one global scope.

/* ---------- events ---------- */
// A link to another page of this site (not a file, not a new tab, not a modified click) is opened without reloading.
function isPageLink(link, e) {
  const to = link.getAttribute("href");
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  if (link.target && link.target !== "_self") return false;
  if (link.hasAttribute("download") || to.startsWith("//")) return false;
  return !/\.[a-z0-9]+($|\?)/i.test(to.split("?")[0]);
}
document.addEventListener("click", e => {
  const t = e.target.closest("[data-toggle],[data-mtoggle],[data-slide],[data-goto],#menubtn,#themebtn,#again,#totop");
  const inDD = e.target.closest(".dd");
  if (!inDD) document.querySelectorAll(".dd.open").forEach(x => x.classList.remove("open"));
  const link = e.target.closest("a[href^='/']");
  if (link && isPageLink(link, e)) {
    e.preventDefault();
    document.querySelectorAll(".dd.open").forEach(x => x.classList.remove("open"));
    state.mobile = false;
    if (link.getAttribute("href") === location.pathname + location.search) {rerenderKeepScroll(); scrollTo({top: 0, behavior: "smooth"});}
    else navigate(link.getAttribute("href"));
  }
  if (!t) return;
  if (t.dataset.toggle) {const box = t.closest(".dd"); const was = box.classList.contains("open"); document.querySelectorAll(".dd.open").forEach(x => x.classList.remove("open")); box.classList.toggle("open", !was); t.setAttribute("aria-expanded", String(!was));}
  else if (t.hasAttribute("data-mtoggle")) {const sub = t.closest(".mg").querySelector(".msub"); sub.hidden = !sub.hidden; t.setAttribute("aria-expanded", String(!sub.hidden));}
  else if (t.dataset.slide) {setSlide(state.slide + Number(t.dataset.slide));}
  else if (t.dataset.goto) {setSlide(Number(t.dataset.goto));}
  else if (t.id === "menubtn") {state.mobile = !state.mobile; rerenderKeepScroll();}
  else if (t.id === "themebtn") {const next = isDark() ? "light" : "dark"; document.documentElement.dataset.theme = next; try {localStorage.setItem("surgiciss-theme", next);} catch (e) {} t.outerHTML = themeButton();}
  else if (t.id === "again") {state.submitted = false; state.errors = {}; route();}
  else if (t.id === "totop") scrollTo({top: 0, behavior: "smooth"});
});

// Slide pictures are fetched only when they are about to be shown, so the home page does not download all of them at once.
function loadSlide(i) {
  const img = document.querySelectorAll("#hero .slide img")[(i + slides.length) % slides.length];
  if (img && !img.getAttribute("src") && img.dataset.src) img.src = img.dataset.src;
}
function setSlide(n, auto) {
  if (!auto && typeof startSlider === "function") startSlider();
  state.slide = (n + slides.length) % slides.length;
  const h = document.getElementById("hero"); if (!h) return;
  loadSlide(state.slide); loadSlide(state.slide + 1);
  h.querySelectorAll(".slide").forEach((el, i) => {const on = i === state.slide; el.classList.toggle("on", on); el.setAttribute("aria-hidden", String(!on));});
}
function rerenderMain() {if (currentPath() === "/") rerenderKeepScroll(pages.home());}

document.addEventListener("keydown", e => {if (e.key === "Escape") {document.querySelectorAll(".dd.open").forEach(x => x.classList.remove("open")); if (state.mobile) {state.mobile = false; rerenderKeepScroll();} } });

document.addEventListener("submit", e => {
  e.preventDefault();
  if (e.target.id === "newsletter") {
    const v = e.target.querySelector("input").value.trim();
    const agreed = e.target.querySelector("#newsletter-consent");
    if (!agreed || !agreed.checked) {
      state.subscribeError = "Please tick the box to agree to receive emails from SURGICISS.";
      rerenderKeepScroll();
      return;
    }
    if (v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
      Api.post("/newsletter", {email: v, consent: true}).then(result => {
        state.subscribed = result.ok;
        state.subscribeError = result.ok ? "" : result.error;
        rerenderKeepScroll();
      });
    }
    return;
  }
  if (e.target.id === "enquiry") {
    handleEnquirySubmit(e);
  }
});

// Profile menu in the header (signed-in people): opens and closes the list that ends with Log out.
function closeUserMenu() {
  document.querySelectorAll(".umenu-panel").forEach(panel => {panel.hidden = true;});
  document.querySelectorAll("[data-umenu]").forEach(button => button.setAttribute("aria-expanded", "false"));
}
document.addEventListener("click", e => {
  const button = e.target.closest("[data-umenu]");
  if (button) {
    const panel = button.parentElement.querySelector(".umenu-panel");
    const opening = panel.hidden;
    closeUserMenu();
    if (opening) {panel.hidden = false; button.setAttribute("aria-expanded", "true");}
  } else if (!e.target.closest(".umenu-panel") || e.target.closest(".umenu-panel a, [data-logout]")) closeUserMenu();
});
document.addEventListener("keydown", e => {if (e.key === "Escape") closeUserMenu();});

// Search symbol in the header: opens the box; suggestions while typing, the full search page on Enter.
function closeBarResults() {
  document.querySelectorAll(".bar-results").forEach(box => {box.hidden = true;});
}
function closeBar() {
  closeBarResults();
  document.querySelectorAll(".bar-panel").forEach(panel => {panel.hidden = true;});
  document.querySelectorAll(".bar-toggle").forEach(button => button.setAttribute("aria-expanded", "false"));
}
document.addEventListener("click", e => {
  const toggle = e.target.closest(".bar-toggle");
  if (toggle) {
    const panel = toggle.parentElement.querySelector(".bar-panel");
    const opening = panel.hidden;
    closeBar();
    if (opening) {panel.hidden = false; toggle.setAttribute("aria-expanded", "true"); panel.querySelector(".bar-search").focus();}
  } else if (!e.target.closest(".bar-form")) closeBar();
});
document.addEventListener("input", e => {
  if (!e.target.classList.contains("bar-search")) return;
  const box = e.target.closest(".bar-form").querySelector(".bar-results");
  const term = e.target.value, found = barMatches(term);
  if (term.trim().length < 2) {closeBarResults(); return;}
  box.innerHTML = found.length
    ? found.slice(0, 8).map(f => `<a href="${f.to}"><span class="k">${f.k}</span><strong>${escapeHtml(f.n)}</strong></a>`).join("") + (found.length > 8 ? `<a class="more" href="/search">See all ${found.length} results</a>` : "")
    : `<p class="none">Nothing matched “${escapeHtml(term.trim())}”.</p>`;
  box.hidden = false;
});
document.addEventListener("submit", e => {
  if (!e.target.classList.contains("bar-form")) return;
  e.preventDefault();
  state.q = e.target.querySelector(".bar-search").value.trim();
  navigate("/search");
});
document.addEventListener("keydown", e => {if (e.key === "Escape") closeBar();});

document.addEventListener("input", e => {
  if (e.target.id === "site-search") {
    state.q = e.target.value;
    const idx = [].concat(products.map(p => ({k: "Product", n: p.name, s: p.summary, to: "/products/" + p.slug})), software.map(p => ({k: "Software", n: p.name, s: p.summary, to: "/software/" + p.slug})), services.map(p => ({k: "Service", n: p.name, s: p.summary, to: "/services/" + p.slug})), programmes.map(p => ({k: "Programme", n: p.name, s: p.summary, to: "/programmes/" + p.slug})));
    document.getElementById("results").innerHTML = searchResults(idx);
  }
});

addEventListener("scroll", () => {
  const h = document.getElementById("hdr"); if (h) h.classList.toggle("stuck", scrollY > 8);
  document.getElementById("totop").hidden = scrollY < 400;
}, {passive: true});

// Back and forward buttons.
addEventListener("popstate", pageChanged);

// The hero slides advance on their own, except for visitors who ask for reduced motion, and they pause while the
// pointer or keyboard focus is on the slider.
// The home-page pictures change every 5 seconds, whether or not the pointer is over them. Using an arrow restarts the 5 seconds.
let sliderTimer = null;
function startSlider() {
  clearInterval(sliderTimer);
  sliderTimer = setInterval(() => {if (currentPath() === "/" && !document.hidden) setSlide(state.slide + 1, true);}, 5000);
}
startSlider();

// "Skip to main content" link: a hash link would be read as a page route, so focus the content directly.
document.addEventListener("click", e => {
  const skip = e.target.closest(".skip");
  if (!skip) return;
  e.preventDefault();
  const main = document.getElementById("main");
  if (main) {main.focus(); main.scrollIntoView();}
});

try {const s = localStorage.getItem("surgiciss-theme"); if (s === "dark" || s === "light") document.documentElement.dataset.theme = s;} catch (e) {}
if (window.installCustomer) installCustomer();

// With the API on, pages that depend on the account wait to learn whether the visitor is signed in. Every other page is drawn
// straight away, and the header is refreshed afterwards if the visitor turns out to be signed in.
if (window.Accounts && Accounts.pending()) {
  if (/^\/(account|login|sign-up|forgot-password|reset-password|generate-quote|request-quote)(\/|$)/.test(currentPath())) Accounts.ready.then(route);
  else {
    route();
    Accounts.ready.then(() => {
      const bar = document.getElementById("hdr");
      if (bar && Accounts.current()) bar.outerHTML = header();
    });
  }
} else route();
