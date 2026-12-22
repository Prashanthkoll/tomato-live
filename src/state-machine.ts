import type { OrderStatus, UserRole } from "./db.js";
import { AppError } from "./errors.js";

/**
 * Legal order transitions:
 * PLACED -> ACCEPTED (only after payment succeeded), CANCELLED
 * ACCEPTED -> READY, CANCELLED
 * READY -> PICKED_UP (requires assigned rider), CANCELLED (admin or restaurant)
 * PICKED_UP -> DELIVERED (requires assigned rider), CANCELLED (admin only)
 * DELIVERED -> terminal
 * CANCELLED -> terminal
 */
const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED", "CANCELLED"],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_TRANSITIONS: Record<UserRole, Partial<Record<OrderStatus, OrderStatus[]>>> = {
  customer: {
    PLACED: ["CANCELLED"],
    ACCEPTED: ["CANCELLED"],
  },
  restaurant: {
    PLACED: ["ACCEPTED", "CANCELLED"],
    ACCEPTED: ["READY", "CANCELLED"],
    READY: ["CANCELLED"],
  },
  rider: {
    READY: ["PICKED_UP"],
    PICKED_UP: ["DELIVERED"],
  },
  admin: ALLOWED_TRANSITIONS,
};

export interface TransitionCheckInput {
  from: OrderStatus;
  to: OrderStatus;
  role: UserRole;
  paymentStatus: "PENDING" | "SUCCEEDED" | "FAILED";
  assignedRiderId: string | null;
}

export function assertLegalTransition(input: TransitionCheckInput): void {
  const { from, to, role, paymentStatus, assignedRiderId } = input;

  if (from === to) {
    throw new AppError(409, "INVALID_TRANSITION", `Order is already in status '${from}'`);
  }

  const legalNext = ALLOWED_TRANSITIONS[from];
  if (!legalNext.includes(to)) {
    throw new AppError(
      409,
      "INVALID_TRANSITION",
      `Illegal order transition from '${from}' to '${to}'`,
      { from, to, allowed: legalNext },
    );
  }

  const allowedForRole = ROLE_TRANSITIONS[role][from] ?? [];
  if (!allowedForRole.includes(to)) {
    throw new AppError(
      403,
      "FORBIDDEN_TRANSITION",
      `Role '${role}' cannot transition order from '${from}' to '${to}'`,
      { from, to, role },
    );
  }

  if (to === "ACCEPTED" && paymentStatus !== "SUCCEEDED") {
    throw new AppError(
      409,
      "PAYMENT_REQUIRED",
      "Order cannot be accepted before payment succeeds",
      { payment_status: paymentStatus },
    );
  }

  if ((to === "PICKED_UP" || to === "DELIVERED") && !assignedRiderId) {
    throw new AppError(
      409,
      "NO_RIDER_ASSIGNED",
      `Order cannot move to '${to}' without an assigned rider`,
    );
  }
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === "DELIVERED" || status === "CANCELLED";
}
