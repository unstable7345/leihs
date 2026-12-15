import { createHash } from 'node:crypto';

function nextDay(date) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

/**
 * When the space was given back before its time (returned_at, local to the
 * pool), it was free from then on and someone else may have reserved it: the
 * event ends at the return, or at midnight after the day of the return for a
 * reservation of whole days. Null when it was not given back, or when the
 * return falls outside the event.
 */
function givenBackEnd(reservation, allDay, start) {
  const returned = reservation.returned_at;
  if (!returned) return null;
  const end = allDay ? `${nextDay(returned.slice(0, 10))}T00:00:00` : `${returned}:00`;
  return end > start ? end : null;
}

function personOf(reservation) {
  const { user_name: user, delegated_user_name: delegated } = reservation;
  return delegated ? `${user} (${delegated})` : user;
}

/**
 * Who is invited to the event: with inviteBooker the person who made the
 * reservation first, then its guests, each email once (case does not matter).
 * Never the mailbox that holds the event: it is the organizer, and Exchange
 * sends no invitation to it.
 */
function attendeesOf(reservation, inviteBooker) {
  const people = [
    ...(inviteBooker && reservation.booker_email
      ? [{ address: reservation.booker_email, name: reservation.delegated_user_name || reservation.user_name, booker: true }]
      : []),
    ...(reservation.guests ?? [])
      .map((guest) => ({ address: guest.email?.trim(), name: guest.name || guest.email?.trim(), booker: false }))
      .filter((guest) => guest.address),
  ];
  const seen = new Set([reservation.mailbox?.trim().toLowerCase()]);
  return people.filter(({ address }) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The Outlook event for a reservation, as Microsoft Graph takes it. Times are
 * local to the inventory pool: leihs stores them without a time zone.
 *
 * With inviteBooker, the person who made the reservation is an attendee:
 * Exchange sends the invitation from the mailbox, and the updates and the
 * cancellation when the reservation changes or goes away. No responses are
 * asked for, so the mailbox does not fill with them. The guests of the
 * reservation are invited the same way, with or without inviteBooker.
 */
export function eventFor(reservation, { timeZone, inviteBooker = false }) {
  const allDay = !reservation.start_time;
  const start = allDay
    ? `${reservation.start_date}T00:00:00`
    : `${reservation.start_date}T${reservation.start_time}:00`;
  // An all-day event ends at midnight after its last day.
  const reservedEnd = allDay
    ? `${nextDay(reservation.end_date)}T00:00:00`
    : `${reservation.end_date}T${reservation.end_time}:00`;
  const givenBack = givenBackEnd(reservation, allDay, start);
  const end = givenBack && givenBack < reservedEnd ? givenBack : reservedEnd;
  const person = personOf(reservation);
  const attendees = attendeesOf(reservation, inviteBooker);
  const guestNames = attendees.filter(({ booker }) => !booker).map(({ name }) => name);
  const lines = [
    `Reservado por: ${person}`,
    ...(reservation.purpose?.trim() ? [`Motivo: ${reservation.purpose.trim()}`] : []),
    ...(guestNames.length ? [`Invitados: ${guestNames.join(', ')}`] : []),
    `Inventario: ${reservation.pool_name}`,
    '',
    'Evento creado por leihs. Los cambios se hacen en leihs: los que se hagan aquí se pierden.',
  ];

  return {
    subject: `${reservation.model_name} — ${person}`,
    body: { contentType: 'text', content: lines.join('\n') },
    start: { dateTime: start, timeZone },
    end: { dateTime: end, timeZone },
    isAllDay: allDay,
    showAs: 'busy',
    isReminderOn: false,
    ...(attendees.length > 0 && {
      attendees: attendees.map(({ address, name }) => ({ type: 'required', emailAddress: { address, name } })),
      responseRequested: false,
      allowNewTimeProposals: false,
    }),
  };
}

/**
 * The calendar of the mailbox that receives the reservation: with a calendar
 * group, one calendar per space, named like the model; else the one calendar
 * (an empty name is the main calendar of the mailbox).
 */
export function calendarFor(reservation, { calendarGroup = '', calendarName = '' }) {
  return calendarGroup ? reservation.model_name : calendarName;
}

/**
 * The calendars that should exist, one per mailbox and name, from the spaces
 * leihs has (rows with mailbox and model_name). The main calendar of a mailbox
 * has an empty name.
 */
export function calendarsOf(spaces, config) {
  const seen = new Map();
  for (const space of spaces) {
    const calendar = calendarFor(space, config);
    seen.set(`${space.mailbox}\n${calendar}`, { mailbox: space.mailbox, calendar });
  }
  return [...seen.values()];
}

/** Everything the sync needs to know about one reservation in one calendar. */
export function itemFor(reservation, config) {
  const event = eventFor(reservation, config);
  return {
    reservationId: reservation.reservation_id,
    mailbox: reservation.mailbox,
    calendar: calendarFor(reservation, config),
    event,
    fingerprint: createHash('sha256').update(JSON.stringify(event)).digest('hex'),
    endsAt: event.end.dateTime,
  };
}
