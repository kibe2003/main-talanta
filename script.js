const footer = `
  <div class="footer-grid">
    <a class="footer-brand" href="index.html"><img src="assets/icon.png" alt=""> Talanta Sports City</a>
    <div class="footer-col"><h3>Buy</h3><a href="seat.html" data-event-link>Match tickets</a><a href="gold.html">Gold hospitality</a></div>
    <div class="footer-col"><h3>Help</h3><a href="help.html#contact-options" data-contact-action="contactUs" hidden>Contact Us</a><a href="help.html#support" data-contact-action="helpSupport" hidden>Help & Support</a><a href="login.html">My tickets</a></div>
    <div class="footer-col"><h3>Contact</h3><a href="mailto:TalantasportsStadia@gmail.com?subject=Talanta%20Sports%20City%20Enquiry" data-contact-action="emailInquiry" hidden>Inquire by Email</a><a href="#" data-contact-action="whatsapp" hidden>Chat on WhatsApp</a><a href="#" data-contact-action="telegram" hidden>Message on Telegram</a></div>
  </div>`;
const footerEl=document.querySelector("footer"); if(footerEl) footerEl.innerHTML=footer;
const menuBtn=document.querySelector("#menuBtn");
const menuPanel=document.querySelector("#menuPanel");

if(menuBtn && menuPanel) {
  const closeMenu = () => {
    menuPanel.classList.remove("open");
    menuBtn.setAttribute("aria-expanded", "false");
  };

  menuBtn.addEventListener("click", () => {
    const isOpen = menuBtn.getAttribute("aria-expanded") !== "true";
    menuPanel.classList.toggle("open", isOpen);
    menuBtn.setAttribute("aria-expanded", String(isOpen));
  });
  menuPanel.addEventListener("click", event => {
    if(event.target instanceof HTMLAnchorElement) closeMenu();
  });
  document.addEventListener("keydown", event => {
    if(event.key === "Escape") closeMenu();
  });
}

const themeBtn=document.querySelector("#themeBtn");
if(themeBtn) {
  themeBtn.addEventListener("click", () => {
    const isDark = document.body.classList.toggle("dark");
    themeBtn.setAttribute("aria-pressed", String(isDark));
    themeBtn.setAttribute("aria-label", isDark ? "Switch to light theme" : "Switch to dark theme");
  });
}

let eventId = new URLSearchParams(window.location.search).get("event") || document.body.dataset.eventId || "";

function setEventLinks(selectedEventId) {
  document.querySelectorAll("[data-event-link]").forEach(link => {
    link.hidden = !selectedEventId;
    if (!selectedEventId) return;
    const destination = new URL(link.href, window.location.href);
    destination.searchParams.set("event", selectedEventId);
    link.href = destination.href;
  });
}

if(eventId) setEventLinks(eventId);

async function initializePublicSiteSettings() {
  try {
    const response = await fetch("/api/site-settings", { cache: "no-store" });
    const settings = await response.json();
    if(!response.ok) throw new Error(settings.error || "Public contact settings could not be loaded.");
    const visibility = {
      contactUs: settings.contactUsVisible,
      helpSupport: settings.helpSupportVisible,
      emailInquiry: settings.emailInquiryVisible,
      whatsapp: settings.whatsappVisible,
      telegram: settings.telegramVisible
    };
    for(const link of document.querySelectorAll("[data-contact-action]")) {
      const action = link.dataset.contactAction;
      link.hidden = !visibility[action];
      if(action === "emailInquiry" && visibility[action]) {
        const subject = link.dataset.contactSubject || "Talanta Sports City Enquiry";
        link.href = `mailto:${settings.email}?subject=${encodeURIComponent(subject)}`;
      } else if(action === "whatsapp" && visibility[action]) {
        link.href = settings.whatsappUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      } else if(action === "telegram" && visibility[action]) {
        link.href = settings.telegramUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
    }
    const support = document.querySelector("#support-information");
    if(support) support.textContent = settings.supportInformation || "Support information will be published by the Talanta Sports City team.";
    const location = document.querySelector("#visit-location");
    if(location) location.textContent = settings.venueLocation || "Stadium location details will be published by the Talanta Sports City team.";
    const directions = document.querySelector("#visit-directions");
    if(directions) {
      directions.hidden = !settings.directionsUrl;
      if(settings.directionsUrl) directions.href = settings.directionsUrl;
    }
    const accommodation = document.querySelector("#visit-accommodation");
    if(accommodation) accommodation.textContent =
      settings.accommodationInformation || "Accommodation information will be published by the Talanta Sports City team.";
    const visa = document.querySelector("#visit-visa");
    if(visa && settings.visaUrl) visa.href = settings.visaUrl;
    const guidance = document.querySelector("#visit-guidance");
    if(guidance) guidance.textContent = settings.visitorGuidance || "Visitor guidance will be published by the Talanta Sports City team.";
  } catch(error) {
    console.error("Could not load public contact and visitor information:", error);
    for(const link of document.querySelectorAll("[data-contact-action]")) link.hidden = true;
  }
}

const enquiryForm = document.querySelector("#enquiry-form");
if(enquiryForm) {
  enquiryForm.addEventListener("submit", async event => {
    event.preventDefault();
    const status = document.querySelector("#enquiry-status");
    const submit = enquiryForm.querySelector('button[type="submit"]');
    status.textContent = "Submitting enquiry…";
    status.classList.remove("error");
    submit.disabled = true;
    const values = new FormData(enquiryForm);
    try {
      const response = await fetch("/api/enquiries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName: values.get("fullName"),
          email: values.get("email"),
          phone: String(values.get("phone") || "").trim()
            ? `+${String(values.get("phone")).replace(/\D/g, "")}`
            : "",
          subject: values.get("subject"),
          message: values.get("message"),
          website: values.get("website")
        })
      });
      const data = await response.json();
      if(!response.ok) throw new Error(data.error || "The enquiry could not be submitted.");
      enquiryForm.reset();
      status.textContent = data.message;
    } catch(error) {
      status.classList.add("error");
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}

initializePublicSiteSettings();

const savedTicketList = document.querySelector("#saved-ticket-list");
if(savedTicketList) {
  let savedLinks = [];
  try {
    const stored = JSON.parse(localStorage.getItem("talanta-ticket-links") || "[]");
    if(Array.isArray(stored)) savedLinks = stored;
  } catch(error) {
    console.error("Could not read saved ticket links:", error);
  }
  for(const item of savedLinks) {
    try {
      const link = new URL(item.href, window.location.origin);
      if(link.origin !== window.location.origin || link.pathname !== "/tickets.html" ||
          !/^[a-f0-9]{64}$/.test(link.hash.slice(1))) continue;
      const card = document.createElement("article");
      card.className = "admin-list-item";
      const heading = document.createElement("h3");
      heading.textContent = item.bookingReference ? `Booking ${item.bookingReference}` : "Saved ticket";
      const open = document.createElement("a");
      open.className = "admin-button";
      open.href = link.href;
      open.textContent = "Open private ticket link";
      card.append(heading, open);
      savedTicketList.append(card);
    } catch(error) {
      console.warn("Ignoring an invalid saved ticket link:", error);
    }
  }
  document.querySelector("#saved-ticket-empty").hidden = savedTicketList.children.length > 0;
}

function initializeCountdown() {
  const countdown = document.querySelector("[data-countdown]");
  const matchTime = document.querySelector(".match-time time");
  if(!countdown || !matchTime) return;
  const kickoff = Date.parse(matchTime.dateTime);
  if(!Number.isFinite(kickoff)) return;
  const units = {
    days: countdown.querySelector("[data-countdown-days]"),
    hours: countdown.querySelector("[data-countdown-hours]"),
    minutes: countdown.querySelector("[data-countdown-minutes]"),
    seconds: countdown.querySelector("[data-countdown-seconds]")
  };
  const countdownLabel = document.querySelector(".countdown-label");
  let countdownTimer;
  const updateCountdown = () => {
    const remaining = Math.max(0, kickoff - Date.now());
    units.days.textContent = String(Math.floor(remaining / 86400000)).padStart(2, "0");
    units.hours.textContent = String(Math.floor(remaining / 3600000) % 24).padStart(2, "0");
    units.minutes.textContent = String(Math.floor(remaining / 60000) % 60).padStart(2, "0");
    units.seconds.textContent = String(Math.floor(remaining / 1000) % 60).padStart(2, "0");
    if(remaining === 0) {
      countdownLabel.textContent = "Kick-off time reached";
      window.clearInterval(countdownTimer);
    }
  };
  updateCountdown();
  if(kickoff > Date.now()) countdownTimer = window.setInterval(updateCountdown, 1000);
}

async function loadHomeEvent(selectedEventId) {
  const status = document.querySelector("#event-load-status");
  const response = await fetch(`/api/events/${encodeURIComponent(selectedEventId)}`, { cache: "no-store" });
  const event = await response.json();
  if(!response.ok) throw new Error(event.error || "Event details could not be loaded.");
  document.title = `${event.title} | Talanta Sports City`;
  document.querySelector('meta[name="description"]').content =
    `${event.title} at ${event.venue}. Explore event details and choose your seats.`;
  const title = document.querySelector("#match-title");
  const separator = document.createElement("span");
  separator.textContent = "vs";
  title.replaceChildren(document.createTextNode(`${event.homeTeam} `), separator, document.createTextNode(event.awayTeam));
  document.querySelector("#home-team-label").textContent = event.homeTeam;
  document.querySelector("#away-team-label").textContent = event.awayTeam;
  document.querySelector(".match-venue").textContent = event.venue;
  const time = document.querySelector(".match-time time");
  const eventDate = new Date(event.startsAt);
  time.dateTime = event.startsAt;
  time.textContent = eventDate.toLocaleString("en-KE", {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit"
  });
  document.querySelector("#event-date-detail").textContent = eventDate.toLocaleDateString("en-KE", {
    weekday: "long", day: "numeric", month: "long", year: "numeric"
  });
  document.querySelector("#event-venue-detail").textContent = event.venue;
  const homeCrest = document.querySelector(".crest-home img");
  const awayCrest = document.querySelector(".crest-away img");
  homeCrest.src = event.homeCrestPath || "/assets/icon.png";
  awayCrest.src = event.awayCrestPath || "/assets/icon.png";
  homeCrest.alt = `${event.homeTeam} crest`;
  awayCrest.alt = `${event.awayTeam} crest`;
  if(Number.isInteger(event.ticketPriceFrom)) {
    document.querySelector("#event-price-from").textContent = `KSh ${event.ticketPriceFrom.toLocaleString("en-KE")}`;
    document.querySelector("#event-starting-price").textContent = `KSh ${event.ticketPriceFrom.toLocaleString("en-KE")} per seat`;
  } else {
    document.querySelector("#event-price-from").textContent = "Prices coming soon";
    document.querySelector("#event-starting-price").textContent = "Prices coming soon";
  }
  status.hidden = true;
  initializeCountdown();
}

function loadUpcomingEvents(events) {
  const others = events.filter(event => event.eventId !== eventId);
  if(!others.length) return;
  const section = document.querySelector("#upcoming-events");
  const grid = document.querySelector("#upcoming-event-grid");
  for(const event of others) {
    const card = document.createElement("a");
    card.className = "upcoming-event-card";
    card.href = `index.html?event=${encodeURIComponent(event.eventId)}`;
    const label = document.createElement("span");
    label.textContent = new Date(event.startsAt).toLocaleDateString("en-KE", {
      weekday: "short", day: "numeric", month: "short", year: "numeric"
    });
    const title = document.createElement("strong");
    title.textContent = event.title;
    const venue = document.createElement("span");
    venue.textContent = event.venue;
    const link = document.createElement("span");
    link.className = "upcoming-event-link";
    link.textContent = "View event →";
    card.append(label, title, venue, link);
    grid.append(card);
  }
  section.hidden = false;
}

async function initializeHome() {
  if(!document.body.classList.contains("home-page")) {
    initializeCountdown();
    if(eventId) {
      setEventLinks(eventId);
      return;
    }
    if(document.querySelector("[data-event-link]")) {
      try {
        const response = await fetch("/api/events", { cache: "no-store" });
        const events = await response.json();
        if(!response.ok) throw new Error(events.error || "Published events could not be loaded.");
        eventId = events[0]?.eventId || "";
        setEventLinks(eventId);
      } catch(error) {
        setEventLinks("");
        console.error("Could not load event links:", error);
      }
    }
    return;
  }
  const status = document.querySelector("#event-load-status");
  try {
    const response = await fetch("/api/events", { cache: "no-store" });
    const events = await response.json();
    if(!response.ok) throw new Error(events.error || "Published events could not be loaded.");
    if(!eventId) eventId = events[0]?.eventId || "";
    setEventLinks(eventId);
    if(eventId) {
      try {
        await loadHomeEvent(eventId);
      } catch(error) {
        status.hidden = false;
        status.textContent = `Event details could not be loaded: ${error.message}`;
        document.querySelector(".match-card").hidden = true;
        document.querySelector(".event-hero-bottom").hidden = true;
        document.querySelector("#event-details").hidden = true;
      }
    } else {
      status.hidden = false;
      status.textContent = "No published events are available yet. Please check back soon.";
      document.querySelector(".match-card").hidden = true;
      document.querySelector(".event-hero-bottom").hidden = true;
      document.querySelector("#event-details").hidden = true;
    }
    loadUpcomingEvents(events);
  } catch(error) {
    status.hidden = false;
    status.textContent = `Published events could not be loaded: ${error.message}`;
    setEventLinks("");
  }
}

initializeHome();

async function initializeHospitalityEvent() {
  const eventLabel = document.querySelector("[data-hospitality-event]");
  if(!eventLabel) return;
  try {
    let selectedEventId = eventId;
    if(!selectedEventId) {
      const eventsResponse = await fetch("/api/events", { cache: "no-store" });
      const events = await eventsResponse.json();
      if(!eventsResponse.ok) throw new Error(events.error || "Published events could not be loaded.");
      selectedEventId = events[0]?.eventId || "";
    }
    if(!selectedEventId) {
      eventLabel.textContent = "Event details will be published when tickets are available.";
      setEventLinks("");
      return;
    }
    const response = await fetch(`/api/events/${encodeURIComponent(selectedEventId)}`, { cache: "no-store" });
    const event = await response.json();
    if(!response.ok) throw new Error(event.error || "Event details could not be loaded.");
    const startsAt = new Date(event.startsAt);
    eventLabel.textContent = `${event.title} · ${startsAt.toLocaleString("en-KE", {
      weekday: "short", day: "numeric", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit"
    })} · ${event.venue}`;
    setEventLinks(selectedEventId);
  } catch(error) {
    eventLabel.textContent = "Event details could not be loaded. Please try again later.";
    setEventLinks("");
    console.error("Could not load hospitality event details:", error);
  }
}

initializeHospitalityEvent();
