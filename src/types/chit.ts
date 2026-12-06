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
    discountApplied?: number;
    status: "pending" | "partial" | "paid";
    paymentHistory: {
        amount: number;
        receivedAt: string;
        receivedBy: string;
        receivedDate?: string;
        paidIntoAccountId?: string;
        paidIntoAccount?: string;
        note?: string;
    }[];
}

export interface ChitScheme {
    chitId: string;
    recordId: "SCHEME";
    entityType: "SCHEME";
    name: string;
    description?: string;
    addOn?: string;
    perks?: ChitPerk[];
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
    selectedPerkId?: string;
    selectedPerkLabel?: string;
    /** Discount reserved for the final installment, earned only by paying every installment on time. */
    discountAmount?: number;
    payableAmount: number;
    totalPaid: number;
    installments: ChitInstallment[];
    reminderSentAt?: string;
    reminderSentMonth?: string;
    version: number;
    updatedAt: string;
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
