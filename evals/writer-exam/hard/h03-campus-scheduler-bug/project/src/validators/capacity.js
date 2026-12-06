'use strict';
function checkCapacity(booking, roomsById) {
  const room = roomsById.get(booking.roomId);
  if (!room) return { ok: false, code: 'UNKNOWN_ROOM', detail: booking.roomId };
  if (booking.enrolled > room.capacity) return { ok: false, code: 'OVER_CAPACITY', detail: `${booking.enrolled} > ${room.capacity}` };
  return { ok: true };
}
module.exports = { checkCapacity };
