'use strict';
function rankBookings(bookings) {
  return bookings.slice().sort((a, b) => (b.enrolled || 0) - (a.enrolled || 0) || String(a.id).localeCompare(String(b.id)));
}
module.exports = { rankBookings };
