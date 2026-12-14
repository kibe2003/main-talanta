let csrfToken = "";
let currentUser = null;
let events = [];
let categories = [];
let areas = [];
let websiteSettings = null;
let currentAreaId = "";
let seatOffset = 0;
const seatPageSize = 200;
let photoLibrary = [];
let uploadedImage = null;
let uploadedPreviewUrl = "";
let adminPaymentPoll = null;
const loginPanel = document.querySelector("#login-panel");
const dashboard = document.querySelector("#dashboard");
const loginMessage = document.querySelector("#login-message");
const adminStatus = document.querySelector("#admin-status");

function showStatus(message, isError = false, target = adminStatus) {
  target.textContent = message;
  target.classList.toggle("error", isError);
}

async function api(url, options = {}) {
  const method = options.method || "GET";
  const headers = { ...(options.headers || {}) };
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.json);
  }
  if (csrfToken && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  const response = await fetch(url, {
    method,
    headers,
    body: options.body,
    credentials: "same-origin",
    cache: "no-store"
  });
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The request could not be completed.");
  return data;
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function activeEventId() {
  return document.querySelector("#active-event").value;
}

function setCurrentUser(user) {
  currentUser = user;
  document.querySelector("#admin-identity").textContent = user.username;
  document.querySelector("#admin-role").textContent = user.role === "admin" ? "Owner / Super Admin" : "Staff";
  document.querySelector("#logout-button").hidden = false;
  for (const element of document.querySelectorAll("[data-admin-only]")) {
    element.hidden = user.role !== "admin";
  }
  for (const element of document.querySelectorAll("[data-owner-only]")) {
    element.hidden = user.role !== "admin";
  }
}

function tab(panelId) {
  for (const button of document.querySelectorAll(".admin-tab")) {
    const active = button.dataset.panelTarget === panelId;
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll(".admin-panel")) {
    panel.hidden = panel.id !== panelId;
  }
  const loads = {
    "events-panel": loadEvents,
    "areas-panel": loadCategoriesAndAreas,
    "seats-panel": loadSeatAreas,
    "payments-panel": loadPayments,
    "bookings-panel": loadBookingsAndCustomers,
    "settings-panel": loadSettings,
    "website-panel": loadWebsiteSettings,
    "staff-panel": loadStaff
  };
  if (loads[panelId]) loads[panelId]().catch(error => showStatus(error.message, true));
}

async function loadEvents() {
  events = await api("/api/admin/events");
  const picker = document.querySelector("#active-event");
  const previous = picker.value;
  picker.replaceChildren();
  for (const event of events) picker.add(new Option(`${event.title} · ${event.status}`, event.eventId));
  if (events.some(event => event.eventId === previous)) picker.value = previous;
  else if (events.length) picker.value = events[0].eventId;
  renderEvents();
  if (!events.length) {
    picker.add(new Option("No events yet", ""));
    document.querySelector("#area-list").replaceChildren();
  }
  if (activeEventId()) await loadCategoriesAndAreas();
}

function renderEvents() {
  const list = document.querySelector("#event-list");
  list.replaceChildren();
  for (const event of events) {
    const card = makeElement("article", "admin-list-item");
    const head = makeElement("div", "admin-list-item-head");
    const info = document.createElement("div");
    info.append(
      makeElement("h4", "", event.title),
      makeElement("p", "", `${event.homeTeam} vs ${event.awayTeam} · ${event.status}`),
      makeElement("p", "", `${new Date(event.startsAt).toLocaleString()} · ${event.areaCount} areas · ${event.seatCount} seats`)
    );
    const actions = makeElement("div", "admin-list-actions");
    const useButton = makeElement("button", "admin-button secondary", "Use event");
    useButton.type = "button";
    useButton.addEventListener("click", () => {
      document.querySelector("#active-event").value = event.eventId;
      loadCategoriesAndAreas().catch(error => showStatus(error.message, true));
      fillEventForm(event);
    });
    actions.append(useButton);
    const editButton = makeElement("button", "admin-button", "Edit");
    editButton.type = "button";
    editButton.addEventListener("click", () => fillEventForm(event));
    actions.append(editButton);
    head.append(info);
    card.append(head, actions);
    list.append(card);
  }
}

function fillEventForm(event) {
  document.querySelector("#event-id").value = event.eventId;
  document.querySelector("#event-id").readOnly = true;
  document.querySelector("#event-title").value = event.title;
  document.querySelector("#event-home-team").value = event.homeTeam;
  document.querySelector("#event-away-team").value = event.awayTeam;
  const localStart = new Date(event.startsAt);
  localStart.setMinutes(localStart.getMinutes() - localStart.getTimezoneOffset());
  document.querySelector("#event-starts-at").value = localStart.toISOString().slice(0, 16);
  document.querySelector("#event-venue").value = event.venue;
  document.querySelector("#event-home-crest").value = event.homeCrestPath || "";
  document.querySelector("#event-away-crest").value = event.awayCrestPath || "";
  document.querySelector("#event-status").value = event.status;
  document.querySelector("#save-event").textContent = "Save event";
  document.querySelector("#delete-event").hidden = false;
  document.querySelector("#active-event").value = event.eventId;
}

function resetEventForm() {
  const form = document.querySelector("#event-form");
  form.reset();
  document.querySelector("#event-id").readOnly = false;
  document.querySelector("#event-status").value = "draft";
  document.querySelector("#save-event").textContent = "Create event";
  document.querySelector("#delete-event").hidden = true;
}

async function loadCategoriesAndAreas() {
  const eventId = activeEventId();
  if (!eventId) return;
  [categories, areas, photoLibrary] = await Promise.all([
    api(`/api/admin/events/${encodeURIComponent(eventId)}/categories`),
    api(`/api/admin/areas?event=${encodeURIComponent(eventId)}`),
    api("/api/admin/photos")
  ]);
  renderCategories();
  renderAreas();
  renderCategorySelect();
  renderPhotoLibrary();
}

function renderCategories() {
  const list = document.querySelector("#category-list");
  list.replaceChildren();
  for (const category of categories) {
    const card = makeElement("article", "admin-list-item");
    card.append(
      makeElement("h4", "", `${category.name}${category.active ? "" : " · Inactive"}`),
      makeElement("p", "", `${category.description || "No description"} · Order ${category.sortOrder}`)
    );
    if (category.theme) {
      const theme = makeElement("span", "category-theme-chip", "Visual theme");
      theme.style.setProperty("--category-theme", category.theme);
      card.append(theme);
    }
    const actions = makeElement("div", "admin-list-actions");
    const edit = makeElement("button", "admin-button secondary", "Edit");
    edit.type = "button";
    edit.addEventListener("click", () => fillCategoryForm(category));
    const active = makeElement("button", "admin-button secondary", category.active ? "Deactivate" : "Activate");
    active.type = "button";
    active.addEventListener("click", () => saveCategory({ ...category, active: !category.active }));
    const remove = makeElement("button", "admin-button danger", "Delete");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Delete category “${category.name}”?`)) return;
      try {
        await api(`/api/admin/categories/${encodeURIComponent(category.categoryId)}`, { method: "DELETE" });
        await loadCategoriesAndAreas();
        showStatus("Category deleted.");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    actions.append(edit, active, remove);
    card.append(actions);
    list.append(card);
  }
}

function resetCategoryForm() {
  document.querySelector("#category-form").reset();
  document.querySelector("#category-id").value = "";
  document.querySelector("#category-order").value = "0";
  document.querySelector("#category-active").checked = true;
  document.querySelector("#category-theme").disabled = true;
  document.querySelector("#save-category").textContent = "Add category";
}

function fillCategoryForm(category) {
  document.querySelector("#category-id").value = category.categoryId;
  document.querySelector("#category-name").value = category.name;
  document.querySelector("#category-description").value = category.description || "";
  document.querySelector("#category-order").value = category.sortOrder;
  document.querySelector("#category-active").checked = Boolean(category.active);
  document.querySelector("#category-theme-enabled").checked = Boolean(category.theme);
  document.querySelector("#category-theme").value = category.theme || "#7f1f3a";
  document.querySelector("#category-theme").disabled = !category.theme;
  document.querySelector("#save-category").textContent = "Save category";
  document.querySelector("#category-form").scrollIntoView({ behavior: "smooth", block: "center" });
}

async function saveCategory(category) {
  const isEditing = Boolean(category.categoryId);
  const payload = {
    name: category.name.trim(),
    description: category.description.trim(),
    sortOrder: Number(category.sortOrder),
    active: Boolean(category.active),
    theme: category.theme || null
  };
  try {
    if (isEditing) {
      await api(`/api/admin/categories/${encodeURIComponent(category.categoryId)}`, {
        method: "PUT",
        json: payload
      });
    } else {
      await api(`/api/admin/events/${encodeURIComponent(activeEventId())}/categories`, {
        method: "POST",
        json: payload
      });
    }
    if (!isEditing) resetCategoryForm();
    await loadCategoriesAndAreas();
    showStatus(isEditing ? "Category updated." : "Category added.");
  } catch (error) {
    showStatus(error.message, true);
  }
}

function renderCategorySelect(selectedId = "") {
  const select = document.querySelector("#area-category");
  select.replaceChildren(new Option("Select a category", ""));
  for (const category of categories) {
    if (category.active || category.categoryId === selectedId) {
      select.add(new Option(`${category.name}${category.active ? "" : " · Inactive"}`, category.categoryId));
    }
  }
  select.value = categories.some(category => category.categoryId === selectedId) ? selectedId : "";
}

function renderAreas() {
  const list = document.querySelector("#area-list");
  list.replaceChildren();
  renderInventorySummary();
  const groups = [
    ...["Level 1", "Level 2", "Level 3"].map(level => ({
      label: level,
      areas: areas.filter(area => area.level === level)
    }))
  ];
  const assignedLevels = new Set(["Level 1", "Level 2", "Level 3"]);
  const unassignedAreas = areas.filter(area => !assignedLevels.has(area.level));
  if (unassignedAreas.length) groups.push({ label: "Needs level assignment", areas: unassignedAreas });
  for (const group of groups) {
    const section = makeElement("section", "admin-level-group");
    const heading = makeElement("div", "admin-level-heading");
    heading.append(
      makeElement("h4", "", group.label),
      makeElement("span", "", `${group.areas.length} ${group.areas.length === 1 ? "area" : "areas"}`)
    );
    const cards = makeElement("div", "admin-card-list");
    for (const area of group.areas) {
      const card = makeElement("article", "admin-list-item");
      const head = makeElement("div", "admin-list-item-head");
      const info = document.createElement("div");
      info.append(
        makeElement("h4", "", `${area.areaNumber} · ${area.category}`),
        makeElement("p", "", `KSh ${Number(area.price).toLocaleString()} · ${area.saleStatus} · order ${area.sortOrder}`),
        makeElement("p", "", `${area.inventory.total} / ${area.capacity || "not set"} seats · ${area.inventory.available} available · ${area.inventory.reserved} reserved · ${area.inventory.sold} sold · ${area.inventory.unavailable} unavailable`)
      );
      const actions = makeElement("div", "admin-list-actions");
      const edit = makeElement("button", "admin-button secondary", "Edit area");
      edit.type = "button";
      edit.addEventListener("click", () => fillAreaForm(area));
      const seats = makeElement("button", "admin-button", "Manage seats");
      seats.type = "button";
      seats.addEventListener("click", () => {
        document.querySelector("#seat-area-select").value = area.areaId;
        tab("seats-panel");
        loadSeats(area.areaId).catch(error => showStatus(error.message, true));
      });
      actions.append(edit, seats);
      head.append(info);
      if (area.photoPath) {
        const image = document.createElement("img");
        image.src = area.photoPath;
        image.alt = `${area.areaNumber} seating area`;
        image.width = 88;
        image.height = 65;
        image.loading = "lazy";
        image.style.objectFit = "cover";
        head.append(image);
      }
      card.append(head, actions);
      cards.append(card);
    }
    section.append(heading, cards);
    list.append(section);
  }
}

function renderInventorySummary() {
  const summary = document.querySelector("#inventory-summary");
  summary.replaceChildren();
  const groups = [
    { label: "Total inventory", areas },
    ...["Level 1", "Level 2", "Level 3"].map(level => ({
      label: level,
      areas: areas.filter(area => area.level === level)
    }))
  ];
  for (const group of groups) {
    const totals = group.areas.reduce((result, area) => {
      for (const key of ["total", "available", "reserved", "sold", "unavailable"]) {
        result[key] += area.inventory[key];
      }
      return result;
    }, { total: 0, available: 0, reserved: 0, sold: 0, unavailable: 0 });
    const card = makeElement("article", "inventory-summary-card");
    card.append(
      makeElement("h4", "", group.label),
      makeElement("strong", "", totals.total.toLocaleString()),
      makeElement("p", "", `${totals.available} available · ${totals.reserved} reserved · ${totals.sold} sold · ${totals.unavailable} unavailable`)
    );
    summary.append(card);
  }
}

function renderPhotoLibrary() {
  const select = document.querySelector("#area-photo-library");
  const previous = select.value;
  select.replaceChildren(new Option("No photograph selected", ""));
  for (const photoUrl of photoLibrary) {
    select.add(new Option(photoUrl.split("/").pop(), photoUrl));
  }
  if ([...select.options].some(option => option.value === previous)) select.value = previous;
}

function validImageAddress(value) {
  try {
    const parsedUrl = new URL(value);
    const hostname = parsedUrl.hostname.toLowerCase();
    return parsedUrl.protocol === "https:" && Boolean(hostname) &&
      !parsedUrl.username && !parsedUrl.password && hostname !== "localhost" &&
      !hostname.includes(":") && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) &&
      !/\.(?:local|internal)$/.test(hostname);
  } catch {
    return false;
  }
}

function resetAreaForm() {
  document.querySelector("#area-form").reset();
  document.querySelector("#area-id").value = "";
  document.querySelector("#area-current-photo").value = "";
  document.querySelector("#area-form-title").textContent = "Add a seating area";
  document.querySelector("#area-photo-current").textContent = "";
  document.querySelector("#delete-area").hidden = true;
  document.querySelector("#area-photo").value = "";
  document.querySelector("#area-photo-library").value = "";
  document.querySelector("#area-photo-url").value = "";
  document.querySelector("#area-photo-preview-wrap").hidden = true;
  document.querySelector("#photo-crop-controls").hidden = true;
  if (uploadedPreviewUrl) URL.revokeObjectURL(uploadedPreviewUrl);
  uploadedPreviewUrl = "";
  uploadedImage = null;
  renderCategorySelect();
}

function fillAreaForm(area) {
  document.querySelector("#area-id").value = area.areaId;
  document.querySelector("#area-current-photo").value = area.photoPath || "";
  document.querySelector("#area-photo-url").value = area.photoPath && /^https:\/\//i.test(area.photoPath)
    ? area.photoPath
    : "";
  document.querySelector("#area-number").value = area.areaNumber;
  document.querySelector("#area-level").value = area.level || "";
  document.querySelector("#area-price").value = area.price;
  document.querySelector("#area-capacity").value = area.capacity || area.seatCount;
  document.querySelector("#area-order").value = area.sortOrder || 0;
  document.querySelector("#area-sale-status").value = area.saleStatus === "sold_out" ? "on_sale" : area.saleStatus;
  renderCategorySelect(area.categoryId);
  document.querySelector("#area-form-title").textContent = `Edit ${area.areaNumber}`;
  document.querySelector("#area-photo-current").textContent = area.photoPath ? `Current image: ${area.photoPath}` : "No custom photograph uploaded.";
  if (area.photoPath && ![...document.querySelector("#area-photo-library").options]
    .some(option => option.value === area.photoPath)) {
    document.querySelector("#area-photo-library").add(new Option(area.photoPath, area.photoPath));
  }
  document.querySelector("#area-photo-library").value =
    area.photoPath && !/^https:\/\//i.test(area.photoPath) ? area.photoPath : "";
  showPhotoPreview(area.photoPath || "");
  document.querySelector("#delete-area").hidden = false;
  document.querySelector("#area-form-title").scrollIntoView({ behavior: "smooth", block: "center" });
}

function showPhotoPreview(source) {
  const wrap = document.querySelector("#area-photo-preview-wrap");
  const preview = document.querySelector("#area-photo-preview");
  if (!source) {
    wrap.hidden = true;
    return;
  }
  preview.src = source;
  preview.referrerPolicy = "no-referrer";
  preview.draggable = false;
  const ratio = document.querySelector("#photo-crop-ratio").value;
  preview.style.aspectRatio = ratio === "original" && uploadedImage
    ? `${uploadedImage.naturalWidth} / ${uploadedImage.naturalHeight}`
    : ratio === "original" ? "16 / 9" : ratio.replace(":", " / ");
  preview.style.objectPosition = `${document.querySelector("#photo-crop-x").value}% ${document.querySelector("#photo-crop-y").value}%`;
  wrap.hidden = false;
}

function getCroppedPhotoBlob(outputType) {
  if (!uploadedImage) return Promise.reject(new Error("Choose a photograph to crop."));
  const width = uploadedImage.naturalWidth;
  const height = uploadedImage.naturalHeight;
  const ratioSelection = document.querySelector("#photo-crop-ratio").value;
  const ratios = { "16:9": 16 / 9, "4:3": 4 / 3, "1:1": 1 };
  const ratio = ratios[ratioSelection] || width / height;
  let cropWidth = width;
  let cropHeight = height;
  if (width / height > ratio) cropWidth = height * ratio;
  else cropHeight = width / ratio;
  const centerX = width * Number(document.querySelector("#photo-crop-x").value) / 100;
  const centerY = height * Number(document.querySelector("#photo-crop-y").value) / 100;
  const sourceX = Math.max(0, Math.min(width - cropWidth, centerX - cropWidth / 2));
  const sourceY = Math.max(0, Math.min(height - cropHeight, centerY - cropHeight / 2));
  const scale = Math.min(1, 1600 / cropWidth, 1200 / cropHeight);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(cropWidth * scale));
  canvas.height = Math.max(1, Math.round(cropHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) return Promise.reject(new Error("Your browser could not prepare the photo crop."));
  context.drawImage(uploadedImage, sourceX, sourceY, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height);
  const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(outputType) ? outputType : "image/jpeg";
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) {
        reject(new Error("The cropped photograph could not be created."));
      } else if (blob.size <= 5 * 1024 * 1024) {
        resolve(blob);
      } else {
        canvas.toBlob(compressed => {
          if (compressed && compressed.size <= 5 * 1024 * 1024) resolve(compressed);
          else reject(new Error("The resized photograph is still larger than 5 MB."));
        }, "image/jpeg", 0.82);
      }
    }, mimeType, mimeType === "image/png" ? undefined : 0.92);
  });
}

async function saveAreaPhoto(areaId) {
  const file = document.querySelector("#area-photo").files[0];
  if (!file) return null;
  if (file.size > 5 * 1024 * 1024) throw new Error("Choose a photo no larger than 5 MB.");
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Choose a JPEG, PNG, or WebP photograph.");
  }
  const original = await api("/api/admin/photos", {
    method: "POST",
    headers: { "Content-Type": file.type },
    body: file
  });
  photoLibrary.unshift(original.photoUrl);
  const cropped = await getCroppedPhotoBlob(file.type);
  const result = await api(`/api/admin/areas/${encodeURIComponent(areaId)}/photo`, {
    method: "POST",
    headers: { "Content-Type": cropped.type },
    body: cropped
  });
  document.querySelector("#area-photo-current").textContent = `Uploaded: ${result.photoUrl}`;
  if (!photoLibrary.includes(result.photoUrl)) photoLibrary.unshift(result.photoUrl);
  return result.photoUrl;
}

async function loadSeatAreas() {
  const eventId = activeEventId();
  if (!eventId) return;
  areas = await api(`/api/admin/areas?event=${encodeURIComponent(eventId)}`);
  const select = document.querySelector("#seat-area-select");
  const previous = select.value || currentAreaId;
  select.replaceChildren(new Option("Select an area", ""));
  for (const area of areas) select.add(new Option(`${area.level} · ${area.areaNumber} · ${area.category}`, area.areaId));
  if (areas.some(area => area.areaId === previous)) select.value = previous;
  if (select.value) await loadSeats(select.value);
}

async function loadSeats(areaId) {
  if (!areaId) return;
  if (currentAreaId !== areaId) seatOffset = 0;
  currentAreaId = areaId;
  const result = await api(
    `/api/admin/areas/${encodeURIComponent(areaId)}/seats?offset=${seatOffset}&limit=${seatPageSize}`
  );
  const counts = result.counts;
  document.querySelector("#seat-inventory-summary").textContent =
    `${counts.total} / ${result.capacity || "not set"} seats · ${counts.available} available · ${counts.reserved} reserved · ${counts.sold} sold · ${counts.unavailable} unavailable. Reserved and booked seats cannot be blocked or deleted.`;
  const pages = Math.max(1, Math.ceil(counts.total / seatPageSize));
  const page = Math.floor(seatOffset / seatPageSize) + 1;
  document.querySelector("#admin-seat-pagination").hidden = counts.total <= seatPageSize;
  document.querySelector("#admin-seat-page-label").textContent = `Page ${page} of ${pages}`;
  document.querySelector("#admin-seat-prev").disabled = seatOffset === 0;
  document.querySelector("#admin-seat-next").disabled = seatOffset + seatPageSize >= counts.total;
  renderSeats(result.seats);
}

function renderSeats(seats) {
  const list = document.querySelector("#seat-list");
  list.replaceChildren();
  for (const seat of seats) {
    const row = list.insertRow();
    row.insertCell().textContent = seat.rowLabel;
    row.insertCell().textContent = seat.seatNumber;
    row.insertCell().textContent = seat.blocked ? "Blocked" : seat.status;
    const actionsCell = row.insertCell();
    const actions = makeElement("div", "review-actions");
    const edit = makeElement("button", "admin-button secondary", "Edit");
    edit.type = "button";
    edit.disabled = ["reserved", "awaiting_verification", "confirmed", "sold"].includes(seat.status);
    edit.addEventListener("click", async () => {
      const rowLabel = window.prompt("Row label", seat.rowLabel);
      if (rowLabel === null) return;
      const seatNumber = window.prompt("Seat number", seat.seatNumber);
      if (seatNumber === null) return;
      try {
        await api(`/api/admin/seats/${encodeURIComponent(seat.seatId)}`, {
          method: "PATCH",
          json: { rowLabel, seatNumber, blocked: Boolean(seat.blocked) }
        });
        await loadSeats(currentAreaId);
        showStatus("Seat updated.");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    const move = makeElement("button", "admin-button secondary", "Move");
    move.type = "button";
    move.disabled = ["reserved", "awaiting_verification", "confirmed", "sold"].includes(seat.status);
    move.addEventListener("click", async () => {
      const destination = window.prompt(
        `Move to area name/section. Available areas: ${areas.map(area => area.areaNumber).join(", ")}`,
        ""
      );
      if (destination === null || !destination.trim()) return;
      const targetArea = areas.find(area =>
        area.areaNumber.trim().toLowerCase() === destination.trim().toLowerCase()
      );
      if (!targetArea) {
        showStatus("Enter an exact area name or section from the list.", true);
        return;
      }
      try {
        await api(`/api/admin/seats/${encodeURIComponent(seat.seatId)}`, {
          method: "PATCH",
          json: { areaId: targetArea.areaId, blocked: Boolean(seat.blocked) }
        });
        await loadSeats(currentAreaId);
        showStatus(`Seat moved to ${targetArea.areaNumber}.`);
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    const blocked = makeElement("button", "admin-button secondary", seat.blocked ? "Unblock" : "Block");
    blocked.type = "button";
    blocked.disabled = ["reserved", "awaiting_verification", "confirmed"].includes(seat.status);
    blocked.addEventListener("click", async () => {
      try {
        await api(`/api/admin/seats/${encodeURIComponent(seat.seatId)}`, {
          method: "PATCH",
          json: { blocked: !seat.blocked }
        });
        await loadSeats(currentAreaId);
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    const remove = makeElement("button", "admin-button danger", "Remove");
    remove.type = "button";
    remove.disabled = ["reserved", "awaiting_verification", "confirmed"].includes(seat.status);
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Remove row ${seat.rowLabel}, seat ${seat.seatNumber}?`)) return;
      try {
        await api(`/api/admin/seats/${encodeURIComponent(seat.seatId)}`, { method: "DELETE" });
        await loadSeats(currentAreaId);
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    actions.append(edit, move, blocked, remove);
    actionsCell.append(actions);
  }
}

async function loadPayments() {
  const payments = await api("/api/admin/manual-payments");
  const list = document.querySelector("#payment-list");
  list.replaceChildren();
  const pendingCount = payments.filter(payment => payment.status === "awaiting_verification").length;
  const paymentsTab = document.querySelector('[data-panel-target="payments-panel"]');
  if (paymentsTab) paymentsTab.textContent = pendingCount
    ? `Payment review (${pendingCount})`
    : "Payment review";
  for (const payment of payments) {
    const card = makeElement("article", "admin-list-item");
    const status = payment.status === "awaiting_verification"
      ? "Pending verification"
      : payment.status;
    card.append(
      makeElement("h4", "", `${payment.bookingReference || payment.id} · ${status}`),
      makeElement("p", "", `${payment.customerName} · ${payment.contact}`),
      makeElement("p", "", `${payment.section} × ${payment.quantity} · KSh ${Number(payment.amount).toLocaleString()}`),
      makeElement("p", "", `${payment.paymentMethod === "paystack" ? "Paystack" : payment.paymentMethod === "international" ? "Alternative payment" : "M-Pesa"} reference: ${payment.transactionReference}`)
    );
    if (payment.reviewNote) card.append(makeElement("p", "", `Review note: ${payment.reviewNote}`));
    if (payment.status === "pending_paystack") {
      card.append(makeElement("p", "seat-generator-help", "Waiting for Paystack to verify this checkout."));
    } else if (payment.status === "awaiting_verification" && payment.paymentMethod === "paystack") {
      card.append(makeElement("p", "seat-generator-help", "Paystack verified the payment. Approve it to confirm the booking and issue the seat QR codes."));
    }
    if (payment.status === "awaiting_verification") {
      if (currentUser.role === "admin") {
        const note = document.createElement("textarea");
        note.placeholder = "Optional internal review note";
        note.maxLength = 1000;
        note.setAttribute("aria-label", "Payment review note");
        const actions = makeElement("div", "admin-list-actions");
        for (const decision of ["approved", "declined"]) {
          const button = makeElement("button", `admin-button ${decision === "declined" ? "danger" : ""}`, decision === "approved" ? "Approve payment" : "Decline");
          button.type = "button";
          button.addEventListener("click", async () => {
            if (!window.confirm(`${decision === "approved" ? "Approve" : "Decline"} this Till payment reference?`)) return;
            try {
              const reviewed = await api(`/api/admin/manual-payments/${encodeURIComponent(payment.id)}/review`, {
                method: "POST",
                json: { decision, note: note.value }
              });
              await loadPayments();
              if (reviewed.ticketUrl) {
                showStatus("Payment approved. Copy this private ticket link and send it to the customer.");
                const ticketLink = document.createElement("a");
                ticketLink.href = reviewed.ticketUrl;
                ticketLink.textContent = " Open customer ticket link";
                ticketLink.target = "_blank";
                ticketLink.rel = "noopener noreferrer";
                adminStatus.append(ticketLink);
              } else {
                showStatus(decision === "approved"
                  ? "Payment approved. The customer's private ticket link now displays the seat QR codes."
                  : "Payment declined. The customer will not receive tickets.");
              }
            } catch (error) {
              showStatus(error.message, true);
            }
          });
          actions.append(button);
        }
        card.append(note, actions);
      } else {
        card.append(makeElement("p", "seat-generator-help", "Awaiting review by an administrator."));
      }
    }
    list.append(card);
  }
  if (!payments.length) list.append(makeElement("p", "seat-generator-help", "No payment references submitted yet."));
}

async function loadBookingsAndCustomers() {
  const [bookings, customers] = await Promise.all([
    api("/api/admin/bookings"),
    api("/api/admin/customers")
  ]);
  renderSimpleRecords("#booking-list", bookings, booking =>
    `${booking.bookingReference} · ${booking.status}`,
    booking => `${booking.eventTitle} · ${booking.customerName} · ${booking.contact} · KSh ${Number(booking.amount).toLocaleString()} · ${booking.seats || "No seat list"}`
  );
  const bookingList = document.querySelector("#booking-list");
  [...bookingList.children].forEach((card, index) => {
    const booking = bookings[index];
    if (!booking || booking.status !== "confirmed" || currentUser.role !== "admin") return;
    const linkButton = makeElement("button", "admin-button secondary", "Generate or reset private ticket link");
    linkButton.type = "button";
    linkButton.addEventListener("click", async () => {
      if (!window.confirm("Generate a new private ticket link? Any previously shared link for this booking will stop working.")) return;
      try {
        const result = await api(`/api/admin/bookings/${encodeURIComponent(booking.bookingId)}/ticket-link`, {
          method: "POST"
        });
        showStatus("Private ticket link generated. Share it directly with the customer.");
        const link = document.createElement("a");
        link.className = "admin-button";
        link.href = result.ticketUrl;
        link.textContent = " Open customer tickets";
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        adminStatus.append(link);
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    card.append(linkButton);
  });
  renderSimpleRecords("#customer-list", customers, customer => customer.name,
    customer => `${customer.contact} · ${customer.bookingCount} booking(s)`);
}

function renderSimpleRecords(selector, records, heading, detail) {
  const list = document.querySelector(selector);
  list.replaceChildren();
  for (const record of records) {
    const card = makeElement("article", "admin-list-item");
    card.append(makeElement("h4", "", heading(record)), makeElement("p", "", detail(record)));
    list.append(card);
  }
  if (!records.length) list.append(makeElement("p", "seat-generator-help", "No records yet."));
}

async function loadSettings() {
  const settings = await api("/api/admin/payment-settings");
  document.querySelector("#active-payment-provider").value = "manual";
  document.querySelector("#provider-name").value = settings.provider_name;
  document.querySelector("#business-number").value = settings.business_number;
  document.querySelector("#account-number").value = settings.account_number;
  document.querySelector("#instructions").value = settings.instructions;
  document.querySelector("#enabled").checked = Boolean(settings.enabled);
  document.querySelector("#international-instructions").value = settings.international_instructions || "";
  document.querySelector("#international-enabled").checked = Boolean(settings.international_enabled);
}

async function loadWebsiteSettings() {
  websiteSettings = await api("/api/admin/site-settings");
  document.querySelector("#contact-us-visible").checked = websiteSettings.contactUsVisible;
  document.querySelector("#help-support-visible").checked = websiteSettings.helpSupportVisible;
  document.querySelector("#email-inquiry-visible").checked = websiteSettings.emailInquiryVisible;
  document.querySelector("#whatsapp-visible").checked = websiteSettings.whatsappVisible;
  document.querySelector("#whatsapp-url").value = websiteSettings.whatsappUrl || "";
  document.querySelector("#telegram-visible").checked = websiteSettings.telegramVisible;
  document.querySelector("#telegram-url").value = websiteSettings.telegramUrl || "";
  document.querySelector("#support-information").value = websiteSettings.supportInformation || "";
  document.querySelector("#venue-location").value = websiteSettings.venueLocation || "";
  document.querySelector("#directions-url").value = websiteSettings.directionsUrl || "";
  document.querySelector("#accommodation-information").value = websiteSettings.accommodationInformation || "";
  document.querySelector("#visa-url").value = websiteSettings.visaUrl || "";
  document.querySelector("#visitor-guidance").value = websiteSettings.visitorGuidance || "";
  await loadEnquiries();
}

async function saveWebsiteSettings() {
  await api("/api/admin/site-settings", { method: "PUT", json: websiteSettings });
  websiteSettings = await api("/api/admin/site-settings");
}

async function loadEnquiries() {
  const enquiries = await api("/api/admin/enquiries");
  const list = document.querySelector("#enquiry-list");
  list.replaceChildren();
  for (const enquiry of enquiries) {
    const card = makeElement("article", "admin-list-item");
    card.append(
      makeElement("h4", "", `${enquiry.fullName} · ${enquiry.subject}`),
      makeElement("p", "", `${enquiry.email}${enquiry.phone ? ` · ${enquiry.phone}` : ""} · ${new Date(enquiry.createdAt).toLocaleString()}`),
      makeElement("p", "", enquiry.message)
    );
    const actions = makeElement("div", "admin-list-actions");
    const status = document.createElement("select");
    status.setAttribute("aria-label", "Enquiry status");
    for (const [value, label] of [["new", "New"], ["in_progress", "In progress"], ["resolved", "Resolved"]]) {
      status.add(new Option(label, value));
    }
    status.value = enquiry.status;
    const save = makeElement("button", "admin-button secondary", "Save status");
    save.type = "button";
    save.addEventListener("click", async () => {
      try {
        await api(`/api/admin/enquiries/${encodeURIComponent(enquiry.enquiryId)}`, {
          method: "PATCH",
          json: { status: status.value }
        });
        showStatus("Enquiry status updated.");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    const remove = makeElement("button", "admin-button danger", "Delete enquiry");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!window.confirm("Delete this customer enquiry?")) return;
      try {
        await api(`/api/admin/enquiries/${encodeURIComponent(enquiry.enquiryId)}`, { method: "DELETE" });
        await loadEnquiries();
        showStatus("Enquiry deleted.");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    actions.append(status, save, remove);
    card.append(actions);
    list.append(card);
  }
  if (!enquiries.length) list.append(makeElement("p", "seat-generator-help", "No customer enquiries yet."));
}

async function loadStaff() {
  if (currentUser.role !== "admin") return;
  const users = await api("/api/admin/users");
  renderSimpleRecords("#staff-list", users, user => `${user.username} · ${user.role}${user.active ? "" : " · disabled"}`,
    user => `Created ${new Date(user.createdAt).toLocaleString()}`);
  const list = document.querySelector("#staff-list");
  [...list.children].forEach((card, index) => {
    const user = users[index];
    if (!user || user.userId === currentUser.userId) return;
    const button = makeElement("button", "admin-button secondary", user.active ? "Disable account" : "Enable account");
    button.type = "button";
    button.addEventListener("click", async () => {
      try {
        await api(`/api/admin/users/${encodeURIComponent(user.userId)}`, {
          method: "PATCH",
          json: { active: !user.active }
        });
        await loadStaff();
        showStatus("Staff access updated.");
      } catch (error) {
        showStatus(error.message, true);
      }
    });
    card.append(button);
  });
}

async function startDashboard(user, token) {
  csrfToken = token;
  setCurrentUser(user);
  loginPanel.hidden = true;
  dashboard.hidden = false;
  if (user.role === "admin" &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      typeof window.enableTalantaNotifications === "function") {
    window.enableTalantaNotifications("admin").catch(() => {});
  }
  if (user.role === "admin") {
    await loadEvents();
    if (adminPaymentPoll) window.clearInterval(adminPaymentPoll);
    adminPaymentPoll = window.setInterval(() => {
      loadPayments().catch(() => {});
    }, 30000);
  } else {
    tab("payments-panel");
  }
}

document.querySelector("#login-form").addEventListener("submit", async event => {
  event.preventDefault();
  showStatus("Signing in…", false, loginMessage);
  const username = document.querySelector("#login-username").value.trim();
  const password = document.querySelector("#login-password").value;
  try {
    const result = await api("/api/admin/session", {
      method: "POST",
      json: { username, password }
    });
    document.querySelector("#login-password").value = "";
    await startDashboard({ userId: result.userId, username: result.username, role: result.role }, result.csrfToken);
    showStatus("Signed in successfully.");
  } catch (error) {
    showStatus(error.message, true, loginMessage);
  }
});

document.querySelector("#logout-button").addEventListener("click", async () => {
  try {
    await api("/api/admin/session", { method: "DELETE" });
  } catch (error) {
    showStatus(error.message, true);
  }
  csrfToken = "";
  currentUser = null;
  if (adminPaymentPoll) {
    window.clearInterval(adminPaymentPoll);
    adminPaymentPoll = null;
  }
  dashboard.hidden = true;
  loginPanel.hidden = false;
  document.querySelector("#logout-button").hidden = true;
});

for (const button of document.querySelectorAll(".admin-tab")) {
  button.addEventListener("click", () => tab(button.dataset.panelTarget));
}
document.querySelector("#active-event").addEventListener("change", () => {
  resetAreaForm();
  loadCategoriesAndAreas().catch(error => showStatus(error.message, true));
  loadSeatAreas().catch(error => showStatus(error.message, true));
  const selected = events.find(event => event.eventId === activeEventId());
  if (selected) fillEventForm(selected);
});

document.querySelector("#event-form").addEventListener("submit", async event => {
  event.preventDefault();
  const eventId = document.querySelector("#event-id").value.trim();
  const payload = {
    eventId,
    title: document.querySelector("#event-title").value.trim(),
    homeTeam: document.querySelector("#event-home-team").value.trim(),
    awayTeam: document.querySelector("#event-away-team").value.trim(),
    startsAt: new Date(document.querySelector("#event-starts-at").value).toISOString(),
    venue: document.querySelector("#event-venue").value.trim(),
    homeCrestPath: document.querySelector("#event-home-crest").value.trim(),
    awayCrestPath: document.querySelector("#event-away-crest").value.trim(),
    status: document.querySelector("#event-status").value
  };
  const editing = document.querySelector("#event-id").readOnly;
  try {
    if (editing) {
      await api(`/api/admin/events/${encodeURIComponent(eventId)}`, { method: "PUT", json: payload });
    } else {
      await api("/api/admin/events", { method: "POST", json: payload });
    }
    document.querySelector("#active-event").value = eventId;
    resetEventForm();
    await loadEvents();
    showStatus(editing ? "Event updated." : "Event created.");
  } catch (error) {
    showStatus(error.message, true);
  }
});
document.querySelector("#new-event").addEventListener("click", resetEventForm);
document.querySelector("#delete-event").addEventListener("click", async () => {
  const eventId = document.querySelector("#event-id").value;
  if (!window.confirm("Delete this event? Events with booking history must be archived.")) return;
  try {
    await api(`/api/admin/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
    resetEventForm();
    await loadEvents();
    showStatus("Event deleted.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#category-form").addEventListener("submit", async event => {
  event.preventDefault();
  const categoryId = document.querySelector("#category-id").value;
  await saveCategory({
    categoryId,
    name: document.querySelector("#category-name").value,
    description: document.querySelector("#category-description").value,
    sortOrder: document.querySelector("#category-order").value,
    active: document.querySelector("#category-active").checked,
    theme: document.querySelector("#category-theme-enabled").checked
      ? document.querySelector("#category-theme").value
      : null
  });
});
document.querySelector("#clear-category-form").addEventListener("click", resetCategoryForm);
document.querySelector("#add-standard-categories").addEventListener("click", async () => {
  const standardCategories = [
    ["VIP", 1],
    ["Platinum", 2],
    ["Gold", 3],
    ["Silver", 4],
    ["Bronze", 5],
    ["Regular", 6],
    ["Economy", 7]
  ];
  const existingNames = new Set(categories.map(category => category.name.trim().toLowerCase()));
  const missing = standardCategories.filter(([name]) => !existingNames.has(name.toLowerCase()));
  if (!missing.length) {
    showStatus("VIP through Economy categories already exist.");
    return;
  }
  try {
    for (const [name, sortOrder] of missing) {
      await api(`/api/admin/events/${encodeURIComponent(activeEventId())}/categories`, {
        method: "POST",
        json: {
          name,
          description: "",
          sortOrder,
          active: true,
          theme: null
        }
      });
    }
    await loadCategoriesAndAreas();
    showStatus(`Added ${missing.length} standard category/categories.`);
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#area-form").addEventListener("submit", async event => {
  event.preventDefault();
  const areaId = document.querySelector("#area-id").value;
  const imageAddress = document.querySelector("#area-photo-url").value.trim();
  const payload = {
    eventId: activeEventId(),
    categoryId: document.querySelector("#area-category").value,
    areaNumber: document.querySelector("#area-number").value.trim(),
    level: document.querySelector("#area-level").value,
    price: Number(document.querySelector("#area-price").value),
    capacity: Number(document.querySelector("#area-capacity").value),
    sortOrder: Number(document.querySelector("#area-order").value),
    photoPath: document.querySelector("#area-photo").files.length
      ? document.querySelector("#area-current-photo").value || null
      : imageAddress || document.querySelector("#area-photo-library").value || null,
    saleStatus: document.querySelector("#area-sale-status").value
  };
  try {
    if (imageAddress && !validImageAddress(imageAddress)) {
      throw new Error("Enter a public HTTPS image address without login details.");
    }
    let savedId = areaId;
    if (areaId) {
      await api(`/api/admin/areas/${encodeURIComponent(areaId)}`, { method: "PUT", json: payload });
    } else {
      const result = await api("/api/admin/areas", { method: "POST", json: payload });
      savedId = result.areaId;
    }
    await saveAreaPhoto(savedId);
    resetAreaForm();
    await loadCategoriesAndAreas();
    showStatus("Seating area saved.");
  } catch (error) {
    showStatus(error.message, true);
  }
});
document.querySelector("#clear-area-form").addEventListener("click", resetAreaForm);
document.querySelector("#delete-area").addEventListener("click", async () => {
  const areaId = document.querySelector("#area-id").value;
  if (!window.confirm("Delete this seating area? Areas with reservations or bookings cannot be deleted.")) return;
  try {
    await api(`/api/admin/areas/${encodeURIComponent(areaId)}`, { method: "DELETE" });
    resetAreaForm();
    await loadCategoriesAndAreas();
    await loadSeatAreas();
    showStatus("Seating area deleted.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#area-photo").addEventListener("change", event => {
  const file = event.currentTarget.files[0];
  if (!file) return;
  document.querySelector("#area-photo-library").value = "";
  document.querySelector("#area-photo-url").value = "";
  if (file.size > 5 * 1024 * 1024) {
    event.currentTarget.value = "";
    showStatus("Choose a photo no larger than 5 MB.", true);
    return;
  }
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    event.currentTarget.value = "";
    showStatus("Choose a JPEG, PNG, or WebP photograph.", true);
    return;
  }
  if (uploadedPreviewUrl) URL.revokeObjectURL(uploadedPreviewUrl);
  uploadedPreviewUrl = URL.createObjectURL(file);
  uploadedImage = new Image();
  uploadedImage.onload = () => {
    showPhotoPreview(uploadedPreviewUrl);
    document.querySelector("#photo-crop-controls").hidden = false;
  };
  uploadedImage.onerror = () => showStatus("The selected image could not be previewed.", true);
  uploadedImage.src = uploadedPreviewUrl;
});

document.querySelector("#area-photo-library").addEventListener("change", event => {
  const selectedPhoto = event.currentTarget.value;
  document.querySelector("#area-photo").value = "";
  document.querySelector("#area-photo-url").value = "";
  uploadedImage = null;
  document.querySelector("#photo-crop-controls").hidden = true;
  showPhotoPreview(selectedPhoto);
});

document.querySelector("#area-photo-url").addEventListener("input", event => {
  const imageUrl = event.currentTarget.value.trim();
  document.querySelector("#area-photo").value = "";
  document.querySelector("#area-photo-library").value = "";
  uploadedImage = null;
  document.querySelector("#photo-crop-controls").hidden = true;
  if (!imageUrl) {
    showPhotoPreview("");
    return;
  }
  if (!validImageAddress(imageUrl)) {
    showPhotoPreview("");
    return;
  }
  showPhotoPreview(imageUrl);
});

document.querySelector("#area-photo-preview").addEventListener("error", () => {
  if (!document.querySelector("#area-photo-preview-wrap").hidden) {
    showStatus("The image could not be loaded. Check the image address or choose another photograph.", true);
  }
});

for (const selector of ["#photo-crop-x", "#photo-crop-y"]) {
  document.querySelector(selector).addEventListener("input", () => {
    const preview = document.querySelector("#area-photo-preview");
    preview.style.objectPosition =
      `${document.querySelector("#photo-crop-x").value}% ${document.querySelector("#photo-crop-y").value}%`;
  });
}

document.querySelector("#category-theme-enabled").addEventListener("change", event => {
  document.querySelector("#category-theme").disabled = !event.currentTarget.checked;
});

document.querySelector("#seat-area-select").addEventListener("change", event => {
  loadSeats(event.currentTarget.value).catch(error => showStatus(error.message, true));
});
document.querySelector("#admin-seat-prev").addEventListener("click", () => {
  seatOffset = Math.max(0, seatOffset - seatPageSize);
  loadSeats(currentAreaId).catch(error => showStatus(error.message, true));
});
document.querySelector("#admin-seat-next").addEventListener("click", () => {
  seatOffset += seatPageSize;
  loadSeats(currentAreaId).catch(error => showStatus(error.message, true));
});
document.querySelector("#single-seat-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!currentAreaId) return showStatus("Select a seating area first.", true);
  try {
    await api(`/api/admin/areas/${encodeURIComponent(currentAreaId)}/seats`, {
      method: "POST",
      json: {
        rowLabel: document.querySelector("#single-row").value.trim(),
        seatNumber: document.querySelector("#single-seat-number").value.trim()
      }
    });
    form.reset();
    await loadSeats(currentAreaId);
    showStatus("Seat added.");
  } catch (error) {
    showStatus(error.message, true);
  }
});
document.querySelector("#generate-seats-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!currentAreaId) return showStatus("Select a seating area first.", true);
  const rows = document.querySelector("#seat-row-ranges").value.split(/\r?\n/).filter(Boolean).map(line => {
    const [label, firstSeat, lastSeat] = line.split(",").map(value => value.trim());
    return { label, firstSeat: Number(firstSeat), lastSeat: Number(lastSeat) };
  });
  try {
    const result = await api(`/api/admin/areas/${encodeURIComponent(currentAreaId)}/seats/generate`, {
      method: "POST",
      json: { rows }
    });
    form.reset();
    await loadSeats(currentAreaId);
    showStatus(`${result.added} seat(s) generated.`);
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  try {
    await api("/api/admin/payment-settings", {
      method: "PUT",
      json: {
        activeProvider: "manual",
        providerName: document.querySelector("#provider-name").value.trim(),
        businessNumber: document.querySelector("#business-number").value.trim(),
        accountNumber: document.querySelector("#account-number").value.trim(),
        instructions: document.querySelector("#instructions").value,
        enabled: document.querySelector("#enabled").checked,
        internationalInstructions: document.querySelector("#international-instructions").value,
        internationalEnabled: document.querySelector("#international-enabled").checked
      }
    });
    showStatus("Payment settings saved.");
  } catch (error) {
    showStatus(error.message, true);
  }
});
document.querySelector("#site-settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!websiteSettings) return showStatus("Website settings have not loaded yet.", true);
  websiteSettings = {
    ...websiteSettings,
    contactUsVisible: document.querySelector("#contact-us-visible").checked,
    helpSupportVisible: document.querySelector("#help-support-visible").checked,
    emailInquiryVisible: document.querySelector("#email-inquiry-visible").checked,
    whatsappVisible: document.querySelector("#whatsapp-visible").checked,
    whatsappUrl: document.querySelector("#whatsapp-url").value.trim(),
    telegramVisible: document.querySelector("#telegram-visible").checked,
    telegramUrl: document.querySelector("#telegram-url").value.trim(),
    supportInformation: document.querySelector("#support-information").value
  };
  try {
    await saveWebsiteSettings();
    showStatus("Contact and support settings saved.");
  } catch (error) {
    showStatus(error.message, true);
  }
});
document.querySelector("#visit-settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!websiteSettings) return showStatus("Website settings have not loaded yet.", true);
  websiteSettings = {
    ...websiteSettings,
    venueLocation: document.querySelector("#venue-location").value,
    directionsUrl: document.querySelector("#directions-url").value.trim(),
    accommodationInformation: document.querySelector("#accommodation-information").value,
    visaUrl: document.querySelector("#visa-url").value.trim(),
    visitorGuidance: document.querySelector("#visitor-guidance").value
  };
  try {
    await saveWebsiteSettings();
    showStatus("Visitor information saved.");
  } catch (error) {
    showStatus(error.message, true);
  }
});
document.querySelector("#staff-form").addEventListener("submit", async event => {
  event.preventDefault();
  try {
    await api("/api/admin/users", {
      method: "POST",
      json: {
        username: document.querySelector("#staff-username").value.trim(),
        password: document.querySelector("#staff-password").value,
        role: document.querySelector("#staff-role").value
      }
    });
    event.currentTarget.reset();
    await loadStaff();
    showStatus("Staff account created.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

async function restoreSession() {
  try {
    const session = await api("/api/admin/session");
    await startDashboard({ username: session.username, role: session.role, userId: session.userId }, session.csrfToken);
  } catch {
    loginPanel.hidden = false;
  }
}

restoreSession();
