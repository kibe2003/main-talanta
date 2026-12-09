const verifyResult = document.querySelector("#verify-result");
const ticketCode = window.location.hash.slice(1);

async function verifyTicket() {
  if (!/^[a-f0-9]{48}$/.test(ticketCode)) {
    verifyResult.className = "verify-result verify-invalid";
    verifyResult.textContent = "This ticket code is invalid.";
    return;
  }
  try {
    const response = await fetch("/api/tickets/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: ticketCode }),
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Ticket validation could not be completed.");
    if (!data.valid) {
      verifyResult.className = "verify-result verify-invalid";
      verifyResult.textContent = "This ticket is not valid for entry.";
      return;
    }
    verifyResult.className = "verify-result verify-valid";
    const details = document.createElement("div");
    const title = document.createElement("h2");
    title.textContent = "Valid ticket";
    const event = document.createElement("p");
    event.textContent = data.eventTitle;
    const time = document.createElement("p");
    time.textContent = new Date(data.startsAt).toLocaleString("en-KE", {
      weekday: "long", day: "numeric", month: "long", year: "numeric",
      hour: "2-digit", minute: "2-digit"
    });
    const venue = document.createElement("p");
    venue.textContent = data.venue;
    const seat = document.createElement("p");
    seat.textContent = `${data.areaNumber}${data.level ? ` · ${data.level}` : ""} · Seat ${data.seat}`;
    const reference = document.createElement("p");
    reference.textContent = `Booking ${data.bookingReference}`;
    details.append(title, event, time, venue, seat, reference);
    verifyResult.replaceChildren(details);
  } catch (error) {
    verifyResult.className = "verify-result verify-invalid";
    verifyResult.textContent = error.message;
  }
}

verifyTicket();
