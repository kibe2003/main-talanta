const statusElement = document.querySelector("#ticket-status");
const ticketGrid = document.querySelector("#ticket-grid");
const ticketSummary = document.querySelector("#ticket-summary");
const ticketActions = document.querySelector("#ticket-actions");
const accessToken = window.location.hash.slice(1);
let refreshTimer;
let refreshAttempts = 0;

function isEditableTarget(target) {
  return target instanceof HTMLElement &&
    (target.isContentEditable || target.matches("input, textarea, select"));
}

for (const eventName of ["copy", "cut", "paste"]) {
  document.addEventListener(eventName, event => {
    if (!isEditableTarget(event.target)) event.preventDefault();
  });
}

document.addEventListener("contextmenu", event => {
  if (!isEditableTarget(event.target)) event.preventDefault();
});

document.addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey) || isEditableTarget(event.target)) return;
  if (["c", "x", "v"].includes(event.key.toLowerCase())) event.preventDefault();
});

function showStatus(message, isError = false) {
  statusElement.textContent = message;
  statusElement.classList.toggle("error", isError);
  statusElement.hidden = false;
}

function addDetail(parent, label, value) {
  const paragraph = document.createElement("p");
  const strong = document.createElement("strong");
  strong.textContent = `${label}: `;
  paragraph.append(strong, document.createTextNode(value));
  parent.append(paragraph);
}

async function loadTickets() {
  if (!/^[a-f0-9]{64}$/.test(accessToken)) {
    showStatus("This private ticket link is missing or invalid. Use the link provided after checkout.", true);
    return;
  }
  try {
    const response = await fetch("/api/tickets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken }),
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Your tickets could not be loaded.");
    if (data.status !== "confirmed") {
      if (data.status === "awaiting_verification") {
        const message = data.paymentMethod === "paystack"
          ? `Paystack confirms payment for booking ${data.bookingReference}. This private link will show your tickets after an administrator approves the booking.`
          : `Booking ${data.bookingReference} is awaiting payment verification. This private link will show your tickets as soon as the booking is confirmed.`;
        showStatus(message);
        if (refreshAttempts < 90) {
          refreshAttempts += 1;
          refreshTimer = window.setTimeout(loadTickets, 20000);
        }
      } else {
        if (data.status === "declined") {
          showStatus("Payment declined. Redirecting you to choose seats again…", true);
          window.clearTimeout(refreshTimer);
          window.setTimeout(() => {
            window.location.replace(data.eventId
              ? `seat.html?event=${encodeURIComponent(data.eventId)}`
              : "seat.html");
          }, 1800);
        } else {
          showStatus("No ticket has been issued for this booking. Contact support if you need help.", true);
        }
      }
      return;
    }

    window.clearTimeout(refreshTimer);
    statusElement.hidden = true;
    ticketSummary.replaceChildren();
    const heading = document.createElement("h2");
    heading.textContent = data.eventTitle;
    const reference = document.createElement("p");
    reference.className = "ticket-booking-ref";
    reference.textContent = `Booking reference ${data.bookingReference}`;
    const date = document.createElement("p");
    date.textContent = new Date(data.startsAt).toLocaleString("en-KE", {
      weekday: "long", day: "numeric", month: "long", year: "numeric",
      hour: "2-digit", minute: "2-digit"
    });
    const venue = document.createElement("p");
    venue.textContent = data.venue;
    ticketSummary.append(heading, reference, date, venue);
    ticketSummary.hidden = false;
    ticketGrid.replaceChildren();
    for (const ticket of data.tickets) {
      const card = document.createElement("article");
      card.className = "ticket-card";
      const details = document.createElement("div");
      const ticketHeading = document.createElement("h2");
      ticketHeading.textContent = `${ticket.areaNumber} · Seat ${ticket.rowLabel}-${ticket.seatNumber}`;
      const category = `${ticket.category}${ticket.level ? ` · ${ticket.level}` : ""}`;
      details.append(ticketHeading);
      addDetail(details, "Category", category);
      addDetail(details, "Ticket holder", data.customerName);
      addDetail(details, "Booking", data.bookingReference);
      const price = document.createElement("p");
      price.className = "ticket-reference";
      price.textContent = `KSh ${Number(ticket.price).toLocaleString("en-KE")}`;
      details.append(price);
      const watermark = document.createElement("p");
      watermark.className = "ticket-watermark";
      watermark.textContent = `PRIVATE TICKET · ${data.bookingReference} · DO NOT SHARE`;
      const qr = document.createElement("img");
      qr.className = "ticket-qr";
      qr.src = ticket.qrImage;
      qr.alt = `Entry QR code for seat ${ticket.rowLabel}-${ticket.seatNumber}`;
      qr.loading = "lazy";
      card.append(details, qr, watermark);
      ticketGrid.append(card);
    }
    ticketActions.hidden = false;
  } catch (error) {
    showStatus(error.message, true);
  }
}

document.querySelector("#print-tickets").addEventListener("click", () => window.print());
loadTickets();
