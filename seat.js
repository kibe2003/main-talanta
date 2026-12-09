const eventId = new URLSearchParams(window.location.search).get("event");
const areaGrid = document.querySelector("#area-grid");
const areaMessage = document.querySelector("#area-message");
const seatPicker = document.querySelector("#seat-picker");
const seatGrid = document.querySelector("#seat-grid");
const seatMessage = document.querySelector("#seat-message");
const checkoutMessage = document.querySelector("#checkout-message");
const categoryFilter = document.querySelector("#category-filter");
const levelFilter = document.querySelector("#level-filter");
const continueButton = document.querySelector("#continue-button");
const stadiumLevels = ["Level 1", "Level 2", "Level 3"];
const seatPageSize = 200;
let currentEvent;
let areas = [];
let currentArea;
let selectedSeats = new Set();
let seatsById = new Map();
let seatOffset = 0;

function formatPrice(value) {
  return `KSh ${Number(value).toLocaleString("en-KE")}`;
}

function setMessage(element, message, isError = false) {
  element.textContent = message;
  element.classList.toggle("error", isError);
}

async function getJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Could not load seating information.");
  return data;
}

function createFilterOptions(select, values, placeholder) {
  const previous = select.value;
  select.replaceChildren(new Option(placeholder, ""));
  for (const value of values) select.add(new Option(value, value));
  if (values.includes(previous)) select.value = previous;
}

function visibleAreas() {
  return areas.filter(area =>
    (!categoryFilter.value || area.category === categoryFilter.value) &&
    (!levelFilter.value || area.level === levelFilter.value)
  );
}

function areaStatus(area) {
  if (area.saleStatus === "soon") return { label: "Not yet on sale", action: "Soon", disabled: true };
  if (area.saleStatus === "closed") return { label: "Sales closed", action: "Closed", disabled: true };
  if (area.seatCount < 1) {
    return { label: "Seat inventory not configured", action: "Unavailable", disabled: true };
  }
  if (area.saleStatus === "sold_out") {
    return { label: "All configured seats are sold", action: "Sold out", disabled: true };
  }
  if (area.availableCount < 1) {
    const reason = area.counts.reserved
      ? "All remaining seats are currently reserved"
      : "No seats are currently available";
    return { label: reason, action: "Unavailable", disabled: true };
  }
  return {
    label: `${area.availableCount} available${area.capacity ? ` · capacity ${area.capacity}` : ""}`,
    action: "Choose seats",
    disabled: false
  };
}

function renderAreas() {
  areaGrid.replaceChildren();
  const filtered = visibleAreas();
  for (const level of stadiumLevels) {
    if (levelFilter.value && levelFilter.value !== level) continue;
    const section = document.createElement("section");
    section.className = "level-group";
    const heading = document.createElement("div");
    heading.className = "level-group-heading";
    const title = document.createElement("h3");
    title.textContent = level;
    const count = document.createElement("span");
    const levelAreas = filtered.filter(area => area.level === level);
    count.textContent = `${levelAreas.length} ${levelAreas.length === 1 ? "area" : "areas"}`;
    heading.append(title, count);
    const cards = document.createElement("div");
    cards.className = "level-area-grid";
    for (const area of levelAreas) {
      const status = areaStatus(area);
      const card = document.createElement("article");
      card.className = `area-card${status.disabled ? " unavailable" : ""}`;
      if (area.category.toLowerCase() === "platinum") card.classList.add("platinum");
      if (area.photoUrl) {
        const photo = document.createElement("img");
        photo.className = "area-photo";
        photo.src = area.photoUrl;
        photo.alt = `${area.areaNumber} seating area`;
        photo.loading = "lazy";
        photo.referrerPolicy = "no-referrer";
        photo.draggable = false;
        card.append(photo);
      } else {
        const placeholder = document.createElement("div");
        placeholder.className = "area-photo-placeholder";
        placeholder.textContent = "Area photograph coming soon";
        card.append(placeholder);
      }

      const content = document.createElement("div");
      content.className = "area-card-content";
      const identity = document.createElement("div");
      identity.className = "area-card-identity";
      const number = document.createElement("h4");
      number.textContent = area.areaNumber;
      const category = document.createElement("p");
      category.textContent = area.category;
      identity.append(number, category);

      const statusBadge = document.createElement("span");
      statusBadge.className = `area-status ${area.saleStatus}`;
      statusBadge.textContent = status.label;
      const detail = document.createElement("div");
      detail.className = "area-card-detail";
      const price = document.createElement("strong");
      price.textContent = formatPrice(area.price);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "area-action";
      button.textContent = status.action;
      button.disabled = status.disabled;
      button.addEventListener("click", () => openArea(area));
      detail.append(price, button);
      content.append(identity, statusBadge, detail);
      card.append(content);
      if (area.categoryTheme) {
        statusBadge.style.setProperty("--category-theme", area.categoryTheme);
        statusBadge.classList.add("themed");
      }
      cards.append(card);
    }
    if (!levelAreas.length) {
      const empty = document.createElement("p");
      empty.className = "level-empty";
      empty.textContent = "No seating areas are currently listed on this level.";
      cards.append(empty);
    }
    section.append(heading, cards);
    areaGrid.append(section);
  }
}

async function loadAreas() {
  if (!eventId) return;
  setMessage(areaMessage, "Loading current availability…");
  try {
    areas = await getJson(`/api/events/${encodeURIComponent(eventId)}/areas`);
    createFilterOptions(categoryFilter, [...new Set(areas.map(area => area.category))].sort(), "All categories");
    createFilterOptions(levelFilter, stadiumLevels, "All levels");
    renderAreas();
    setMessage(areaMessage, areas.length
      ? "Availability updates as seats are held or booked."
      : "No seating areas have been published for this event yet.");
  } catch (error) {
    setMessage(areaMessage, error.message, true);
  }
}

async function openArea(area) {
  if (area.saleStatus !== "on_sale") return;
  currentArea = area;
  seatOffset = 0;
  selectedSeats = new Set();
  seatsById = new Map();
  seatPicker.hidden = false;
  document.querySelector("#seat-picker-title").textContent = `${area.areaNumber} · ${area.category}`;
  setMessage(seatMessage, "Loading seats…");
  await loadSeats();
  seatPicker.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function loadSeats() {
  if (!currentArea) return;
  try {
    const result = await getJson(
      `/api/events/${encodeURIComponent(eventId)}/areas/${encodeURIComponent(currentArea.areaId)}/seats?offset=${seatOffset}&limit=${seatPageSize}`
    );
    for (const seat of result.seats) seatsById.set(seat.seatId, seat);
    for (const seatId of selectedSeats) {
      if (seatsById.has(seatId) && seatsById.get(seatId).status !== "available") selectedSeats.delete(seatId);
    }
    renderSeats(result.seats);
    const pageCount = Math.max(1, Math.ceil(result.counts.total / seatPageSize));
    const page = Math.floor(seatOffset / seatPageSize) + 1;
    const pagination = document.querySelector("#public-seat-pagination");
    pagination.hidden = result.counts.total <= seatPageSize;
    document.querySelector("#public-seat-page-label").textContent =
      `Page ${page} of ${pageCount} · ${result.counts.available} available, ${result.counts.reserved} reserved, ${result.counts.sold} sold, ${result.counts.unavailable} unavailable`;
    document.querySelector("#public-seat-prev").disabled = seatOffset === 0;
    document.querySelector("#public-seat-next").disabled = seatOffset + seatPageSize >= result.counts.total;
    setMessage(seatMessage, result.seats.length
      ? `Select up to six available seats. ${result.counts.total} configured in this area.`
      : "No individual seats have been added to this area yet.", !result.seats.length);
    updateSummary();
  } catch (error) {
    setMessage(seatMessage, error.message, true);
  }
}

function renderSeats(seats) {
  seatGrid.replaceChildren();
  const rows = new Map();
  for (const seat of seats) {
    if (!rows.has(seat.rowLabel)) rows.set(seat.rowLabel, []);
    rows.get(seat.rowLabel).push(seat);
  }
  for (const [rowLabel, rowSeats] of rows) {
    const row = document.createElement("div");
    row.className = "seat-row";
    const label = document.createElement("span");
    label.className = "seat-row-label";
    label.textContent = rowLabel;
    const rowButtons = document.createElement("div");
    rowButtons.className = "seat-row-buttons";
    for (const seat of rowSeats) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `seat-choice ${seat.status}${selectedSeats.has(seat.seatId) ? " selected" : ""}`;
      button.textContent = seat.seatNumber;
      button.title = `Row ${seat.rowLabel}, seat ${seat.seatNumber}: ${seat.status}`;
      button.setAttribute("aria-pressed", String(selectedSeats.has(seat.seatId)));
      button.disabled = seat.status !== "available";
      button.addEventListener("click", () => toggleSeat(seat));
      rowButtons.append(button);
    }
    row.append(label, rowButtons);
    seatGrid.append(row);
  }
}

function toggleSeat(seat) {
  if (seat.status !== "available") return;
  if (selectedSeats.has(seat.seatId)) {
    selectedSeats.delete(seat.seatId);
  } else if (selectedSeats.size >= 6) {
    setMessage(seatMessage, "You can select up to six seats per booking.", true);
    return;
  } else {
    selectedSeats.add(seat.seatId);
  }
  renderSeats([...seatsById.values()]);
  setMessage(seatMessage, "Select up to six available seats.");
  updateSummary();
}

function updateSummary() {
  const seats = [...selectedSeats].map(seatId => seatsById.get(seatId)).filter(Boolean);
  const total = seats.length * Number(currentArea ? currentArea.price : 0);
  document.querySelector("#summary-event").textContent = currentEvent
    ? `${currentEvent.homeTeam} vs ${currentEvent.awayTeam}`
    : "Event details unavailable";
  document.querySelector("#summary-seats").textContent = seats.length
    ? `${currentArea.areaNumber}: ${seats.map(seat => `${seat.rowLabel}-${seat.seatNumber}`).join(", ")}`
    : "No seats selected";
  document.querySelector("#summary-count").textContent = String(seats.length);
  document.querySelector("#summary-total").textContent = formatPrice(total);
  continueButton.disabled = !seats.length;
}

async function continueToPayment() {
  if (!currentArea || !selectedSeats.size) return;
  continueButton.disabled = true;
  setMessage(checkoutMessage, "Holding your seats…");
  try {
    const response = await fetch(`/api/events/${encodeURIComponent(eventId)}/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ areaId: currentArea.areaId, seatIds: [...selectedSeats] })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not reserve those seats.");
    const selection = [...selectedSeats].map(seatId => seatsById.get(seatId));
    sessionStorage.setItem("talanta-reservation", JSON.stringify({
      eventId,
      areaId: currentArea.areaId,
      areaNumber: currentArea.areaNumber,
      category: currentArea.category,
      level: currentArea.level,
      price: currentArea.price,
      seatIds: [...selectedSeats],
      seats: selection.map(seat => `${seat.rowLabel}-${seat.seatNumber}`),
      holdId: data.holdId,
      accessToken: data.accessToken,
      expiresAt: data.expiresAt
    }));
    window.location.href = `payment.html?event=${encodeURIComponent(eventId)}`;
  } catch (error) {
    setMessage(checkoutMessage, error.message, true);
    await loadSeats();
    continueButton.disabled = !selectedSeats.size;
  }
}

async function initialize() {
  if (!eventId) {
    document.querySelector("#event-title").textContent = "Choose an event first";
    document.querySelector("#event-details").textContent = "Open ticket selection from a published event.";
    setMessage(areaMessage, "No event ID was provided.", true);
    return;
  }
  const eventUrl = `/api/events/${encodeURIComponent(eventId)}`;
  try {
    currentEvent = await getJson(eventUrl);
    document.title = `Choose seats · ${currentEvent.title}`;
    document.querySelector("#event-title").textContent = currentEvent.title;
    document.querySelector("#event-meta").textContent = `${currentEvent.homeTeam} vs ${currentEvent.awayTeam}`;
    document.querySelector("#event-details").textContent =
      `${new Date(currentEvent.startsAt).toLocaleString("en-KE", { dateStyle: "long", timeStyle: "short" })} · ${currentEvent.venue}`;
    document.querySelector("#summary-event").textContent = `${currentEvent.homeTeam} vs ${currentEvent.awayTeam}`;
    document.querySelector("#match-link").href = `index.html?event=${encodeURIComponent(eventId)}`;
    document.querySelector("#back-link").href = `index.html?event=${encodeURIComponent(eventId)}`;
    await loadAreas();
  } catch (error) {
    document.querySelector("#event-title").textContent = "Event unavailable";
    document.querySelector("#event-details").textContent = error.message;
    setMessage(areaMessage, error.message, true);
  }
}

categoryFilter.addEventListener("change", renderAreas);
levelFilter.addEventListener("change", renderAreas);
document.querySelector("#refresh-seats").addEventListener("click", loadSeats);
document.querySelector("#public-seat-prev").addEventListener("click", () => {
  seatOffset = Math.max(0, seatOffset - seatPageSize);
  loadSeats();
});
document.querySelector("#public-seat-next").addEventListener("click", () => {
  seatOffset += seatPageSize;
  loadSeats();
});
continueButton.addEventListener("click", continueToPayment);
initialize();
