import {
  Event,
  CreateEventDto,
  UpdateEventDto,
  EventsTicketResponse,
  EventStatus,
} from "./event.entity.js";
import { categorizeMood, isValidMood } from "./mood.categorizer.js";
import { EventRepository, PaginatedEvents, PaginationOptions } from "./event.repository.js";
import { MoodPreferenceService } from "./mood.preference.service.js";
import { PrismaClient } from "../database/prisma.js";
import {
  ValidationError,
  NotFoundError,
  ForbiddenError,
} from "../../shared/errors.js";

export class EventService {
  constructor(
    private eventRepository: EventRepository,
    private prisma?: PrismaClient,
    private moodPreferenceService?: MoodPreferenceService,
  ) {}

  async getEvent(id: string): Promise<Event | null> {
    if (!id) {
      throw new ValidationError("Event ID is required");
    }
    return this.eventRepository.findById(id);
  }

  async getAllEvents(pagination: PaginationOptions): Promise<PaginatedEvents> {
    return this.eventRepository.findAll(pagination);
  }

  async getUpcomingEvents(pagination: PaginationOptions): Promise<PaginatedEvents> {
    return this.eventRepository.findUpcoming(pagination);
  }

  async getEventsWithAvailableTickets(): Promise<EventsTicketResponse> {
    return this.eventRepository.getEventsWithAvailableTickets();
  }

  async searchByLocation(location: string): Promise<Event[]> {
    if (!location) {
      throw new ValidationError("Location is required");
    }
    return this.eventRepository.findByLocation(location);
  }

  async searchEvents(
    query: { location?: string; keyword?: string; mood?: string },
    pagination: PaginationOptions,
  ): Promise<PaginatedEvents> {
    if (!query.location && !query.keyword && !query.mood) {
      throw new ValidationError("Location, keyword, or mood is required");
    }
    return this.eventRepository.findByQuery(query, pagination);
  }

  /**
   * Create a new event with comprehensive validation
   * Requires organizer to be APPROVED status
   */
  async createEvent(data: CreateEventDto): Promise<Event> {
    // Validate required fields
    if (!data.title?.trim()) {
      throw new ValidationError("Event title is required");
    }
    if (!data.description?.trim()) {
      throw new ValidationError("Event description is required");
    }
    if (!data.date) {
      throw new ValidationError("Event date is required");
    }
    if (!data.location?.trim()) {
      throw new ValidationError("Event location is required");
    }

    // Validate date is in the future
    if (new Date(data.date) <= new Date()) {
      throw new ValidationError("Event date must be in the future");
    }

    // Validate capacity
    if (!data.capacity || data.capacity <= 0) {
      throw new ValidationError("Capacity must be a positive number");
    }
    if (data.capacity > 100000) {
      throw new ValidationError("Capacity cannot exceed 100,000");
    }

    // Validate price
    if (data.price === undefined || data.price === null) {
      throw new ValidationError("Price is required");
    }
    if (data.price < 0) {
      throw new ValidationError("Price cannot be negative");
    }
    if (data.price > 1000000) {
      throw new ValidationError("Price cannot exceed 1,000,000");
    }

    // Validate organizer exists and is approved
    if (!data.organizerId) {
      throw new ValidationError("Organizer profile is required to create an event");
    }

    if (this.prisma) {
      const organizer = await this.prisma.organizerProfile.findUnique({
        where: { id: data.organizerId },
      });

      if (!organizer) {
        throw new NotFoundError("Organizer profile not found");
      }

      // Only APPROVED organizers can create events
      if (organizer.status !== "APPROVED") {
        throw new ForbiddenError(
          `Organizer must be approved to create events. Current status: ${organizer.status}`,
        );
      }
    }

    // Validate title length
    if (data.title.length > 255) {
      throw new ValidationError("Event title cannot exceed 255 characters");
    }

    // Validate description length
    if (data.description.length > 5000) {
      throw new ValidationError("Event description cannot exceed 5,000 characters");
    }

    // Validate location length
    if (data.location.length > 255) {
      throw new ValidationError("Event location cannot exceed 255 characters");
    }

    // Validate booking type (Prisma enum: INSTANT | MANUAL)
    if (
      data.bookingType !== undefined &&
      data.bookingType !== null &&
      !["INSTANT", "MANUAL"].includes(data.bookingType)
    ) {
      throw new ValidationError("bookingType must be INSTANT or MANUAL");
    }

    // Validate provided mood or auto-categorize
    if (data.mood) {
      if (!isValidMood(data.mood)) {
        throw new ValidationError(`Invalid mood value: ${data.mood}`);
      }
    } else {
      const detectedMood = categorizeMood(data.title, data.description);
      if (detectedMood) {
        data = { ...data, mood: detectedMood };
      }
    }

    return this.eventRepository.create(data);
  }

  /**
   * Update an event with validation
   */
  async updateEvent(id: string, data: UpdateEventDto): Promise<Event | null> {
    if (!id) {
      throw new ValidationError("Event ID is required");
    }

    const existing = await this.eventRepository.findById(id);
    if (!existing) {
      throw new NotFoundError("Event not found");
    }

    // Cannot update cancelled events
    if (existing.status === EventStatus.CANCELLED) {
      throw new ValidationError("Cannot update a cancelled event");
    }

    // Validate date if provided
    if (data.date && new Date(data.date) <= new Date()) {
      throw new ValidationError("Event date must be in the future");
    }

    // Validate capacity if provided
    if (data.capacity !== undefined) {
      if (data.capacity <= 0) {
        throw new ValidationError("Capacity must be greater than 0");
      }
      if (data.capacity > 100000) {
        throw new ValidationError("Capacity cannot exceed 100,000");
      }
    }

    // Validate price if provided
    if (data.price !== undefined) {
      if (data.price < 0) {
        throw new ValidationError("Price cannot be negative");
      }
      if (data.price > 1000000) {
        throw new ValidationError("Price cannot exceed 1,000,000");
      }
    }

    // Validate title length if provided
    if (data.title && data.title.length > 255) {
      throw new ValidationError("Event title cannot exceed 255 characters");
    }

    // Validate description length if provided
    if (data.description && data.description.length > 5000) {
      throw new ValidationError("Event description cannot exceed 5,000 characters");
    }

    // Validate location length if provided
    if (data.location && data.location.length > 255) {
      throw new ValidationError("Event location cannot exceed 255 characters");
    }

    return this.eventRepository.update(id, data);
  }

  /**
   * Delete an event
   * Only pending or confirmed events can be deleted
   */
  async deleteEvent(id: string): Promise<boolean> {
    if (!id) {
      throw new ValidationError("Event ID is required");
    }

    const existing = await this.eventRepository.findById(id);
    if (!existing) {
      throw new NotFoundError("Event not found");
    }

    // Check for active bookings (PENDING requests also hold seats)
    if (this.prisma) {
      const bookingCount = await this.prisma.booking.count({
        where: {
          eventId: id,
          status: { in: ["CONFIRMED", "PENDING"] },
        },
      });

      if (bookingCount > 0) {
        throw new ValidationError(
          "Cannot delete event with confirmed bookings or pending requests. Cancel them first, or cancel the event instead.",
        );
      }
    }

    return this.eventRepository.delete(id);
  }

  /**
   * Cancel an event
   */
  async cancelEvent(id: string): Promise<Event | null> {
    if (!id) {
      throw new ValidationError("Event ID is required");
    }

    const existing = await this.eventRepository.findById(id);
    if (!existing) {
      throw new NotFoundError("Event not found");
    }

    if (existing.status === EventStatus.CANCELLED) {
      throw new ValidationError("Event is already cancelled");
    }

    if (!this.prisma) {
      throw new Error("Prisma client not available");
    }

    const cancelled = await this.prisma.event.update({
      where: { id },
      data: { status: "CANCELLED" },
      include: { images: true },
    });

    return {
      ...cancelled,
      status: cancelled.status as EventStatus,
      images: cancelled.images ?? [],
    };
  }

  async approveEvent(id: string, adminId: string): Promise<Event> {
    if (!id) {
      throw new ValidationError("Event ID is required");
    }
    if (!adminId) {
      throw new ValidationError("Admin ID is required");
    }
    if (!this.prisma) {
      throw new Error("Prisma client not available");
    }

    const event = await this.prisma.event.findUnique({
      where: { id },
      include: { images: true },
    });

    if (!event) {
      throw new NotFoundError("Event not found");
    }

    if (event.status !== "PENDING") {
      throw new ValidationError(`Cannot approve event with status ${event.status}`);
    }

    if (!event.organizerId) {
      throw new ValidationError("Event must belong to an organizer");
    }

    const organizer = await this.prisma.organizerProfile.findUnique({
      where: { id: event.organizerId },
    });

    if (!organizer || organizer.status !== "APPROVED") {
      throw new ValidationError("Only approved organizers can have approved events");
    }

    const approved = await this.prisma.event.update({
      where: { id },
      data: {
        status: "CONFIRMED",
        approvedBy: adminId,
        approvedAt: new Date(),
      },
      include: { images: true },
    });

    return {
      ...approved,
      status: approved.status as EventStatus,
      images: approved.images ?? [],
    };
  }

  async getRecommendedEvents(userId: string): Promise<Event[]> {
    const fallbackPagination: PaginationOptions = { page: 1, limit: 20 };

    if (!this.moodPreferenceService || !this.prisma) {
      return (await this.eventRepository.findUpcoming(fallbackPagination)).events;
    }

    const topMoods = await this.moodPreferenceService.getTopMoods(userId);
    if (!topMoods.length) {
      return (await this.eventRepository.findUpcoming(fallbackPagination)).events;
    }

    const userBookings = await this.prisma.booking.findMany({
      where: { userId, status: "CONFIRMED" },
      select: { eventId: true },
    });
    const bookedIds = userBookings.map((b) => b.eventId);

    const recommended = await this.eventRepository.findByMoods(topMoods, bookedIds);
    if (!recommended.length) {
      return (await this.eventRepository.findUpcoming(fallbackPagination)).events;
    }
    return recommended;
  }

  /**
   * Get events by organizer
   */
  async getEventsByOrganizer(organizerId: string): Promise<Event[]> {
    if (!organizerId) {
      throw new ValidationError("Organizer ID is required");
    }

    if (!this.prisma) {
      throw new Error("Prisma client not available");
    }

    const events = await this.prisma.event.findMany({
      where: { organizerId },
      include: { images: true },
      orderBy: { createdAt: "desc" },
    });

    return events.map((event) => ({
      ...event,
      status: event.status as EventStatus,
      images: event.images ?? [],
    }));
  }
}
