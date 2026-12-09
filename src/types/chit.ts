export type ChitDiscountType = "flat" | "percentage";

export interface ChitPerk {
    id: string;
    label: string;
    kind: "benefit" | "discount";
    discountType?: ChitDiscountType;
    discountValue?: number;
}

export interface ChitInstallment {
    dueDate: string;
    amount: number;
    paidAmount: number;
    /** Legacy discount metadata retained for existing payment records. */
    discountApplied?: number;
    status: "pending" | "partial" | "paid";
    paymentHistory: ChitPayment[];
}

export interface ChitPaymentValues {
    amount: number;
    receivedDate?: string;
    paidIntoAccountId?: string;
    paidIntoAccount?: string;
    note?: string;
}

export interface ChitPaymentEdit {
    editedAt: string;
    editedBy: string;
    previous: ChitPaymentValues;
    updated: ChitPaymentValues;
}

export interface ChitPayment extends ChitPaymentValues {
    paymentId?: string;
    receivedAt: string;
    receivedBy: string;
    editHistory?: ChitPaymentEdit[];
}

export type ChitRedemptionHistoryEntry =
    | { action: "redeemed"; at: string; by: string; comment: string }
    | { action: "reverted"; at: string; by: string; reason: string };

export interface ChitScheme {
    chitId: string;
    recordId: "SCHEME";
    entityType: "SCHEME";
    name: string;
    description?: string;
    addOn?: string;
    perks?: ChitPerk[];
    maxSelectablePerks?: number;
    packageAmount: number;
    discountType: ChitDiscountType;
    discountValue: number;
    payableAmount: number;
    tenureMonths?: number;
    monthlyAmount: number;
    joinDeadline: string;
    startDate: string;
    endDate: string;
    reminderDate: string;
    createdAt: string;
    updatedAt: string;
    deletionPending?: boolean;
    memberCount?: number;
}

export interface ChitMember {
    /** Unique enrollment ID; older records use userId as the enrollment key. */
    membershipId?: string;
    chitId: string;
    recordId: string;
    entityType: "MEMBER";
    schemeId: string;
    userId: string;
    name: string;
    phone: string;
    email?: string;
    joinedAt: string;
    quantity?: number;
    membershipStatus?: "active" | "cancelled";
    selectedPerkIds?: string[];
    selectedPerkLabels?: string[];
    /** Legacy single-perk fields retained for existing enrollments. */
    selectedPerkId?: string;
    selectedPerkLabel?: string;
    /** Legacy discount metadata retained for existing enrollment records. */
    discountAmount?: number;
    settlementAmount?: number;
    cancelledAt?: string;
    cancelledBy?: string;
    payoutStatus?: "ready" | "redeemed";
    readyForPayoutAt?: string;
    redeemedAt?: string;
    redeemedBy?: string;
    redemptionComment?: string;
    redemptionHistory?: ChitRedemptionHistoryEntry[];
    payableAmount: number;
    totalPaid: number;
    installments: ChitInstallment[];
    reminderSentAt?: string;
    reminderSentMonth?: string;
    version: number;
    updatedAt: string;
}

export interface ChitMemberStatusCounts {
    inProgress: number;
    cancelled: number;
    readyForRedemption: number;
    redeemed: number;
}

export interface AdminChitList {
    schemes: ChitScheme[];
    statusCounts: ChitMemberStatusCounts;
}

export class ChitError extends Error {
    constructor(
        message: string,
        public statusCode: number
    ) {
        super(message);
        this.name = "ChitError";
    }
}
