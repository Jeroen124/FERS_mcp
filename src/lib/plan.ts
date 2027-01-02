// src/lib/plan.ts
// An account's plan, from the two flags on User. Enterprise is granted by hand
// together with isPremium, so every Pro gate, which reads isPremium, stays open
// for it; only the member limit needs the plan.

import {
  ENTERPRISE_MEMBER_LIMIT,
  FREE_MEMBER_LIMIT,
  FREE_SOLID_LIMIT,
  PRO_MEMBER_LIMIT,
} from "./limits";

export const PLANS = ["free", "premium", "enterprise"] as const;
export type Plan = (typeof PLANS)[number];

export function planOf(user: {
  isPremium: boolean;
  isEnterprise: boolean;
}): Plan {
  if (user.isEnterprise) return "enterprise";
  return user.isPremium ? "premium" : "free";
}

/** The flags that store a plan: the inverse of planOf. */
export function flagsOf(plan: Plan): {
  isPremium: boolean;
  isEnterprise: boolean;
} {
  return { isPremium: plan !== "free", isEnterprise: plan === "enterprise" };
}

export function isPaidPlan(plan: Plan): boolean {
  return plan !== "free";
}

export function memberLimitOf(plan: Plan): number {
  switch (plan) {
    case "enterprise":
      return ENTERPRISE_MEMBER_LIMIT;
    case "premium":
      return PRO_MEMBER_LIMIT;
    case "free":
      return FREE_MEMBER_LIMIT;
  }
}

/** The same multiple of the members on every plan. */
export const solidLimitOf = (plan: Plan): number =>
  memberLimitOf(plan) * (FREE_SOLID_LIMIT / FREE_MEMBER_LIMIT);
