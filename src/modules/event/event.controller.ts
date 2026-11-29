import { Router, Request, Response, RequestHandler } from "express";
import multer from "multer";
import { EventService } from "./event.service.js";
import { MoodPreferenceService } from "./mood.preference.service.js";
import { uploadImageBuffer } from "../utils/cloudinary.js";
import { AuthenticatedRequest, hasRole } from "../auth/auth.middleware.js";
import { OrganizerService } from "../organizer/organizer.service.js";
import { ChatService } from "../chatting/chatting.service.js";
import { asyncHandler, getUserId } from "../../shared/http.js";

const MAX_PAGE_LIMIT = 100;
const DEFAULT_PAGE_LIMIT = 20;

function parsePagination(query: Request["query"]) {
  const page = Math.max(1, parseInt(query.page as string) || 1);
  const limit = Math.min(
    MAX_PAGE_LIMIT,
    Math.max(1, parseInt(query.limit as string) || DEFAULT_PAGE_LIMIT),
  );
  return { page, limit };
}

export function createEventRouter(
  eventService: EventService,
  authMiddleware: RequestHandler,
  organizerService?: OrganizerService,
  chatService?: ChatService,
  moodPreferenceService?: MoodPreferenceService,
): Router {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
  });

  // Get all events
  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const pagination = parsePagination(req.query);
      const { events, total } = await eventService.getAllEvents(pagination);
      res.setHeader("X-Total-Count", total);
      res.status(200).json(events);
    }),
  );

  // Get upcoming events
  router.get(
    "/upcoming",
    asyncHandler(async (req: Request, res: Response) => {
      const pagination = parsePagination(req.query);
      const { events, total } = await eventService.getUpcomingEvents(pagination);
      res.setHeader("X-Total-Count", total);
      res.status(200).json(events);
    }),
  );

  // Get events arranged by available tickets and list fully booked events
  router.get(
    "/tickets/availability",
    asyncHandler(async (req: Request, res: Response) => {
      const result = await eventService.getEventsWithAvailableTickets();
      res.status(200).json(result);
    }),
  );

  // Search events by location, keyword, or mood
  router.get(
    "/search",
    asyncHandler(async (req: Request, res: Response) => {
      const { location, keyword, mood } = req.query;

      const locationValue =
        typeof location === "string" && location.trim()
          ? location.trim()
          : undefined;
      const keywordValue =
        typeof keyword === "string" && keyword.trim()
          ? keyword.trim()
          : undefined;
      const moodValue =
        typeof mood === "string" && mood.trim() ? mood.trim() : undefined;

      if (!locationValue && !keywordValue && !moodValue) {
        return res.status(400).json({
          error: "Location, keyword, or mood query parameter is required",
        });
      }

      const pagination = parsePagination(req.query);
      const { events, total } = await eventService.searchEvents(
        { location: locationValue, keyword: keywordValue, mood: moodValue },
        pagination,
      );
      res.setHeader("X-Total-Count", total);
      res.status(200).json(events);
    }),
  );

  // Get the current organizer's own events (latest created first, all
  // statuses so they can see pending/unapproved events too).
  // Registered before "/:id" so "mine" is not treated as an event id.
  const myEventsHandler = asyncHandler(
    async (req: Request, res: Response) => {
      const userId = getUserId(req);
      if (!hasRole(req as AuthenticatedRequest, ["ORGANIZER"])) {
        return res.status(403).json({
          error: "Only organizer accounts can view their events",
        });
      }
      if (!organizerService) {
        return res.status(500).json({ error: "Organizer service unavailable" });
      }

      const organizerProfile =
        await organizerService.getProfileByUserId(userId);
      if (!organizerProfile || !organizerProfile.id) {
        return res.status(404).json({ error: "Organizer profile not found" });
      }

      const events = await eventService.getEventsByOrganizer(
        organizerProfile.id,
      );

      const limitRaw = req.query.limit;
      const limit =
        typeof limitRaw === "string" && Number(limitRaw) > 0
          ? Number(limitRaw)
          : undefined;

      res.status(200).json(limit ? events.slice(0, limit) : events);
    },
  );

  router.get("/mine", authMiddleware, myEventsHandler);

  // Get mood-based recommended events for the authenticated user
  router.get(
    "/recommended",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = getUserId(req);
      const events = await eventService.getRecommendedEvents(userId);
      res.status(200).json(events);
    }),
  );

  // Get event by ID
  router.get(
    "/:id",
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = req.params as { id: string };
      const event = await eventService.getEvent(id);

      if (!event || event.status !== "CONFIRMED") {
        return res.status(404).json({ error: "Event not found" });
      }

      res.status(200).json(event);
    }),
  );

  // Create new event
  const createHandler = asyncHandler(async (req: Request, res: Response) => {
    const userId = getUserId(req);
    if (!hasRole(req as AuthenticatedRequest, ["ORGANIZER"])) {
      return res.status(403).json({
        error: "Only organizer accounts can create events",
      });
    }
    if (!organizerService) {
      return res.status(500).json({ error: "Organizer service unavailable" });
    }

    // Get organizer profile for this user
    const organizerProfile = await organizerService.getProfileByUserId(userId);

    if (!organizerProfile || !organizerProfile.id) {
      return res.status(400).json({
        error: "Organizer profile is required to create an event",
      });
    }

    // Check if organizer is approved
    if (organizerProfile.status !== "APPROVED") {
      return res.status(403).json({
        error: `Your organizer profile must be approved to create events. Current status: ${organizerProfile.status}`,
      });
    }

    const { title, description, date, location, capacity, price, mood, bookingType } =
      req.body;
    const files = Array.isArray(req.files) ? req.files : [];

    const imageUrls = files.length
      ? await Promise.all(
          files.map(async (file) => {
            const uploaded = await uploadImageBuffer(file.buffer, {
              folder: "tripnest/events",
              resource_type: "image",
            });
            return uploaded.secure_url;
          }),
        )
      : [];

    const parsedCapacity = capacity !== undefined ? Number(capacity) : capacity;
    const parsedPrice = price !== undefined ? Number(price) : price;
    const parsedDate = date ? new Date(date) : date;

    const event = await eventService.createEvent({
      title,
      description,
      date: parsedDate,
      location,
      capacity: parsedCapacity,
      price: parsedPrice,
      mood,
      imageUrls,
      organizerId: organizerProfile.id,
      bookingType,
    });

    if (chatService) {
      await chatService.ensureOrganizerRoomForEvent(event.id!);
    }

    res.status(201).json(event);
  });

  router.post("/", authMiddleware, upload.array("images", 5), createHandler);

  // Update event - only organizer or admin can update
  const updateHandler = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params as { id: string };
    const userId = getUserId(req);
    const isAdmin = hasRole(req as AuthenticatedRequest, ["ADMIN"]);

    // Get event to check ownership
    const event = await eventService.getEvent(id);
    if (!event) {
      return res.status(404).json({ error: "Event not found" });
    }

    // Check if user is the organizer or admin
    let isOwner = false;
    if (event.organizerId && organizerService) {
      const organizer = await organizerService.getProfileById(
        event.organizerId,
      );
      isOwner = organizer?.userId === userId;
    }

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        error: "You can only update your own events",
      });
    }

    const { title, description, date, location, capacity, price, mood } =
      req.body;

    const updatedEvent = await eventService.updateEvent(id, {
      title,
      description,
      date,
      location,
      capacity,
      price,
      mood,
    });

    res.status(200).json(updatedEvent);
  });

  router.patch("/:id", authMiddleware, updateHandler);

  // Delete event - only organizer or admin can delete
  const deleteHandler = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params as { id: string };
    const userId = getUserId(req);
    const isAdmin = hasRole(req as AuthenticatedRequest, ["ADMIN"]);

    // Get event to check ownership
    const event = await eventService.getEvent(id);
    if (!event) {
      return res.status(404).json({ error: "Event not found" });
    }

    // Check if user is the organizer or admin
    let isOwner = false;
    if (event.organizerId && organizerService) {
      const organizer = await organizerService.getProfileById(
        event.organizerId,
      );
      isOwner = organizer?.userId === userId;
    }

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        error: "You can only delete your own events",
      });
    }

    const deleted = await eventService.deleteEvent(id);
    if (!deleted) {
      return res.status(404).json({ error: "Event not found" });
    }
    res.status(200).json({ message: "Event deleted successfully" });
  });

  router.delete("/:id", authMiddleware, deleteHandler);

  return router;
}
