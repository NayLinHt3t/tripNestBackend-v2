import { Booking } from "./booking.entity.js";
import { BookingRepository, BookingWithDetails } from "./booking.repository.js";
import { ValidationError, NotFoundError } from "../../shared/errors.js";
import { Status } from "../../../generated/prisma/enums.js";
import { ChatService } from "../chatting/chatting.service.js";
import { MoodPreferenceService } from "../event/mood.preference.service.js";

export class BookingService {
  constructor(
    private bookingRepository: BookingRepository,
    private chatService?: ChatService,
    private moodPreferenceService?: MoodPreferenceService,
  ) {}

  async getBooking(bookingId: string): Promise<Booking | null> {
    if (!bookingId) {
      throw new ValidationError("Booking ID is required");
    }
    const booking = await this.bookingRepository.findById(bookingId);

    // If prices are missing, calculate them
    if (booking && (!booking.unitPrice || !booking.totalPrice)) {
      const event = await this.bookingRepository.findEventById(booking.eventId);
      if (event) {
        booking.calculateTotalPrice(event.price);
        await this.bookingRepository.save(booking);
      }
    }

    return booking;
  }
  async getBookingsByOrganizer(userId: string, status?: string): Promise<BookingWithDetails[]> {
    if (!userId) {
      throw new ValidationError("User ID is required");
    }
    return this.bookingRepository.findByOrganizerUserId(userId, status);
  }

  async getBookingsByUser(userId: string): Promise<Booking[]> {
    if (!userId) {
      throw new ValidationError("User ID is required");
    }
    const bookings = await this.bookingRepository.findByUserId(userId);

    // Calculate missing prices for all bookings
    for (const booking of bookings) {
      if (!booking.unitPrice || !booking.totalPrice) {
        const event = await this.bookingRepository.findEventById(
          booking.eventId,
        );
        if (event) {
          booking.calculateTotalPrice(event.price);
          await this.bookingRepository.save(booking);
        }
      }
    }

    return bookings;
  }

  async createBooking(
    userId: string,
    eventId: string,
    ticketCounts: number,
  ): Promise<{ booking: Booking; chatRoomId?: string }> {
    // Validate inputs
    if (!userId || !eventId || !ticketCounts) {
      throw new ValidationError("Missing required fields: userId, eventId, ticketCounts");
    }

    if (ticketCounts <= 0) {
      throw new ValidationError("Ticket count must be greater than 0");
    }

    // Get event price
    const event = await this.bookingRepository.findEventById(eventId);

    if (!event) {
      throw new NotFoundError("Event not found");
    }

    if (event.status !== "CONFIRMED") {
      throw new ValidationError("Only confirmed events can be booked");
    }

    const confirmedTickets = await this.bookingRepository.countConfirmedTickets(eventId);
    if (confirmedTickets + ticketCounts > event.capacity) {
      throw new ValidationError("Not enough tickets available");
    }

    const initialStatus = event.bookingType === "INSTANT" ? Status.CONFIRMED : Status.PENDING;

    const booking = new Booking(
      undefined, // Let Prisma auto-generate the ID
      userId,
      eventId,
      ticketCounts,
      initialStatus,
      undefined,
      undefined,
    );

    // Calculate prices before saving
    booking.calculateTotalPrice(event.price);

    const savedBooking = await this.bookingRepository.save(booking);

    let chatRoomId: string | undefined;
    if (this.chatService) {
      const room = await this.chatService.ensureRoomForEvent(savedBooking.eventId, savedBooking.userId);
      chatRoomId = room.id;
    }

    return { booking: savedBooking, chatRoomId };
  }

  async confirmBooking(bookingId: string): Promise<Booking | null> {
    if (!bookingId) {
      throw new ValidationError("Booking ID is required");
    }

    const booking = await this.bookingRepository.findById(bookingId);
    if (!booking) {
      throw new NotFoundError("Booking not found");
    }

    // Only a PENDING booking can be confirmed. Re-confirming a CANCELLED
    // booking would take back seats that may already belong to someone else.
    if (booking.status !== Status.PENDING) {
      throw new ValidationError(
        `Only pending bookings can be confirmed (this booking is ${booking.status.toLowerCase()})`,
      );
    }

    const event = await this.bookingRepository.findEventById(booking.eventId);
    if (!event) {
      throw new NotFoundError("Event not found");
    }
    if (event.status !== "CONFIRMED") {
      throw new ValidationError("Bookings can only be confirmed for confirmed events");
    }

    // countConfirmedTickets counts PENDING + CONFIRMED, so this booking's seats
    // are already included. It only goes over if capacity was lowered later.
    const reservedTickets = await this.bookingRepository.countConfirmedTickets(booking.eventId);
    if (reservedTickets > event.capacity) {
      throw new ValidationError("Not enough tickets available");
    }

    // If prices are not set, calculate them
    if (!booking.unitPrice || !booking.totalPrice) {
      booking.calculateTotalPrice(event.price);
    }

    booking.confirmBooking();
    const saved = await this.bookingRepository.save(booking);

    if (this.chatService && saved.status === Status.CONFIRMED) {
      await this.chatService.ensureRoomForEvent(saved.eventId, saved.userId);
    }

    if (this.moodPreferenceService && saved.status === Status.CONFIRMED) {
      await this.moodPreferenceService.incrementFromEvent(saved.userId, saved.eventId, 1.0);
    }

    return saved;
  }

  async cancelBooking(bookingId: string): Promise<Booking | null> {
    if (!bookingId) {
      throw new ValidationError("Booking ID is required");
    }

    const booking = await this.bookingRepository.findById(bookingId);
    if (!booking) {
      throw new NotFoundError("Booking not found");
    }

    booking.status = Status.CANCELLED;
    const saved = await this.bookingRepository.save(booking);

    // A cancelled booking no longer gives access to the event chat
    if (this.chatService) {
      await this.chatService.removeMemberAfterCancellation(saved.eventId, saved.userId);
    }

    return saved;
  }

  async updateBooking(
    bookingId: string,
    ticketCounts: number,
  ): Promise<Booking | null> {
    if (!bookingId) {
      throw new ValidationError("Booking ID is required");
    }

    if (!ticketCounts || ticketCounts <= 0) {
      throw new ValidationError("Ticket count must be greater than 0");
    }

    const booking = await this.bookingRepository.findById(bookingId);
    if (!booking) {
      throw new NotFoundError("Booking not found");
    }

    const event = await this.bookingRepository.findEventById(booking.eventId);
    if (!event) {
      throw new NotFoundError("Event not found");
    }

    // countConfirmedTickets counts PENDING + CONFIRMED bookings, so take this
    // booking's own current tickets out before adding the new count.
    const reservedTickets = await this.bookingRepository.countConfirmedTickets(booking.eventId);
    const holdsSeats =
      booking.status === Status.PENDING || booking.status === Status.CONFIRMED;
    const otherReserved = holdsSeats
      ? reservedTickets - booking.ticketCounts
      : reservedTickets;

    if (otherReserved + ticketCounts > event.capacity) {
      throw new ValidationError("Not enough tickets available");
    }

    // Update ticket counts and recalculate total price
    booking.updateTicketCounts(ticketCounts);
    return this.bookingRepository.save(booking);
  }
}
